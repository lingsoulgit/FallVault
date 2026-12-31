use sqlx::{Executor, SqlitePool};
use tauri_plugin_sql::{DbInstances, DbPool};

async fn pool(db: &str, instances: &DbInstances) -> Result<SqlitePool, String> {
    match instances.0.read().await.get(db) {
        Some(DbPool::Sqlite(pool)) => Ok(pool.clone()),
        _ => Err("保险库数据库未加载".into()),
    }
}

// Keep the old tag IDs, AUTOINCREMENT high-water mark and all links, including trash.
// DROP TABLE with foreign keys enabled cascades to entry_tags, so stage the links first.
const UPGRADE: &str = "
    ALTER TABLE entries ADD COLUMN space_id INTEGER NOT NULL DEFAULT 1 /* 所属空间 */;
    ALTER TABLE folders ADD COLUMN space_id INTEGER NOT NULL DEFAULT 1 /* 所属空间 */;
    -- 迁移暂存的账号标签关联
    CREATE TEMP TABLE saved_links AS SELECT entry_id /* 账号编号 */, tag_id /* 标签编号 */ FROM entry_tags;
    -- 空间内唯一的标签
    CREATE TABLE scoped_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT, /* 标签编号 */
      name TEXT NOT NULL, /* 标签名称 */
      space_id INTEGER NOT NULL DEFAULT 1, /* 所属空间 */
      color TEXT DEFAULT '#7DD3C0', /* 显示颜色 */
      sort_order INTEGER DEFAULT 0, /* 显示顺序 */
      created_at TEXT DEFAULT (datetime('now', 'localtime')), /* 创建时间 */
      UNIQUE (space_id, name)
    );
    INSERT INTO scoped_tags(id,name,color,sort_order,created_at)
        SELECT id,name,color,sort_order,created_at FROM tags;
    UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='tags'),0))
        WHERE name='scoped_tags';
    DROP TABLE tags;
    ALTER TABLE scoped_tags RENAME TO tags;
    INSERT OR IGNORE INTO entry_tags(entry_id,tag_id) SELECT entry_id,tag_id FROM saved_links;
    DROP TABLE saved_links;
";

pub(crate) async fn migrate(pool: &SqlitePool) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let legacy: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS (SELECT 1 FROM pragma_table_info('entries') WHERE name='space_id')",
    )
    .fetch_one(&mut *tx)
    .await?;
    if legacy {
        tx.execute(UPGRADE).await?;
        // Older imports may have deeper paths. Retain every folder and account;
        // promote only excess levels under their second-level ancestor.
        tx.execute("WITH RECURSIVE path(id,depth,second) AS (
            SELECT id,1,NULL FROM folders WHERE parent_id IS NULL
            UNION ALL SELECT f.id,p.depth+1,CASE WHEN p.depth=1 THEN f.id ELSE p.second END
            FROM folders f JOIN path p ON f.parent_id=p.id
        ) UPDATE folders SET parent_id=path.second FROM path WHERE folders.id=path.id AND path.depth>3").await?;
    }
    tx.execute(include_str!("spaces.sql")).await?;
    if legacy
        && sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *tx)
            .await?
            .is_some()
    {
        return Err(sqlx::Error::Protocol("空间迁移关联校验失败".into()));
    }
    tx.commit().await?;
    Ok(legacy)
}

