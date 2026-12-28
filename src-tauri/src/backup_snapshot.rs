use serde_json::{Map, Value};
use sqlx::{Sqlite, SqlitePool, Transaction};
use tauri_plugin_sql::{DbInstances, DbPool};

// Fixed table/column allowlist: no SQL supplied by the WebView is executed.
const TABLES: &[(&str, &[&str])] = &[
    (
        "folders",
        &[
            "id",
            "name",
            "icon",
            "parent_id",
            "sort_order",
            "created_at",
        ],
    ),
    ("tags", &["id", "name", "color", "sort_order", "created_at"]),
    (
        "entries",
        &[
            "id",
            "title",
            "username",
            "password",
            "website",
            "browser_sites",
            "domain",
            "notes",
            "totp_secret",
            "icon",
            "icon_file",
            "folder_id",
            "is_favorite",
            "sort_order",
            "created_at",
            "updated_at",
            "deleted_at",
            "custom_fields",
        ],
    ),
    ("entry_tags", &["entry_id", "tag_id"]),
    (
        "attachments",
        &[
            "id",
            "entry_id",
            "file_name",
            "file_path",
            "file_size",
            "created_at",
        ],
    ),
    (
        "password_history",
        &["id", "entry_id", "old_password", "changed_at"],
    ),
    ("app_metadata", &["key", "value"]),
    ("fly_meta", &["key", "value"]),
];

async fn read_snapshot(tx: &mut Transaction<'_, Sqlite>) -> Result<Value, String> {
    let mut out = Map::new();
    for (table, columns) in TABLES {
        let pairs = columns
            .iter()
            .map(|c| format!("'{c}',\"{c}\""))
            .collect::<Vec<_>>()
            .join(",");
        let text: String = sqlx::query_scalar(&format!(
            "SELECT json_group_array(json_object({pairs})) FROM (SELECT * FROM {table} ORDER BY {})", columns.join(",")
        )).fetch_one(&mut **tx).await.map_err(|e| e.to_string())?;
        out.insert(
            table.to_string(),
            serde_json::from_str(&text).map_err(|e| e.to_string())?,
        );
    }
    Ok(Value::Object(out))
}

async fn pool_for(db: &str, instances: &DbInstances) -> Result<SqlitePool, String> {
    let pools = instances.0.read().await;
    match pools.get(db) {
        Some(DbPool::Sqlite(pool)) => Ok(pool.clone()),
        _ => Err("保险库数据库未加载".into()),
    }
}

