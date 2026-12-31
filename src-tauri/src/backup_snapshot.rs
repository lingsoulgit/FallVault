use serde_json::{Map, Value};
use sqlx::{Sqlite, SqlitePool, Transaction};
use std::collections::{HashMap, HashSet};
use tauri_plugin_sql::{DbInstances, DbPool};

// Fixed table/column allowlist: no SQL supplied by the WebView is executed.
const TABLES: &[(&str, &[&str])] = &[
    ("spaces", &["id", "name", "icon", "color", "sort_order"]),
    (
        "folders",
        &[
            "id",
            "space_id",
            "name",
            "icon",
            "parent_id",
            "sort_order",
            "created_at",
        ],
    ),
    (
        "tags",
        &[
            "id",
            "space_id",
            "name",
            "color",
            "sort_order",
            "created_at",
        ],
    ),
    (
        "entries",
        &[
            "id",
            "space_id",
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

fn id(value: &Value) -> Result<i64, String> {
    value
        .as_i64()
        .filter(|v| (1..=9_007_199_254_740_991).contains(v))
        .ok_or_else(|| "备份 ID 无效".into())
}

// Validate even when a pooled connection has foreign_keys disabled. Legacy
// imports can reference existing rows but may only append to the default space.
fn prepare_restore(data: &mut Value, base: Option<&Value>) -> Result<(), String> {
    let mut spaces = HashSet::new();
    let mut folders = HashMap::new();
    let mut tags = HashMap::new();
    let mut entries = HashMap::new();
    for source in base.into_iter().chain(std::iter::once(&*data)) {
        for (table, columns) in TABLES {
            for row in source[*table]
                .as_array()
                .ok_or_else(|| format!("备份缺少 {table}"))?
            {
                if columns.iter().any(|c| row.get(*c).is_none()) {
                    return Err(format!("备份 {table} 的字段不完整"));
                }
                if columns[0] == "id" {
                    id(&row["id"])?;
                }
                if columns.contains(&"space_id") && !spaces.contains(&id(&row["space_id"])?) {
                    return Err(format!("备份 {table} 引用了不存在的空间"));
                }
                let unique = match *table {
                    "spaces" => spaces.insert(id(&row["id"])?),
                    "folders" => {
                        let parent = if row["parent_id"].is_null() {
                            None
                        } else {
                            Some(id(&row["parent_id"])?)
                        };
                        folders
                            .insert(id(&row["id"])?, (id(&row["space_id"])?, parent))
                            .is_none()
                    }
                    "tags" => tags
                        .insert(id(&row["id"])?, id(&row["space_id"])?)
                        .is_none(),
                    "entries" => {
                        let space = id(&row["space_id"])?;
                        if !row["folder_id"].is_null()
                            && folders.get(&id(&row["folder_id"])?).map(|f| f.0) != Some(space)
                        {
                            return Err("账号分类不存在或跨空间".into());
                        }
                        entries.insert(id(&row["id"])?, space).is_none()
                    }
                    "entry_tags" | "attachments" | "password_history" => {
                        let space = entries
                            .get(&id(&row["entry_id"])?)
                            .ok_or("备份引用的账号不存在")?;
                        if *table == "entry_tags" && tags.get(&id(&row["tag_id"])?) != Some(space) {
                            return Err("账号标签不存在或跨空间".into());
                        }
                        true
                    }
                    _ => true,
                };
                if !unique {
                    return Err(format!("备份 {table} 的 ID 重复"));
                }
            }
        }
    }
    if !spaces.contains(&1) {
        return Err("备份缺少默认空间".into());
    }
    if base.is_some() {
        for table in ["spaces", "app_metadata", "password_history"] {
            if !data[table].as_array().unwrap().is_empty() {
                return Err("旧版备份包含不支持的表数据".into());
            }
        }
        for table in ["folders", "tags", "entries"] {
            if data[table]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["space_id"] != 1)
            {
                return Err("旧版备份只能导入默认空间".into());
            }
        }
    }
    let mut depths = HashMap::new();
    for (&folder, &(space, mut parent)) in &folders {
        let mut depth = 1;
        while let Some(p) = parent {
            let &(parent_space, next) = folders.get(&p).ok_or("上级分类不存在")?;
            if space != parent_space {
                return Err("分类不能跨空间".into());
            }
            depth += 1;
            if depth > 3 {
                return Err("分类存在循环或超过三层".into());
            }
            parent = next;
        }
        depths.insert(folder, depth);
    }
    data["folders"]
        .as_array_mut()
        .unwrap()
        .sort_by_key(|row| depths[&row["id"].as_i64().unwrap()]);
    Ok(())
}

async fn insert_rows(
    tx: &mut Transaction<'_, Sqlite>,
    table: &str,
    columns: &[&str],
    rows: &Value,
) -> Result<(), String> {
    let rows = rows.as_array().ok_or_else(|| format!("备份缺少 {table}"))?;
    for row in rows {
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

async fn restore_rows(
    pool: &SqlitePool,
    before: &Value,
    mut data: Value,
    merge: bool,
) -> Result<(), String> {
    prepare_restore(&mut data, merge.then_some(before))?;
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
    if !merge {
        for table in [
            "entry_tags",
            "attachments",
            "password_history",
            "entries",
            "tags",
            "app_metadata",
        ] {
            sqlx::query(&format!("DELETE FROM {table}"))
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?;
        }
        // Delete leaves first, keeping the parent and space triggers enabled.
        for _ in 0..3 {
            let deleted = sqlx::query("DELETE FROM folders WHERE id NOT IN (SELECT parent_id FROM folders WHERE parent_id IS NOT NULL)")
                .execute(&mut *tx).await.map_err(|e| e.to_string())?;
            if deleted.rows_affected() == 0 {
                break;
            }
        }
        sqlx::query("DELETE FROM spaces")
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    for (table, columns) in TABLES.iter().filter(|(t, _)| *t != "fly_meta") {
        insert_rows(&mut tx, table, columns, &data[*table]).await?;
    }
    // Never replace local master-key material or cached credentials.
    if !merge {
        sqlx::query("DELETE FROM fly_meta WHERE key IN ('ios_bank_cards', 'ios_extras')")
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    let portable = data["fly_meta"].as_array().ok_or("备份元数据无效")?;
    for row in portable {
        if !matches!(row["key"].as_str(), Some("ios_bank_cards" | "ios_extras")) {
            return Err("备份包含不可移植的密钥元数据".into());
        }
        if merge {
            sqlx::query("DELETE FROM fly_meta WHERE key = ?")
                .bind(row["key"].as_str())
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?;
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
    merge: Option<bool>,
    instances: tauri::State<'_, DbInstances>,
) -> Result<(), String> {
    restore_rows(
        &pool_for(&db, &instances).await?,
        &before,
        data,
        merge.unwrap_or(false),
    )
    .await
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
            crate::spaces::migrate(&pool).await.unwrap();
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
            next["spaces"].as_array_mut().unwrap().push(serde_json::json!({"id":9,"name":"Work","icon":"Layers","color":"blue","sort_order":3}));
            next["entries"][0]["space_id"] = serde_json::json!(9);
            next["entries"][0]["folder_id"] = serde_json::json!(7);
            next["entry_tags"] = serde_json::json!([{"entry_id":3,"tag_id":11}]);
            next["tags"] = serde_json::json!([{"id": 11,"space_id":9,"name":"tag","color":"orange","sort_order":0,"created_at":"time"}]);
            next["folders"] = serde_json::json!([
                {"id":7,"space_id":9,"name":"child","icon":"Folder","parent_id":20,"sort_order":1,"created_at":"time"},
                {"id":20,"space_id":9,"name":"parent","icon":"Folder","parent_id":30,"sort_order":0,"created_at":"time"},
                {"id":30,"space_id":9,"name":"root","icon":"Folder","parent_id":null,"sort_order":0,"created_at":"time"}
            ]);
            restore_rows(&pool, &before, next.clone(), false)
                .await
                .unwrap();
            let preserved = sqlx::query(
                "SELECT domain,icon,icon_file,deleted_at,browser_sites FROM entries WHERE id=3",
            )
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
            assert!(restore_rows(&pool, &before, next.clone(), false)
                .await
                .unwrap_err()
                .contains("发生变化"));
            let mut tx = pool.begin().await.unwrap();
            let before = read_snapshot(&mut tx).await.unwrap();
            tx.commit().await.unwrap();
            assert_eq!(before["spaces"][1], next["spaces"][1]);
            assert_eq!(before["entries"][0]["space_id"], 9);
            assert_eq!(before["entries"][0]["folder_id"], 7);
            assert_eq!(before["entry_tags"], next["entry_tags"]);
            next["entries"][0]["title"] = Value::Null; // NOT NULL fails after deleting old rows
            assert!(restore_rows(&pool, &before, next.clone(), false)
                .await
                .is_err());
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tags")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 1); // old snapshot survives rollback
            next["entries"][0]["title"] = serde_json::json!("source");
            for (table, field, value) in [
                ("folders", "parent_id", 999),
                ("folders", "parent_id", 7),
                ("folders", "space_id", 1),
                ("tags", "space_id", 1),
                ("entries", "space_id", 1),
                ("entries", "space_id", 99),
                ("entry_tags", "tag_id", 12),
                ("entry_tags", "entry_id", 99),
            ] {
                let mut invalid = next.clone();
                invalid[table][0][field] = serde_json::json!(value);
                assert!(prepare_restore(&mut invalid, None).is_err());
            }
            next["folders"].as_array_mut().unwrap().push(serde_json::json!({"id":8,"space_id":9,"name":"fourth","icon":"Folder","parent_id":7,"sort_order":1,"created_at":"time"}));
            assert!(restore_rows(&pool, &before, next, false)
                .await
                .unwrap_err()
                .contains("三层"));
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

            // v1 only appends. Same tag name in a different space is legal.
            let mut tx = pool.begin().await.unwrap();
            let current = read_snapshot(&mut tx).await.unwrap();
            tx.commit().await.unwrap();
            let mut added = serde_json::json!({
                "spaces": [], "folders": [], "entries": [], "entry_tags": [],
                "attachments": [], "password_history": [], "app_metadata": [], "fly_meta": [],
                "tags": [{"id":12,"space_id":1,"name":"tag","color":"blue","sort_order":0,"created_at":"time"}]
            });
            added["entries"] = serde_json::json!([current["entries"][0]]);
            added["entries"][0]["id"] = serde_json::json!(4);
            added["entries"][0]["folder_id"] = Value::Null;
            added["entries"][0]["space_id"] = serde_json::json!(1);
            added["entry_tags"] = serde_json::json!([{"entry_id":4,"tag_id":12}]);
            let mut bad = added.clone();
            bad["entry_tags"][0]["tag_id"] = serde_json::json!(11);
            assert!(restore_rows(&pool, &current, bad, true).await.is_err());
            restore_rows(&pool, &current, added, true).await.unwrap();
            let mut tx = pool.begin().await.unwrap();
            let merged = read_snapshot(&mut tx).await.unwrap();
            tx.commit().await.unwrap();
            assert_eq!(merged["spaces"], current["spaces"]);
            assert_eq!(merged["entries"][0], current["entries"][0]);
            assert_eq!(merged["entries"][1]["id"], 4);
            assert_eq!(merged["entry_tags"][1]["tag_id"], 12);
            assert_eq!(merged["fly_meta"], current["fly_meta"]);
        });
    }
}
