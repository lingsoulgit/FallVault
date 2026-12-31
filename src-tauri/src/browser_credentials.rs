use serde::Deserialize;
use sqlx::SqlitePool;
use tauri_plugin_sql::{DbInstances, DbPool};

fn default_space_id() -> i64 {
    1
}

// The unlocked desktop encrypts new values before invoking this command.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CredentialChange {
    Create {
        #[serde(default = "default_space_id")]
        space_id: i64,
        title: String,
        website: String,
        domain: String,
        username: String,
        password: String,
        last_id: i64,
    },
    Update {
        #[serde(default = "default_space_id")]
        space_id: i64,
        id: i64,
        title: String,
        website: Option<String>,
        browser_sites: String,
        username: String,
        before: String,
        password: String,
        history: Option<String>,
    },
}

async fn commit(
    pool: &SqlitePool,
    salt: &str,
    change: CredentialChange,
) -> Result<Option<i64>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let id = match change {
        CredentialChange::Create {
            space_id,
            title,
            website,
            domain,
            username,
            password,
            last_id,
        } => {
            let result = sqlx::query(
                "INSERT INTO entries(title, website, domain, username, password, space_id, sort_order)
                 SELECT ?, ?, ?, ?, ?, s.id,
                        (SELECT COALESCE(MIN(sort_order), 0) - 1 FROM entries)
                 FROM spaces s WHERE s.id = ?
                 AND (SELECT COALESCE(MAX(id), 0) FROM entries
                      WHERE space_id = s.id AND deleted_at IS NULL) = ?
                 AND (SELECT value FROM fly_meta WHERE key = 'master_salt') = ?",
            )
            .bind(title)
            .bind(website)
            .bind(domain)
            .bind(username)
            .bind(password)
            .bind(space_id)
            .bind(last_id)
            .bind(salt)
            .execute(&mut *tx)
            .await?;
            if result.rows_affected() != 1 {
                return Ok(None);
            }
            result.last_insert_rowid()
        }
        CredentialChange::Update {
            space_id,
            id,
            title,
            website,
            browser_sites,
            username,
            before,
            password,
            history,
        } => {
            let result = sqlx::query(
                "UPDATE entries SET password = ?, updated_at = datetime('now', 'localtime')
                 WHERE id = ? AND space_id = ? AND deleted_at IS NULL
                 AND EXISTS (SELECT 1 FROM spaces WHERE id = entries.space_id)
                 AND title = ? AND website IS ?
                 AND browser_sites = ? AND username = ? AND password = ?
                 AND (SELECT value FROM fly_meta WHERE key = 'master_salt') = ?",
            )
            .bind(password)
            .bind(id)
            .bind(space_id)
            .bind(title)
            .bind(website)
            .bind(browser_sites)
            .bind(username)
            .bind(before)
            .bind(salt)
            .execute(&mut *tx)
            .await?;
            if result.rows_affected() != 1 {
                return Ok(None);
            }
            if let Some(old) = history {
                sqlx::query("INSERT INTO password_history(entry_id, old_password) VALUES (?, ?)")
                    .bind(id)
                    .bind(old)
                    .execute(&mut *tx)
                    .await?;
            }
            id
        }
    };
    tx.commit().await?;
    Ok(Some(id))
}

#[tauri::command]
pub async fn commit_browser_credential(
    window: tauri::WebviewWindow,
    db: String,
    salt: String,
    change: CredentialChange,
    instances: tauri::State<'_, DbInstances>,
) -> Result<Option<i64>, ()> {
    if window.label() != "main" || salt.is_empty() {
        return Err(());
    }
    let pool = match instances.0.read().await.get(&db) {
        Some(DbPool::Sqlite(pool)) => pool.clone(),
        _ => return Err(()),
    };
    commit(&pool, &salt, change).await.map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_and_history_commit_together_and_reject_stale_writes() {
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
            sqlx::raw_sql(
                "CREATE TABLE fly_meta(key TEXT PRIMARY KEY, value TEXT);
                           INSERT INTO fly_meta VALUES('master_salt','active');",
            )
            .execute(&pool)
            .await
            .unwrap();
            let create = |space_id| CredentialChange::Create {
                space_id,
                title: "test".into(),
                website: "https://example.org".into(),
                domain: "example.org".into(),
                username: "user-cipher".into(),
                password: "first-cipher".into(),
                last_id: 0,
            };
            assert_eq!(commit(&pool, "old", create(1)).await.unwrap(), None);
            assert_eq!(commit(&pool, "active", create(1)).await.unwrap(), Some(1));
            assert_eq!(commit(&pool, "active", create(1)).await.unwrap(), None);
            sqlx::query(
                "UPDATE entries SET notes='note', totp_secret='seed', folder_id=1, is_favorite=1",
            )
            .execute(&pool)
            .await
            .unwrap();
            let update = |space_id| CredentialChange::Update {
                space_id,
                id: 1,
                title: "test".into(),
                website: Some("https://example.org".into()),
                browser_sites: "[]".into(),
                username: "user-cipher".into(),
                before: "first-cipher".into(),
                password: "new-cipher".into(),
                history: Some("history-cipher".into()),
            };
            assert_eq!(commit(&pool, "active", create(2)).await.unwrap(), None);
            sqlx::query("INSERT INTO spaces(id, name) VALUES(2, 'Work')")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(commit(&pool, "active", create(2)).await.unwrap(), Some(2));
            assert_eq!(commit(&pool, "active", create(2)).await.unwrap(), None);
            let second: (i64, i64) =
                sqlx::query_as("SELECT space_id, sort_order FROM entries WHERE id = 2")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            assert_eq!(second, (2, -2));
            assert_eq!(commit(&pool, "active", update(2)).await.unwrap(), None);
            sqlx::query("CREATE TRIGGER fail_history BEFORE INSERT ON password_history BEGIN SELECT RAISE(ABORT, 'test'); END")
                .execute(&pool).await.unwrap();
            assert!(commit(&pool, "active", update(1)).await.is_err());
            sqlx::query("DROP TRIGGER fail_history")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(commit(&pool, "active", update(1)).await.unwrap(), Some(1));
            assert_eq!(commit(&pool, "active", update(1)).await.unwrap(), None);
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM entries e JOIN password_history h ON e.id=h.entry_id
                WHERE password='new-cipher' AND old_password='history-cipher' AND notes='note' AND totp_secret='seed'
                AND folder_id=1 AND is_favorite=1").fetch_one(&pool).await.unwrap();
            assert_eq!(count, 1);
        });
    }
}