#[tauri::command]
pub async fn migrate_spaces(
    db: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<bool, String> {
    let db_pool = pool(&db, &instances).await?;
    migrate(&db_pool).await.map_err(|e| e.to_string())
}

async fn move_batch(
    pool: &SqlitePool,
    ids: &[i64],
    space_id: i64,
    folder_id: Option<i64>,
    tag_ids: &[i64],
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let moved = sqlx::query(
        "UPDATE entries SET space_id=?,folder_id=?
        WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))",
    )
    .bind(space_id)
    .bind(folder_id)
    .bind(serde_json::json!(ids).to_string())
    .execute(&mut *tx)
    .await?;
    if moved.rows_affected() != ids.len() as u64 || ids.is_empty() {
        return Err(sqlx::Error::Protocol("账号已变更，请刷新后重试".into()));
    }
    if !tag_ids.is_empty() {
        sqlx::query(
            "INSERT OR IGNORE INTO entry_tags(entry_id,tag_id)
            SELECT e.value,t.value FROM json_each(?) e CROSS JOIN json_each(?) t",
        )
        .bind(serde_json::json!(ids).to_string())
        .bind(serde_json::json!(tag_ids).to_string())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

#[tauri::command]
pub async fn move_entries(
    db: String,
    instances: tauri::State<'_, DbInstances>,
    ids: Vec<i64>,
    space_id: i64,
    folder_id: Option<i64>,
    tag_ids: Vec<i64>,
) -> Result<(), String> {
    let db_pool = pool(&db, &instances).await?;
    move_batch(&db_pool, &ids, space_id, folder_id, &tag_ids)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn database() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        let schema = include_str!("../../src/lib/db.ts")
            .split_once("const INIT_SQL = `")
            .unwrap()
            .1
            .split_once("`;")
            .unwrap()
            .0;
        pool.execute(schema).await.unwrap();
        pool
    }

    #[test]
    fn migrates_legacy_without_rewriting_credentials_or_losing_references() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            pool.execute("ALTER TABLE entries DROP COLUMN space_id;
              ALTER TABLE folders DROP COLUMN space_id;
              DROP TABLE tags;
              -- 升级前的旧标签结构
              CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT /* 编号 */, name TEXT NOT NULL UNIQUE /* 名称 */,
                color TEXT /* 颜色 */, sort_order INTEGER /* 排序 */, created_at TEXT /* 创建时间 */);
              INSERT INTO tags VALUES(7,'共同','blue',6,'original'),(99,'deleted','red',1,'old');
              DELETE FROM tags WHERE id=99;
              INSERT INTO entries(id,title,username,is_favorite,sort_order,folder_id,deleted_at) VALUES
                  (8,'old','ciphertext',1,17,2,NULL),(9,'trash','old',0,18,NULL,'trash-time');
              INSERT INTO entry_tags VALUES (8,7),(9,7);
              INSERT INTO folders(id,name,parent_id) VALUES(21,'L2',2),(22,'L3',21),(23,'L4',22);")
                .await.unwrap();
            assert!(migrate(&pool).await.unwrap());
            assert!(!migrate(&pool).await.unwrap());
            let kept:i64 = sqlx::query_scalar("SELECT COUNT(*) FROM entries e
                JOIN entry_tags et ON e.id=et.entry_id JOIN tags t ON t.id=et.tag_id
                WHERE t.id=7 AND t.space_id=1 AND t.created_at='original' AND t.sort_order=6 AND e.space_id=1 AND
                ((e.id=8 AND username='ciphertext' AND is_favorite=1 AND e.sort_order=17 AND folder_id=2)
                OR (e.id=9 AND deleted_at='trash-time'))").fetch_one(&pool).await.unwrap();
            assert_eq!(kept, 2);
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT parent_id FROM folders WHERE id=23")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                21
            );
            pool.execute("INSERT INTO spaces(name) VALUES('公司')")
                .await
                .unwrap();
            let tag = pool
                .execute("INSERT INTO tags(name,space_id) VALUES('共同',2)")
                .await
                .unwrap();
            assert_eq!(tag.last_insert_rowid(), 100);
            assert!(pool
                .execute("INSERT INTO tags(name,space_id) VALUES('共同',1)")
                .await
                .is_err());
        });
    }

    #[test]
    fn guards_tree_and_moves_batch_atomically() {
        tauri::async_runtime::block_on(async {
            let pool = database().await;
            migrate(&pool).await.unwrap();
            pool.execute(
                "INSERT INTO spaces(name) VALUES('公司');
                INSERT INTO folders(id,name,parent_id,space_id) VALUES
                (11,'工作',NULL,2),(12,'子',11,2),(13,'孙',12,2),(14,'另',NULL,2);
                INSERT INTO tags(id,name,space_id) VALUES (11,'常用',2);
                INSERT INTO entries(id,title,folder_id) VALUES(1,'one',1),(2,'two',2);
                INSERT INTO entry_tags VALUES(1,1),(2,1);",
            )
            .await
            .unwrap();
            for sql in [
                "INSERT INTO folders(name,parent_id,space_id) VALUES('四',13,2)",
                "INSERT INTO folders(name,parent_id,space_id) VALUES('跨',11,1)",
                "UPDATE folders SET parent_id=14 WHERE id=11",
                "UPDATE folders SET parent_id=13 WHERE id=11",
                "UPDATE folders SET parent_id=1 WHERE id=13",
                "UPDATE entries SET folder_id=11 WHERE id=1",
                "INSERT INTO entry_tags VALUES(1,11)",
                "DELETE FROM spaces WHERE id=2",
            ] {
                assert!(pool.execute(sql).await.is_err(), "{sql}");
            }
            assert!(move_batch(&pool, &[1, 2], 2, Some(13), &[1]).await.is_err());
            assert!(move_batch(&pool, &[1, 999], 2, None, &[]).await.is_err());
            assert_eq!(
                sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM entry_tags WHERE tag_id=1")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                2
            );
            move_batch(&pool, &[1, 2], 2, Some(13), &[11])
                .await
                .unwrap();
            move_batch(&pool, &[1], 2, Some(12), &[]).await.unwrap();
            pool.execute("DELETE FROM folders WHERE id=11")
                .await
                .unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM entries e JOIN entry_tags t ON e.id=t.entry_id
                WHERE e.space_id=2 AND e.folder_id IS NULL AND t.tag_id=11"
                )
                .fetch_one(&pool)
                .await
                .unwrap(),
                2
            );
            assert!(sqlx::query("PRAGMA foreign_key_check")
                .fetch_optional(&pool)
                .await
                .unwrap()
                .is_none());
        });
    }
}