#[tauri::command]
pub async fn read_backup_snapshot(
    db: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<Value, String> {
    let pool = pool_for(&db, &instances).await?;
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    let snapshot = read_snapshot(&mut tx).await?;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(snapshot)
}

async fn insert_rows(
    tx: &mut Transaction<'_, Sqlite>,
    table: &str,
    columns: &[&str],
    rows: &Value,
) -> Result<(), String> {
    let rows = rows.as_array().ok_or_else(|| format!("备份缺少 {table}"))?;
    for row in rows {
        if !row.is_object() || columns.iter().any(|c| row.get(*c).is_none()) {
            return Err(format!("备份 {table} 的字段不完整"));
        }
        let placeholders = vec!["?"; columns.len()].join(",");
        let sql = format!(
            "INSERT INTO {table} ({}) VALUES ({placeholders})",
            columns.join(",")
        );
        let mut q = sqlx::query(&sql);
        for column in columns {
            q = match &row[*column] {
                Value::Null => q.bind(Option::<String>::None),
                Value::String(v) => q.bind(v),
                Value::Number(v) => q.bind(v.as_i64().ok_or("备份整数无效")?),
                Value::Bool(v) => q.bind(i64::from(*v)),
                _ => return Err(format!("备份字段类型无效：{table}.{column}")),
            };
        }
        q.execute(&mut **tx).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn replace_snapshot(pool: &SqlitePool, before: &Value, data: &Value) -> Result<(), String> {
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    // Acquire a writer lock before comparing. Files have already been validated
    // and staged under unique names, so a rollback leaves the old vault intact.
    sqlx::query("UPDATE fly_meta SET value = value WHERE key = 'master_salt'")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    if &read_snapshot(&mut tx).await? != before {
        return Err("恢复准备期间保险库发生变化，未覆盖任何账号，请重试".into());
    }
    sqlx::query("PRAGMA defer_foreign_keys = ON")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    for table in [
        "entry_tags",
        "attachments",
        "password_history",
        "entries",
        "folders",
        "tags",
        "app_metadata",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    for (table, columns) in TABLES.iter().filter(|(t, _)| *t != "fly_meta") {
        insert_rows(&mut tx, table, columns, &data[*table]).await?;
    }
    // Never replace local master-key material or cached credentials.
    sqlx::query("DELETE FROM fly_meta WHERE key IN ('ios_bank_cards', 'ios_extras')")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    let portable = data["fly_meta"].as_array().ok_or("备份元数据无效")?;
    for row in portable {
        if !matches!(row["key"].as_str(), Some("ios_bank_cards" | "ios_extras")) {
            return Err("备份包含不可移植的密钥元数据".into());
        }
    }
    insert_rows(&mut tx, "fly_meta", &["key", "value"], &data["fly_meta"]).await?;
    tx.commit().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn commit_backup_restore(
    db: String,
    before: Value,
    data: Value,
    instances: tauri::State<'_, DbInstances>,
) -> Result<(), String> {
    replace_snapshot(&pool_for(&db, &instances).await?, &before, &data).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_is_atomic_and_rejects_concurrent_changes() {
        tauri::async_runtime::block_on(async {
            let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
            let schema = include_str!("../../src/lib/db.ts")
                .split_once("const INIT_SQL = `")
                .unwrap()
                .1
                .split_once("`;")
                .unwrap()
                .0;
            sqlx::raw_sql(schema).execute(&pool).await.unwrap();
            sqlx::query("ALTER TABLE entries ADD COLUMN custom_fields TEXT DEFAULT ''")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("CREATE TABLE fly_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO fly_meta VALUES ('master_salt','local-secret')")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query("INSERT INTO entries(id,title,website,domain,icon,icon_file,deleted_at) VALUES(3,'source','https://example.com','example.com','https://cdn.example/icon.png','icon_shared.png','old-trash')").execute(&pool).await.unwrap();
            let mut tx = pool.begin().await.unwrap();
            let before = read_snapshot(&mut tx).await.unwrap();
            tx.commit().await.unwrap();
            let mut next = before.clone();
            let sites = r#"["https://login.example.net","c{数字}-example.com"]"#;
            next["entries"][0]["browser_sites"] = serde_json::json!(sites);
            next["fly_meta"] = serde_json::json!([]);
            next["tags"] = serde_json::json!([{"id": 11,"name":"tag","color":"orange","sort_order":0,"created_at":"time"}]);
            next["folders"] = serde_json::json!([
                {"id":7,"name":"child","icon":"Folder","parent_id":20,"sort_order":1,"created_at":"time"},
                {"id":20,"name":"parent","icon":"Folder","parent_id":null,"sort_order":0,"created_at":"time"}
            ]);
            replace_snapshot(&pool, &before, &next).await.unwrap();
            let preserved =
                sqlx::query("SELECT domain,icon,icon_file,deleted_at,browser_sites FROM entries WHERE id=3")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            use sqlx::Row;
            assert_eq!(preserved.get::<String, _>("browser_sites"), sites);
            assert_eq!(preserved.get::<String, _>("domain"), "example.com");
            assert_eq!(
                preserved.get::<String, _>("icon"),
                "https://cdn.example/icon.png"
            );
            assert_eq!(preserved.get::<String, _>("icon_file"), "icon_shared.png");
            assert_eq!(preserved.get::<String, _>("deleted_at"), "old-trash");
            let salt: String =
                sqlx::query_scalar("SELECT value FROM fly_meta WHERE key='master_salt'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(salt, "local-secret");
            assert!(replace_snapshot(&pool, &before, &next)
                .await
                .unwrap_err()
                .contains("发生变化"));
            let mut tx = pool.begin().await.unwrap();
            let before = read_snapshot(&mut tx).await.unwrap();
            tx.commit().await.unwrap();
            next["entries"] = serde_json::json!([{"id":3}]); // fails after deleting old rows
            assert!(replace_snapshot(&pool, &before, &next).await.is_err());
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tags")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 1); // old snapshot survives rollback
            next["entries"] = serde_json::json!([]);
            next["folders"][0]["parent_id"] = serde_json::json!(999);
            assert!(replace_snapshot(&pool, &before, &next).await.is_err()); // deferred FK check
            let parent: i64 = sqlx::query_scalar("SELECT parent_id FROM folders WHERE id=7")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(parent, 20);
            sqlx::raw_sql(schema).execute(&pool).await.unwrap(); // simulate app restart
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tags")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 1); // defaults must not reappear after a restore
        });
    }
}
