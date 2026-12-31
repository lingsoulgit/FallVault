import { invoke } from '@tauri-apps/api/core';
import { getWebsiteDomain } from './entryIcon';
import Database from '@tauri-apps/plugin-sql';
import type { Entry, Folder, Tag, Space, PasswordHistory, Attachment } from '@/types';
import { getMasterKey, encryptField, decryptField, isEncryptedField } from './crypto';
import { ENCRYPTED_ENTRY_FIELDS, encryptedFieldLabel } from './entryEncryption';
import { getDbPath } from './dbPath';
import { markVaultChanged } from './vaultChange';
import { prepareIconForSave, finishIconSave, collectUnusedIcons } from './iconStore';

let db: Database | null = null;
let databaseReady = false;
let initializingDatabase: Promise<Database> | undefined;

const INIT_SQL = `
-- 账号空间
CREATE TABLE IF NOT EXISTS spaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT, /* 空间编号 */
  name TEXT NOT NULL UNIQUE, /* 空间名称 */
  icon TEXT NOT NULL DEFAULT 'Layers', /* 图标 */
  color TEXT NOT NULL DEFAULT '#7DD3C0', /* 标识颜色 */
  sort_order INTEGER NOT NULL DEFAULT 0 /* 显示顺序 */
);
INSERT OR IGNORE INTO spaces (id, name) VALUES (1, '默认空间');

-- 分类表
CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  icon TEXT DEFAULT 'Folder',
  space_id INTEGER NOT NULL DEFAULT 1, /* 所属空间 */
  parent_id INTEGER DEFAULT NULL,
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
);

-- 初始化标记，避免用户删除默认数据后下次启动又被自动补回
CREATE TABLE IF NOT EXISTS app_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 标签表
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  space_id INTEGER NOT NULL DEFAULT 1, /* 所属空间 */
  color TEXT DEFAULT '#7DD3C0',
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  UNIQUE (space_id, name)
);

-- 账号条目表
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  website TEXT DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  browser_sites TEXT NOT NULL DEFAULT '[]' /* 插件关联网址与推荐规则 */,
  notes TEXT DEFAULT '',
  totp_secret TEXT DEFAULT '',
  icon TEXT DEFAULT 'Lock',
  icon_file TEXT NOT NULL DEFAULT '',
  space_id INTEGER NOT NULL DEFAULT 1, /* 所属空间 */
  folder_id INTEGER DEFAULT NULL,
  is_favorite INTEGER DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  updated_at TEXT DEFAULT (datetime('now', 'localtime')),
  deleted_at TEXT DEFAULT NULL,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
);

-- 条目-标签关联表
CREATE TABLE IF NOT EXISTS entry_tags (
  entry_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  PRIMARY KEY (entry_id, tag_id),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
);

-- 附件表
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);

-- 密码历史表
CREATE TABLE IF NOT EXISTS password_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL,
  old_password TEXT NOT NULL,
  changed_at TEXT DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
);

-- 插入默认分类
INSERT OR IGNORE INTO folders (id, name, icon, sort_order)
SELECT id, name, icon, sort_order
FROM (
  SELECT 1 AS id, '默认' AS name, 'Inbox' AS icon, 0 AS sort_order
  UNION ALL SELECT 2, '游戏', 'Gamepad2', 1
  UNION ALL SELECT 3, '社交', 'MessageCircle', 2
  UNION ALL SELECT 4, '银行', 'Landmark', 3
  UNION ALL SELECT 5, '工作', 'Briefcase', 4
)
WHERE NOT EXISTS (SELECT 1 FROM folders)
  AND NOT EXISTS (SELECT 1 FROM app_metadata WHERE key = 'default_folders_seeded');

INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('default_folders_seeded', '1');

-- 插入默认标签
INSERT OR IGNORE INTO tags (id, name, color)
SELECT id, name, color FROM (
  SELECT 1 AS id, '常用' AS name, '#7DD3C0' AS color
  UNION ALL SELECT 2, '重要', '#F59E0B'
  UNION ALL SELECT 3, '待更新', '#D4B070'
  UNION ALL SELECT 4, '游戏', '#C0C8D8'
  UNION ALL SELECT 5, '银行', '#7DB8D3'
) WHERE NOT EXISTS (SELECT 1 FROM app_metadata WHERE key = 'default_tags_seeded');
INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('default_tags_seeded', '1');

-- 兼容迁移：老库补充新增列（如 totp_secret）
`;

