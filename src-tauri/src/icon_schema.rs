use serde::Serialize;
use sqlx::{Connection, Row, SqliteConnection, SqlitePool};
use tauri_plugin_sql::{DbInstances, DbPool};

pub fn domain(website: &str) -> String {
    let website = website.trim();
    let has_scheme = website.split_once("://").is_some_and(|(scheme, _)| {
        scheme
            .as_bytes()
            .first()
            .is_some_and(|b| b.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    });
    let value = if has_scheme {
        website.to_owned()
    } else {
        format!("https://{website}")
    };
    let Ok(url) = reqwest::Url::parse(&value) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https") {
        return String::new();
    }
    let host = url.host_str().unwrap_or_default();
    let host = host.strip_prefix("www.").unwrap_or(host);
    let labels: Vec<_> = host.split('.').collect();
    let valid = labels.len() > 1
        && labels.iter().all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    let last = labels.last().copied().unwrap_or_default();
    if valid
        && ((last.len() >= 2 && last.bytes().all(|b| b.is_ascii_alphabetic()))
            || last.starts_with("xn--"))
    {
        host.to_owned()
    } else {
        String::new()
    }
}

fn network(value: &str) -> bool {
    value.to_ascii_lowercase().starts_with("https://")
        || value.to_ascii_lowercase().starts_with("http://")
}
fn basename(value: &str) -> String {
    value
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_owned()
}

// Preserve original column declarations, constraints, indexes and triggers; only
// insert/reorder the two new columns instead of projecting a lossy fixed schema.
fn ordered_definition(sql: &str) -> Result<String, String> {
    let start = sql.find('(').ok_or("entries 表结构无效")?;
    let end = sql.rfind(')').ok_or("entries 表结构无效")?;
    let body = &sql[start + 1..end];
    let mut parts = Vec::new();
    let mut depth = 0;
    let mut quoted = None;
    let mut offset = 0;
    let mut chars = body.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if let Some(close) = quoted {
            if c == close {
                if chars.peek().is_some_and(|(_, next)| *next == close) {
                    chars.next();
                } else {
                    quoted = None;
                }
            }
        } else {
            match c {
                '\'' | '"' | '`' => quoted = Some(c),
                '[' => quoted = Some(']'),
                '(' => depth += 1,
                ')' => depth -= 1,
                ',' if depth == 0 => {
                    parts.push(body[offset..i].trim().to_owned());
                    offset = i + 1;
                }
                _ => {}
            }
        }
    }
    parts.push(body[offset..].trim().to_owned());
    let name = |part: &str| {
        part.split_whitespace()
            .next()
            .unwrap_or_default()
            .trim_matches(['"', '`', '[', ']'])
            .to_ascii_lowercase()
    };
    let domain_def = parts
        .iter()
        .find(|p| name(p) == "domain")
        .cloned()
        .unwrap_or("domain TEXT NOT NULL DEFAULT ''".into());
    let file_def = parts
        .iter()
        .find(|p| name(p) == "icon_file")
        .cloned()
        .unwrap_or("icon_file TEXT NOT NULL DEFAULT ''".into());
    let mut ordered = Vec::new();
    for part in parts {
        let column = name(&part);
        if column == "domain" || column == "icon_file" {
            continue;
        }
        ordered.push(part);
        if column == "website" {
            ordered.push(domain_def.clone());
        }
        if column == "icon" {
            ordered.push(file_def.clone());
        }
    }
    Ok(format!(
        "CREATE TABLE entries_icon_new ({}){}",
        ordered.join(","),
        &sql[end + 1..]
    ))
}

#[derive(Serialize, Default)]
pub struct MigrationReport {
    pub migrated: u64,
    pub inferred_sources: u64,
    pub schema_changed: bool,
}