export function initDatabase(): Promise<Database> {
  if (!initializingDatabase) initializingDatabase = initializeDatabase().catch((error) => { initializingDatabase = undefined; throw error; });
  return initializingDatabase;
}

async function initializeDatabase(): Promise<Database> {
  if (db && databaseReady) return db;
  db = await Database.load(await getDbPath());
  await db.execute('PRAGMA foreign_keys = ON');
  await db.execute(INIT_SQL);
  const columns = await db.select<{ name: string }[]>('PRAGMA table_info(entries)');
  if (!columns.some(c => c.name === 'browser_sites')) {
    await db.execute("ALTER TABLE entries ADD COLUMN browser_sites TEXT NOT NULL DEFAULT '[]'");
  }
  // 仅跳过已有列，其他迁移错误交给更新程序处理。
  const migrations = [
    ['totp_secret', "TEXT DEFAULT ''"],
    ['custom_fields', "TEXT DEFAULT ''"],
    ['deleted_at', 'TEXT DEFAULT NULL'],
    ['sort_order', 'INTEGER DEFAULT 0'],
  ] as const;
  for (const [name, definition] of migrations) {
    if (!columns.some(c => c.name === name)) {
      await db.execute(`ALTER TABLE entries ADD COLUMN ${name} ${definition}`);
    }
  }
  const entryOrderMigration = await db.select<{ value: string }[]>(
    'SELECT value FROM app_metadata WHERE key = ?', ['entry_sort_order_initialized']
  );
  if (entryOrderMigration.length === 0) {
    await db.execute(`UPDATE entries
      SET sort_order = (
        SELECT COUNT(*) FROM entries AS earlier
        WHERE earlier.is_favorite > entries.is_favorite
          OR (earlier.is_favorite = entries.is_favorite AND earlier.updated_at > entries.updated_at)
          OR (earlier.is_favorite = entries.is_favorite AND earlier.updated_at = entries.updated_at AND earlier.id > entries.id)
      )`);
    await db.execute("INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('entry_sort_order_initialized', '1')");
  }
  const tagColumns = await db.select<{ name: string }[]>('PRAGMA table_info(tags)');
  if (!tagColumns.some(c => c.name === 'sort_order')) {
    await db.execute('ALTER TABLE tags ADD COLUMN sort_order INTEGER DEFAULT 0');
  }
  const tagOrderMigration = await db.select<{ value: string }[]>(
    'SELECT value FROM app_metadata WHERE key = ?', ['tag_sort_order_initialized']
  );
  if (tagOrderMigration.length === 0) {
    await db.execute(`UPDATE tags
      SET sort_order = (SELECT COUNT(*) FROM tags AS earlier WHERE earlier.name < tags.name)`);
    await db.execute("INSERT OR IGNORE INTO app_metadata (key, value) VALUES ('tag_sort_order_initialized', '1')");
  }
  await db.execute('CREATE INDEX IF NOT EXISTS idx_entries_deleted_at ON entries(deleted_at)');
  const legacySpaces = !columns.some(c => c.name === 'space_id');
  // 将仍使用旧默认紫色的“重要”标签迁移为橙色；用户自定义过的颜色保持不变
  if (legacySpaces) await db.execute(
    "UPDATE tags SET color = ? WHERE name = ? AND color = ?",
    ['#F59E0B', '重要', '#9B8DB5']
  );
  try {
    const report = await invoke<{ migrated: number; schema_changed: boolean }>('migrate_entry_icons', { db: await getDbPath() });
    const upgraded = await invoke<boolean>('migrate_spaces', { db: await getDbPath() });
    if (report.schema_changed || upgraded) {
      // SQLx caches SELECT * column metadata; use a fresh pool after rebuilding entries.
      db = await Database.load(await getDbPath());
      await db.execute('PRAGMA foreign_keys = ON');
    }
    if (report.migrated || upgraded) markVaultChanged();
  } catch (error) { db = null; throw error; }
  databaseReady = true;
  return db;
}

export function getDb(): Database {
  if (!db || !databaseReady) throw new Error('Database not initialized');
  return db;
}

// 将 WAL 数据落盘到主库（防止恢复备份/退出时丢失 master 校验与最新写入）
export async function checkpointDatabase(): Promise<void> {
  try {
    const d = getDb();
    await d.execute('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch { /* ignore */ }
}

// === Spaces ===
export function getSpaces(): Promise<Space[]> {
  return getDb().select('SELECT * FROM spaces ORDER BY sort_order, id');
}

export function getEntryCounts(): Promise<{ space_id: number; folder_id: number | null; count: number }[]> {
  return getDb().select('SELECT space_id, folder_id, COUNT(*) AS count FROM entries WHERE deleted_at IS NULL GROUP BY space_id, folder_id');
}

export async function createSpace(name: string, icon: string, color: string): Promise<number> {
  const result = await getDb().execute(
    'INSERT INTO spaces (name, icon, color, sort_order) SELECT ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM spaces',
    [name.trim(), icon, color]
  );
  markVaultChanged();
  return Number(result.lastInsertId);
}

export async function updateSpace(id: number, name: string, icon: string, color: string): Promise<void> {
  await getDb().execute('UPDATE spaces SET name = ?, icon = ?, color = ? WHERE id = ?', [name.trim(), icon, color, id]);
  markVaultChanged();
}

export async function deleteSpace(id: number): Promise<void> {
  const result = await getDb().execute(`DELETE FROM spaces WHERE id = ? AND id <> 1
    AND NOT EXISTS (SELECT 1 FROM entries WHERE space_id = spaces.id)
    AND NOT EXISTS (SELECT 1 FROM folders WHERE space_id = spaces.id)
    AND NOT EXISTS (SELECT 1 FROM tags WHERE space_id = spaces.id)`, [id]);
  if (!result.rowsAffected) throw new Error('请先移出所有账号（含回收站），并清空文件夹和标签');
  markVaultChanged();
}

export async function reorderSpaces(ids: number[]): Promise<void> {
  await getDb().execute(`UPDATE spaces SET sort_order = positions.key
    FROM json_each(?) AS positions WHERE spaces.id = positions.value`, [JSON.stringify(ids)]);
  markVaultChanged();
}

export async function moveEntries(ids: number[], spaceId: number, folderId: number | null, tagIds: number[]): Promise<void> {
  await invoke('move_entries', { db: await getDbPath(), ids, spaceId, folderId, tagIds });
  markVaultChanged();
}

// === Folders ===
export async function getFolders(): Promise<Folder[]> {
  return getDb().select('SELECT * FROM folders ORDER BY sort_order, created_at, id');
}

export async function createFolder(name: string, icon: string = 'Folder', parentId: number | null = null, spaceId = 1): Promise<number> {
  const result = await getDb().execute(
    'INSERT INTO folders (name, icon, parent_id, space_id, sort_order) SELECT ?, ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM folders WHERE space_id = ? AND parent_id IS ?',
    [name, icon, parentId, spaceId, spaceId, parentId]
  );
  markVaultChanged();
  return Number(result.lastInsertId);
}

export async function moveFolder(id: number, parentId: number | null): Promise<void> {
  await getDb().execute(`UPDATE folders SET parent_id = ?, sort_order = (
    SELECT COALESCE(MAX(f.sort_order), -1) + 1 FROM folders f
    WHERE f.space_id = folders.space_id AND f.parent_id IS ?
  ) WHERE id = ?`, [parentId, parentId, id]);
  markVaultChanged();
}

export async function reorderFolders(ids: number[]): Promise<void> {
  for (let index = 0; index < ids.length; index++) {
    await getDb().execute('UPDATE folders SET sort_order = ? WHERE id = ?', [index, ids[index]]);
  }
  markVaultChanged();
}

export async function updateFolder(id: number, name: string, icon: string): Promise<void> {
  await getDb().execute('UPDATE folders SET name = ?, icon = ? WHERE id = ?', [name, icon, id]);
  markVaultChanged();
}

export async function deleteFolder(id: number): Promise<void> {
  await getDb().execute('DELETE FROM folders WHERE id = ?', [id]);
  markVaultChanged();
}

// === Tags ===
export async function getTags(): Promise<Tag[]> {
  return getDb().select('SELECT * FROM tags ORDER BY sort_order, created_at, id');
}

export async function createTag(name: string, color: string = '#7DD3C0', spaceId = 1): Promise<number> {
  const result = await getDb().execute(
    'INSERT INTO tags (name, color, space_id, sort_order) SELECT ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1 FROM tags WHERE space_id = ?',
    [name, color, spaceId, spaceId]
  );
  markVaultChanged();
  return Number(result.lastInsertId);
}

export async function reorderTags(ids: number[]): Promise<void> {
  for (let index = 0; index < ids.length; index++) {
    await getDb().execute('UPDATE tags SET sort_order = ? WHERE id = ?', [index, ids[index]]);
  }
  markVaultChanged();
}

export async function updateTag(id: number, name: string, color: string): Promise<void> {
  await getDb().execute('UPDATE tags SET name = ?, color = ? WHERE id = ?', [name, color, id]);
  markVaultChanged();
}

export async function deleteTag(id: number): Promise<void> {
  await getDb().execute('DELETE FROM tags WHERE id = ?', [id]);
  markVaultChanged();
}

// === 加解密辅助 ===
// 解密 entry 的全部敏感字段；失败字段随记录返回，供提示和保存保护使用。
// 单条解密失败不拖垮整组：该字段置空并记录错误（可能是旧密钥加密的残留）
async function decryptRows(rows: any[]): Promise<any[]> {
  const key = getMasterKey();
  const out: any[] = [];
  for (const r of rows) {
    const row: any = { ...r, password: '', username: '', notes: '', totp_secret: '', customFields: [] };
    const failedFields: string[] = [];
    for (const field of ENCRYPTED_ENTRY_FIELDS.filter((field) => field !== 'custom_fields')) {
      try {
        row[field] = await decryptField(key as any, r[field]);
      } catch (e: any) {
        failedFields.push(field);
        row[field] = '';
      }
    }
    // 自定义字段：加密 JSON
    try {
      const raw = r.custom_fields ? await decryptField(key as any, r.custom_fields) : '';
      row.customFields = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(row.customFields)) throw new Error('Invalid custom fields');
    } catch {
      row.customFields = [];
      failedFields.push('custom_fields');
    }
    row.decryptErrors = failedFields;
    out.push(row);
  }
  return out;
}

// ================ Entries ================
export async function getEntries(folderId?: number, tagId?: number, search?: string, spaceId?: number): Promise<Entry[]> {
  let sql = `
    SELECT e.*, GROUP_CONCAT(t.name) as tag_names, GROUP_CONCAT(t.color) as tag_colors,
           (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) as attach_count,
           f.name as folder_name, s.name as space_name
    FROM entries e
    JOIN spaces s ON s.id = e.space_id
    LEFT JOIN entry_tags et ON e.id = et.entry_id
    LEFT JOIN tags t ON et.tag_id = t.id
    LEFT JOIN folders f ON e.folder_id = f.id
  `;
  const params: any[] = [];
  const conditions: string[] = ['e.deleted_at IS NULL'];

  const searching = !!(search && search.trim());
  if (folderId !== undefined && !searching) {
    conditions.push(`e.folder_id IN (
      WITH RECURSIVE subtree(id) AS (
        SELECT id FROM folders WHERE id = ?
        UNION SELECT f.id FROM folders f JOIN subtree p ON f.parent_id = p.id
      ) SELECT id FROM subtree
    )`);
    params.push(folderId);
  }
  if (tagId !== undefined && !searching) {
    conditions.push('e.id IN (SELECT entry_id FROM entry_tags WHERE tag_id = ?)');
    params.push(tagId);
  }
  if (spaceId !== undefined) {
    conditions.push('e.space_id = ?');
    params.push(spaceId);
  }

  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }

  sql += ' GROUP BY e.id ORDER BY e.sort_order, e.id';

  const rows: any[] = await getDb().select(sql, params);
  const decrypted = await decryptRows(rows);
  if (searching) {
    return filterEntriesByQuery(decrypted, search!.trim());
  }
  return decrypted;
}