async fn migrate_transaction(connection: &mut SqliteConnection) -> Result<MigrationReport, String> {
    let columns = sqlx::query("PRAGMA table_info(entries)")
        .fetch_all(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    let names: Vec<String> = columns.iter().map(|r| r.get("name")).collect();
    let legacy_exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='icon_sources'",
    )
    .fetch_one(&mut *connection)
    .await
    .map_err(|e| e.to_string())?;
    let marked: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM app_metadata WHERE key='entry_icons_v1'")
            .fetch_one(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
    if marked > 0
        && legacy_exists == 0
        && names.iter().any(|n| n == "domain")
        && names.iter().any(|n| n == "icon_file")
    {
        return Ok(MigrationReport::default());
    }
    let aliases = if legacy_exists > 0 {
        sqlx::query("SELECT url,domain,icon FROM icon_sources ORDER BY url")
            .fetch_all(&mut *connection)
            .await
            .map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };
    let create: String =
        sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE type='table' AND name='entries'")
            .fetch_one(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
    let objects = sqlx::query("SELECT name,type,sql FROM sqlite_master WHERE tbl_name='entries' AND type IN ('index','trigger') AND sql IS NOT NULL").fetch_all(&mut *connection).await.map_err(|e|e.to_string())?;
    let rows = sqlx::query("SELECT * FROM entries ORDER BY id")
        .fetch_all(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    let rebuild = !names.windows(2).any(|pair| pair == ["website", "domain"])
        || !names.windows(2).any(|pair| pair == ["icon", "icon_file"]);
    let sequence_table: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE name='sqlite_sequence'")
            .fetch_one(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
    let sequence: Option<i64> = if sequence_table > 0 {
        sqlx::query_scalar("SELECT seq FROM sqlite_sequence WHERE name='entries'")
            .fetch_optional(&mut *connection)
            .await
            .map_err(|e| e.to_string())?
    } else {
        None
    };
    if rebuild {
        sqlx::query(&ordered_definition(&create)?)
            .execute(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
        let fields = names
            .iter()
            .map(|n| format!("\"{}\"", n.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(",");
        sqlx::query(&format!(
            "INSERT INTO entries_icon_new ({fields}) SELECT {fields} FROM entries"
        ))
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
        sqlx::query("DROP TABLE entries")
            .execute(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
        sqlx::query("ALTER TABLE entries_icon_new RENAME TO entries")
            .execute(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
        if let Some(sequence) = sequence {
            sqlx::query("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='entries'")
                .bind(sequence)
                .execute(&mut *connection)
                .await
                .map_err(|e| e.to_string())?;
        }
    } else {
        for object in &objects {
            if object.get::<String, _>("type") == "trigger" {
                let name: String = object.get("name");
                sqlx::query(&format!("DROP TRIGGER \"{}\"", name.replace('"', "\"\"")))
                    .execute(&mut *connection)
                    .await
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    let mut report = MigrationReport {
        schema_changed: rebuild,
        ..Default::default()
    };
    let mut usage = std::collections::HashMap::<String, usize>::new();
    for row in rows {
        let id: i64 = row.get("id");
        let website: String = row
            .try_get::<Option<String>, _>("website")
            .ok()
            .flatten()
            .unwrap_or_default();
        let old: String = row
            .try_get::<Option<String>, _>("icon")
            .ok()
            .flatten()
            .unwrap_or_default();
        let mut file: String = row
            .try_get::<Option<String>, _>("icon_file")
            .ok()
            .flatten()
            .unwrap_or_default();
        let domain = domain(&website);
        let mut source = old.clone();
        if network(&old) {
            if file.is_empty() {
                file = aliases
                    .iter()
                    .find(|a| a.get::<String, _>("url") == old)
                    .map(|a| a.get("icon"))
                    .unwrap_or_default();
            }
        } else if !old.is_empty() && old != "Lock" && old != "domain-initial" {
            if file.is_empty() {
                file = old.clone();
            }
            source = String::new();
        }
        if source.is_empty() && !file.is_empty() {
            let mut choices: Vec<_> = aliases
                .iter()
                .filter(|a| {
                    let icon: String = a.get("icon");
                    network(&a.get::<String, _>("url"))
                        && (icon == file || basename(&icon) == basename(&file))
                })
                .collect();
            choices.sort_by_key(|a| a.get::<String, _>("domain") != domain);
            if !choices.is_empty() {
                let key = format!("{domain}:{file}");
                let used = usage.entry(key).or_default();
                let preferred: Vec<_> = choices
                    .iter()
                    .filter(|a| a.get::<String, _>("domain") == domain)
                    .collect();
                source = if preferred.is_empty() {
                    choices[*used % choices.len()].get("url")
                } else {
                    preferred[*used % preferred.len()].get("url")
                };
                *used += 1;
                report.inferred_sources += 1;
            }
        }
        sqlx::query("UPDATE entries SET domain=?, icon=?, icon_file=? WHERE id=?")
            .bind(domain)
            .bind(source)
            .bind(file)
            .bind(id)
            .execute(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
        report.migrated += 1;
    }
    for object in objects {
        if rebuild || object.get::<String, _>("type") == "trigger" {
            let sql: String = object.get("sql");
            sqlx::query(&sql)
                .execute(&mut *connection)
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_entries_domain ON entries(domain)")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_entries_icon_file ON entries(icon_file)")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_entries_icon_source ON entries(icon,icon_file)")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("DROP TABLE IF EXISTS icon_sources")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("INSERT OR REPLACE INTO app_metadata VALUES ('entry_icons_v1','1')")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    let violations = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    if !violations.is_empty() {
        return Err("图标迁移外键校验失败，已回滚".into());
    }
    Ok(report)
}

pub async fn migrate_with_pool(pool: &SqlitePool) -> Result<MigrationReport, String> {
    let mut connection = pool.acquire().await.map_err(|e| e.to_string())?;
    sqlx::query("PRAGMA foreign_keys=OFF")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string())?;
    let result = async {
        sqlx::query("BEGIN IMMEDIATE")
            .execute(&mut *connection)
            .await
            .map_err(|e| e.to_string())?;
        match migrate_transaction(&mut connection).await {
            Ok(report) => {
                if let Err(error) = sqlx::query("COMMIT").execute(&mut *connection).await {
                    let _ = sqlx::query("ROLLBACK").execute(&mut *connection).await;
                    Err(error.to_string())
                } else {
                    Ok(report)
                }
            }
            Err(error) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *connection).await;
                Err(error)
            }
        }
    }
    .await;
    let restored = sqlx::query("PRAGMA foreign_keys=ON")
        .execute(&mut *connection)
        .await
        .map_err(|e| e.to_string());
    restored?;
    connection
        .clear_cached_statements()
        .await
        .map_err(|e| e.to_string())?;
    result
}

#[tauri::command]
pub async fn migrate_entry_icons(
    db: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<MigrationReport, String> {
    let pool = {
        let pools = instances.0.read().await;
        match pools.get(&db) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            _ => return Err("保险库数据库未加载".into()),
        }
    };
    migrate_with_pool(&pool).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn domain_matches_frontend_normalization() {
        assert_eq!(
            domain(" HTTPS://WWW.Example.com:8443/account "),
            "example.com"
        );
        assert_eq!(domain("www.www.example.com/path"), "www.example.com");
        assert_eq!(
            domain("example.com/redirect?url=https://other.example"),
            "example.com"
        );
        assert_eq!(domain("app.example.com"), "app.example.com");
        assert_eq!(domain("https://abcdef"), "");
        assert_eq!(domain("ftp://example.com"), "");
    }
    async fn old_pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let source = include_str!("../../src/lib/db.ts");
        let schema = source
            .split_once("const INIT_SQL = `")
            .unwrap()
            .1
            .split_once("`;")
            .unwrap()
            .0;
        let schema = schema
            .replace("  domain TEXT NOT NULL DEFAULT '',", "")
            .replace("  icon_file TEXT NOT NULL DEFAULT '',", "");
        sqlx::raw_sql(&schema).execute(&pool).await.unwrap();
        sqlx::raw_sql("ALTER TABLE entries ADD COLUMN extra TEXT DEFAULT 'a,b'; ALTER TABLE entries ADD COLUMN custom_fields TEXT DEFAULT ''; CREATE TABLE icon_sources(url TEXT PRIMARY KEY,domain TEXT,icon TEXT); CREATE INDEX custom_entries_title ON entries(title); CREATE TRIGGER custom_entries_update AFTER UPDATE ON entries BEGIN UPDATE entries SET extra='changed' WHERE id=NEW.id; END;").execute(&pool).await.unwrap();
        pool
    }
    #[test]
    fn schema_migration_preserves_fields_trash_relationships_order_and_sequence() {
        tauri::async_runtime::block_on(async {
            let pool = old_pool().await;
            sqlx::raw_sql("INSERT INTO entries(id,title,website,icon,username,notes,deleted_at,folder_id) VALUES (7,'kept','https://www.navicat.com/en/','icon_old.png','encrypted-user','encrypted-notes','2000-01-01',1),(8,'url','https://navicat.com','https://icons.example/logo.png','','',NULL,1); INSERT INTO entries(id,title) VALUES(99,'deleted'); DELETE FROM entries WHERE id=99; INSERT INTO attachments(entry_id,file_name,file_path) VALUES(7,'file','encrypted.fa'); INSERT INTO entry_tags VALUES(7,1); INSERT INTO password_history(entry_id,old_password) VALUES(7,'secret'); INSERT INTO icon_sources VALUES('https://icons.example/logo.png','navicat.com','icon_old.png');").execute(&pool).await.unwrap();
            let report = migrate_with_pool(&pool).await.unwrap();
            assert_eq!(report.migrated, 2);
            assert_eq!(report.inferred_sources, 1);
            let rows = sqlx::query("SELECT * FROM entries ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(
                rows[0].get::<String, _>("icon"),
                "https://icons.example/logo.png"
            );
            assert_eq!(rows[0].get::<String, _>("icon_file"), "icon_old.png");
            assert_eq!(rows[0].get::<String, _>("domain"), "navicat.com");
            assert_eq!(rows[0].get::<String, _>("username"), "encrypted-user");
            assert_eq!(rows[0].get::<String, _>("deleted_at"), "2000-01-01");
            assert_eq!(
                rows[0].get::<String, _>("extra"),
                "a,b",
                "migration must not fire application triggers"
            );
            assert_eq!(rows[1].get::<String, _>("icon_file"), "icon_old.png");
            let cols = sqlx::query("PRAGMA table_info(entries)")
                .fetch_all(&pool)
                .await
                .unwrap()
                .iter()
                .map(|r| r.get::<String, _>("name"))
                .collect::<Vec<_>>();
            assert!(cols.windows(2).any(|p| p == ["website", "domain"]));
            assert!(cols.windows(2).any(|p| p == ["icon", "icon_file"]));
            for table in ["attachments", "entry_tags", "password_history"] {
                assert_eq!(
                    sqlx::query_scalar::<_, i64>(&format!("SELECT COUNT(*) FROM {table}"))
                        .fetch_one(&pool)
                        .await
                        .unwrap(),
                    1
                );
            }
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name='icon_sources'"
                )
                .fetch_one(&pool)
                .await
                .unwrap(),
                0
            );
            assert_eq!(migrate_with_pool(&pool).await.unwrap().migrated, 0);
            let next = sqlx::query("INSERT INTO entries(title) VALUES ('next')")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(next.last_insert_rowid(), 100);
            sqlx::query("UPDATE entries SET title='changed' WHERE id=7")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT extra FROM entries WHERE id=7")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                "changed"
            );
            assert!(sqlx::query("PRAGMA foreign_key_check")
                .fetch_all(&pool)
                .await
                .unwrap()
                .is_empty());
            pool.close().await;
        });
    }
    #[test]
    fn schema_migration_failure_rolls_back_table_and_sources() {
        tauri::async_runtime::block_on(async {
            let pool = old_pool().await;
            sqlx::query("PRAGMA foreign_keys=OFF")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO attachments(entry_id,file_name,file_path) VALUES(999,'bad','orphan')",
            )
            .execute(&pool)
            .await
            .unwrap();
            assert!(migrate_with_pool(&pool).await.is_err());
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name='icon_sources'"
                )
                .fetch_one(&pool)
                .await
                .unwrap(),
                1
            );
            let cols = sqlx::query("PRAGMA table_info(entries)")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert!(!cols
                .iter()
                .any(|r| r.get::<String, _>("name") == "icon_file"));
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA foreign_keys")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                1
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM app_metadata WHERE key='entry_icons_v1'"
                )
                .fetch_one(&pool)
                .await
                .unwrap(),
                0
            );
            pool.close().await;
        });
    }
}