// 全字段、多关键词(AND)内存匹配：标题/网站/用户名/备注/标签/自定义字段/TOTP/文件夹
export function filterEntriesByQuery(entries: Entry[], rawQuery: string): Entry[] {
  const terms = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries.filter((e) => {
    const haystacks: string[] = [
      e.title || '',
      e.website || '',
      e.browser_sites || '',
      e.username || '',
      e.notes || '',
      e.totp_secret || '',
      e.space_name || '',
      e.folder_name || '',
      e.tag_names || '',
    ];
    if (e.customFields) {
      for (const cf of e.customFields) {
        haystacks.push(cf.key || '', cf.value || '');
      }
    }
    const hay = haystacks.join('  ').toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export async function getFavorites(): Promise<Entry[]> {
  const rows: any[] = await getDb().select(`    SELECT e.*, GROUP_CONCAT(t.name) as tag_names, GROUP_CONCAT(t.color) as tag_colors,
           (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) as attach_count,
           f.name as folder_name, s.name as space_name
    FROM entries e
    JOIN spaces s ON s.id = e.space_id
    LEFT JOIN entry_tags et ON e.id = et.entry_id
    LEFT JOIN tags t ON et.tag_id = t.id
    LEFT JOIN folders f ON e.folder_id = f.id
    WHERE e.is_favorite = 1 AND e.deleted_at IS NULL
    GROUP BY e.id ORDER BY e.sort_order, e.id
  `);
  return decryptRows(rows);
}

export async function getEntryById(id: number): Promise<Entry | null> {
  const rows: any[] = await getDb().select('SELECT * FROM entries WHERE id = ?', [id]);
  if (!rows[0]) return null;
  const decrypted = await decryptRows(rows);
  return (decrypted[0] as Entry) || null;}

export async function getEntryTags(entryId: number): Promise<number[]> {
  const rows: any[] = await getDb().select('SELECT tag_id FROM entry_tags WHERE entry_id = ?', [entryId]);
  return rows.map((r) => Number(r.tag_id));
}

export async function createEntry(
  entry: Partial<Entry>,
  tagIds: number[] = [],
  sortPosition: 'start' | 'end' = 'start',
  iconData?: string,
  iconCandidates?: readonly string[],
): Promise<number> {
  const prepared = await prepareIconForSave(entry.icon, iconData, iconCandidates, { file: entry.icon_file });
  let committed = false;
  try {
    const key = getMasterKey();
    const cfJson = entry.customFields && entry.customFields.length
      ? await encryptField(key as any, JSON.stringify(entry.customFields))
      : '';
    const sortOrderExpression = sortPosition === 'start'
      ? '(SELECT COALESCE(MIN(sort_order), 0) - 1 FROM entries)'
      : '(SELECT COALESCE(MAX(sort_order), -1) + 1 FROM entries)';
    const result = await getDb().execute(
      `INSERT INTO entries (title, username, password, totp_secret, website, domain, notes, icon, icon_file, folder_id, is_favorite, custom_fields, browser_sites, space_id, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${sortOrderExpression})`,
      [
        entry.title || '',
        entry.username ? await encryptField(key as any, entry.username) : '',
        entry.password ? await encryptField(key as any, entry.password) : '',
        entry.totp_secret ? await encryptField(key as any, entry.totp_secret) : '',
        entry.website || '',
        getWebsiteDomain(entry.website || ''),
        entry.notes ? await encryptField(key as any, entry.notes) : '',
        prepared.icon,
        prepared.icon_file,
        entry.folder_id || null,
        entry.is_favorite ? 1 : 0,
        cfJson,
        entry.browser_sites ?? '[]',
        entry.space_id ?? 1,
      ]
    );
    const entryId = Number(result.lastInsertId);
    committed = true;

    for (const tagId of tagIds) {
      await getDb().execute('INSERT INTO entry_tags (entry_id, tag_id) VALUES (?, ?)', [entryId, tagId]);
    }

    markVaultChanged();
    return entryId;
  } finally {
    await finishIconSave(prepared, committed);
  }
}

export async function reorderEntries(visibleIds: number[]): Promise<void> {
  const allRows: { id: number }[] = await getDb().select('SELECT id FROM entries ORDER BY sort_order, id');
  const existingIds = new Set(allRows.map((row) => Number(row.id)));
  const reorderedVisibleIds = visibleIds.map(Number).filter((id) => existingIds.has(id));
  const visibleIdSet = new Set(reorderedVisibleIds);
  if (reorderedVisibleIds.length < 2) return;

  let nextVisibleIndex = 0;
  const orderedIds = allRows.map((row) => {
    if (!visibleIdSet.has(Number(row.id))) return Number(row.id);
    return reorderedVisibleIds[nextVisibleIndex++];
  });
  for (let index = 0; index < orderedIds.length; index++) {
    await getDb().execute('UPDATE entries SET sort_order = ? WHERE id = ?', [index, orderedIds[index]]);
  }
  markVaultChanged();
}

export async function updateEntry(id: number, entry: Partial<Entry>, tagIds?: number[], iconData?: string, iconCandidates?: readonly string[], previousSites?: string): Promise<void> {
  const key = getMasterKey();
  const current = await getEntryById(id);
  if (previousSites !== undefined && previousSites !== current?.browser_sites) {
    throw new Error('关联网址已变更，请重新打开账号后编辑');
  }
  if (current?.decryptErrors?.length) {
    throw new Error(`账号存在无法解密的字段（${current.decryptErrors.map((field) => encryptedFieldLabel(field)).join('、')}），已阻止保存以保留原始数据。`);
  }

  const prepared = await prepareIconForSave(entry.icon, iconData, iconCandidates, { file: entry.icon_file });
  let committed = false;
  try {
    // Save password history if password changed
    if (entry.password) {
      const old = current;
      if (old && old.password !== entry.password) {
        await getDb().execute(
          'INSERT INTO password_history (entry_id, old_password) VALUES (?, ?)',
          [id, await encryptField(key as any, old.password)]
        );
      }
    }

    // 自定义字段：加密 JSON（若提供了则更新，未提供保持原值）
    let cfJson: string | undefined;
    if (entry.customFields !== undefined) {
      cfJson = entry.customFields.length
        ? await encryptField(key as any, JSON.stringify(entry.customFields))
        : '';
    }

    const updateCols = [
      'title = ?', 'username = ?', 'password = ?', 'totp_secret = ?', 'website = ?', 'domain = ?', 'notes = ?',
      'icon = ?', 'icon_file = ?', 'folder_id = ?', 'space_id = ?', 'is_favorite = ?', 'updated_at = datetime(\'now\', \'localtime\')',
    ];
    const updateParams: any[] = [
      entry.title,
      entry.username ? await encryptField(key as any, entry.username) : '',
      entry.password ? await encryptField(key as any, entry.password) : '',
      entry.totp_secret ? await encryptField(key as any, entry.totp_secret) : '',
      entry.website,
      getWebsiteDomain(entry.website || ''),
      entry.notes ? await encryptField(key as any, entry.notes) : '',
      prepared.icon,
      prepared.icon_file,
      entry.folder_id,
      entry.space_id ?? current?.space_id ?? 1,
      entry.is_favorite ? 1 : 0,
    ];
    if (cfJson !== undefined) {
      updateCols.push('custom_fields = ?');
      updateParams.push(cfJson);
    }
    const sitesChanged = entry.browser_sites !== undefined && entry.browser_sites !== current?.browser_sites;
    if (sitesChanged) {
      updateCols.push('browser_sites = ?');
      updateParams.push(entry.browser_sites);
    }
    updateParams.push(id);
    if (sitesChanged) updateParams.push(current?.browser_sites ?? '[]');
    const result = await getDb().execute(
      `UPDATE entries SET ${updateCols.join(', ')} WHERE id = ?${sitesChanged ? ' AND browser_sites = ?' : ''}`,
      updateParams
    );
    if (result.rowsAffected === 0) throw new Error('账号已变更，请重新打开后编辑');
    committed = true;

    if (tagIds !== undefined) {
      await getDb().execute('DELETE FROM entry_tags WHERE entry_id = ?', [id]);
      for (const tagId of tagIds) {
        await getDb().execute('INSERT INTO entry_tags (entry_id, tag_id) VALUES (?, ?)', [id, tagId]);
      }
    }
    markVaultChanged();
  } finally {
    await finishIconSave(prepared, committed);
  }
}

export async function getTrashedEntries(): Promise<Entry[]> {
  const expiredRows: { id: number }[] = await getDb().select(
    `SELECT id FROM entries WHERE deleted_at IS NOT NULL AND deleted_at <= datetime('now', 'localtime', '-30 days')
     AND NOT EXISTS (SELECT 1 FROM app_metadata WHERE key = 'trash_restore_grace_until' AND datetime(value) > datetime('now'))`
  );
  for (const row of expiredRows) {
    await permanentlyDeleteEntry(Number(row.id));
  }

  const rows: any[] = await getDb().select(`
    SELECT e.*, GROUP_CONCAT(t.name) as tag_names, GROUP_CONCAT(t.color) as tag_colors,
           (SELECT COUNT(*) FROM attachments a WHERE a.entry_id = e.id) as attach_count,
           f.name as folder_name, s.name as space_name
    FROM entries e
    JOIN spaces s ON s.id = e.space_id
    LEFT JOIN entry_tags et ON e.id = et.entry_id
    LEFT JOIN tags t ON et.tag_id = t.id
    LEFT JOIN folders f ON e.folder_id = f.id
    WHERE e.deleted_at IS NOT NULL
    GROUP BY e.id ORDER BY e.deleted_at DESC
  `);
  return decryptRows(rows);
}

export async function moveEntryToTrash(id: number): Promise<void> {
  await getDb().execute(
    "UPDATE entries SET deleted_at = datetime('now', 'localtime') WHERE id = ? AND deleted_at IS NULL",
    [id]
  );
  markVaultChanged();
}

export async function restoreEntry(id: number): Promise<void> {
  await getDb().execute(
    "UPDATE entries SET deleted_at = NULL, updated_at = datetime('now', 'localtime') WHERE id = ? AND deleted_at IS NOT NULL",
    [id]
  );
  markVaultChanged();
}

export async function permanentlyDeleteEntry(id: number): Promise<void> {
  const entry = await getEntryById(id);
  if (!entry?.deleted_at) return;
  await getDb().execute('DELETE FROM entries WHERE id = ? AND deleted_at IS NOT NULL', [id]);
  await getDb().execute('DELETE FROM app_metadata WHERE key = ?', [`icon_recovery:${id}`]);
  markVaultChanged();
  await collectUnusedIcons().catch((error) => console.warn('Icon collection deferred:', error));
}

export async function emptyTrash(): Promise<void> {
  const rows: { id: number }[] = await getDb().select(
    'SELECT id FROM entries WHERE deleted_at IS NOT NULL'
  );
  for (const row of rows) {
    await permanentlyDeleteEntry(Number(row.id));
  }
}

export async function toggleFavorite(id: number): Promise<void> {
  await getDb().execute('UPDATE entries SET is_favorite = NOT is_favorite WHERE id = ? AND deleted_at IS NULL', [id]);
  markVaultChanged();
}

// === Password History ===
export async function getPasswordHistory(entryId: number): Promise<PasswordHistory[]> {
  return getDb().select(
    'SELECT * FROM password_history WHERE entry_id = ? ORDER BY changed_at DESC',
    [entryId]
  );
}

// === Attachments ===
export async function getAttachments(entryId: number): Promise<Attachment[]> {
  return getDb().select('SELECT * FROM attachments WHERE entry_id = ?', [entryId]);
}

export async function addAttachment(entryId: number, fileName: string, filePath: string, fileSize: number): Promise<number> {
  const result = await getDb().execute(
    'INSERT INTO attachments (entry_id, file_name, file_path, file_size) VALUES (?, ?, ?, ?)',
    [entryId, fileName, filePath, fileSize]
  );
  markVaultChanged();
  return Number(result.lastInsertId);
}

export async function deleteAttachment(id: number): Promise<void> {
  await getDb().execute('DELETE FROM attachments WHERE id = ?', [id]);
  markVaultChanged();
}
