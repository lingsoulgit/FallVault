import { invoke } from '@tauri-apps/api/core';
import { getMasterKey, encryptField, decryptField, decryptAttachment, encryptAttachment, isEncryptedField } from './crypto';
import { getDbPath } from './dbPath';
import { useAppStore } from '@/stores/appStore';
import { getDataDir, getBackupDir } from './backupManager';
import { readFileBytes, writeFileBytes, readTextFile, writeTextFile, mkdirAll, removePath } from './rustFs';
import { storeFile, readStoredFile, sealSnapshot, openSnapshot, type FileRef, type ObjectRef } from './backupObjects';
import { markVaultChanged } from './vaultChange';
import type { AppSettings } from '@/types';
import { getWebsiteDomain, isManagedIcon } from './entryIcon';
import { getIconsDir } from './mediaPaths';
import { prepareIconBytes, collectUnusedIcons, initializeIconStore, type PreparedIcon } from './iconStore';

type Row = Record<string, any>;
export type Tables = Record<string, Row[]>;
interface Snapshot {
  app: 'FallVault';
  version: string;
  exportedAt: string;
  objects: string[];
  spaces?: Row[];
  folders: Row[];
  tags: Row[];
  entries: Row[];
  tables: Tables;
  files: { source: string; kind: 'attachment' | 'media'; content: FileRef }[];
  settings: Partial<AppSettings>;
}

// Only formats that predate spaces may infer membership. A damaged modern
// snapshot must never be flattened into the default space.
export function prepareBackupTables(tables: Tables, legacy: boolean): void {
  for (const table of ['folders', 'tags', 'entries', 'entry_tags', 'attachments', 'password_history', 'app_metadata', 'fly_meta']) {
    if (!Array.isArray(tables[table])) throw new Error(`备份缺少 ${table}`);
  }
  if (legacy && tables.spaces === undefined) {
    tables.spaces = [{ id: 1, name: '默认空间', icon: 'Layers', color: '#7DD3C0', sort_order: 0 }];
    for (const table of ['folders', 'tags', 'entries']) for (const row of tables[table]) {
      if (row.space_id === undefined) row.space_id = 1;
    }
  }
  const index = (table: string) => {
    const rows = new Map<number, Row>();
    if (!Array.isArray(tables[table])) throw new Error(`备份缺少 ${table}`);
    for (const row of tables[table]) {
      if (!Number.isSafeInteger(row?.id) || row.id < 1 || rows.has(row.id)) throw new Error(`备份 ${table} 的 ID 无效或重复`);
      rows.set(row.id, row);
    }
    return rows;
  };
  const spaces = index('spaces');
  if (!spaces.has(1)) throw new Error('备份缺少默认空间');
  const names = new Set<string>();
  for (const space of spaces.values()) {
    if (typeof space.name !== 'string' || !space.name.trim() || names.has(space.name) ||
        typeof space.icon !== 'string' || typeof space.color !== 'string' || !Number.isSafeInteger(space.sort_order)) {
      throw new Error('备份空间信息无效或名称重复');
    }
    names.add(space.name);
  }
  const folders = index('folders'), tags = index('tags'), entries = index('entries');
  for (const rows of [folders, tags, entries]) for (const row of rows.values()) {
    if (!spaces.has(row.space_id)) throw new Error('备份引用的空间不存在');
  }
  const depths = new Map<number, number>();
  for (const folder of folders.values()) {
    const path = new Set([folder.id]);
    let parent = folder.parent_id;
    while (parent !== null) {
      const row = folders.get(parent);
      if (!row || row.space_id !== folder.space_id) throw new Error('上级文件夹不存在或跨空间');
      if (path.has(parent)) throw new Error('文件夹存在循环');
      path.add(parent);
      if (!legacy && path.size > 3) throw new Error('文件夹超过三级');
      parent = row.parent_id;
    }
    // Match the database migration for old imports with deeper paths.
    if (path.size > 3) folder.parent_id = [...path][path.size - 2];
    depths.set(folder.id, Math.min(path.size, 3));
  }
  tables.folders.sort((a, b) => depths.get(a.id)! - depths.get(b.id)!);
  const tagNames = new Set<string>();
  for (const tag of tags.values()) {
    const key = JSON.stringify([tag.space_id, tag.name]);
    if (tagNames.has(key)) throw new Error('空间内标签名称重复');
    tagNames.add(key);
  }
  for (const entry of entries.values()) {
    if (entry.folder_id !== null && folders.get(entry.folder_id)?.space_id !== entry.space_id) {
      throw new Error('账号分类不存在或跨空间');
    }
  }
  const links = new Set<string>();
  for (const link of tables.entry_tags) {
    const entry = entries.get(link.entry_id);
    const key = `${link.entry_id}:${link.tag_id}`;
    if (!entry || tags.get(link.tag_id)?.space_id !== entry.space_id || links.has(key)) throw new Error('账号标签关联无效、跨空间或重复');
    links.add(key);
  }
  for (const table of ['attachments', 'password_history']) for (const row of index(table).values()) {
    if (!entries.has(row.entry_id)) throw new Error(`备份 ${table} 引用的账号不存在`);
  }
}

export function backupRoot(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i < 0 ? '.' : path.slice(0, i);
}
const localPath = (s: unknown): s is string => typeof s === 'string' && /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(s);
const sensitiveFields = ['username', 'password', 'notes', 'totp_secret', 'custom_fields'];
async function verifyIconBytes(source: string, bytes: Uint8Array): Promise<void> {
  if (!isManagedIcon(source)) return;
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(bytes).buffer))].map(v=>v.toString(16).padStart(2,'0')).join('');
  if (source !== `icon_${digest}.${source.split('.').pop()}`) throw new Error(`图标内容校验失败：${source}`);
}
let building: Promise<unknown> = Promise.resolve();

// Serialize snapshots so a background timer and manual backup cannot race the
// dedup index. Every snapshot remains independently password decryptable.
export function buildSnapshot(password: string, root: string, includeAttachments = true) {
  const task = building.catch(() => {}).then(() => build(password, root, includeAttachments));
  building = task;
  return task;
}

async function build(password: string, root: string, includeAttachments: boolean) {
  if (!includeAttachments) throw new Error('完整快照必须包含附件');
  const key = getMasterKey();
  if (!key) throw new Error('保险库未解锁');
  await mkdirAll(root);
  const db = await getDbPath();
  const raw = await invoke<Tables>('read_backup_snapshot', { db });
  const tables: Tables = JSON.parse(JSON.stringify(raw));
  prepareBackupTables(tables, false);
  // Transactional settings handoff markers are local crash-recovery state.
  tables.app_metadata = tables.app_metadata.filter(row => row.key !== 'restore_settings_pending' && !row.key.startsWith('icon_recovery:'));
  const settings: Partial<AppSettings> = JSON.parse(JSON.stringify(useAppStore.getState().settings));
  // Device-specific paths and Windows credential references never travel.
  delete settings.dataDir;
  if (settings.githubAutoBackup) settings.githubAutoBackup = {
    ...settings.githubAutoBackup, enabled: false, repo: '', tokenLabel: '',
  };
  let cache: Record<string, ObjectRef> = {};
  try { cache = JSON.parse(await decryptField(key, await readTextFile(`${root}/.object-index`))); } catch { /* new store / changed master key */ }
  const files: Snapshot['files'] = [];
  const seen = new Set<string>();
  const addFile = async (source: string, kind: 'attachment' | 'media', path = source) => {
    if (seen.has(source)) return;
    try {
      let bytes = await readFileBytes(path);
      if (kind === 'attachment') bytes = await decryptAttachment(bytes);
      else await verifyIconBytes(source,bytes);
      files.push({ source, kind, content: await storeFile(root, bytes, cache) });
      seen.add(source);
    } catch (error) {
      throw new Error(`无法完整备份${kind === 'attachment' ? '附件' : '媒体'} ${source}：${String(error)}。备份已停止，未跳过该文件。`);
    }
  };
  for (const row of tables.attachments) await addFile(row.file_path, 'attachment');
  for (const row of tables.entries) {
    for (const field of sensitiveFields) {
      const value = row[field] || '';
      row[field] = value && isEncryptedField(value) ? await decryptField(key, value) : value;
    }
    row.custom_fields = row.custom_fields ? JSON.parse(row.custom_fields) : [];
    if (!Array.isArray(row.custom_fields)) throw new Error(`账号 ${row.id} 自定义字段损坏`);
    if (isManagedIcon(row.icon_file)) await addFile(row.icon_file, 'media', `${await getIconsDir()}/${row.icon_file}`);
    else if (localPath(row.icon_file)) await addFile(row.icon_file, 'media');
  }
  for (const row of tables.password_history) {
    if (isEncryptedField(row.old_password)) row.old_password = await decryptField(key, row.old_password);
  }
  const media = [settings.background, ...(settings.customBackgrounds || [])];
  for (const item of media) if (localPath(item?.source)) await addFile(item.source, 'media');
  // No source writes are allowed between the consistent database read and the
  // end of file collection (deleted/replaced attachments must abort the backup).
  const after = await invoke<Tables>('read_backup_snapshot', { db });
  if (getMasterKey() !== key || JSON.stringify(raw) !== JSON.stringify(after)) throw new Error('备份期间保险库发生变化或已锁定，请重试');
  tables.fly_meta = tables.fly_meta.filter(row => ['ios_bank_cards', 'ios_extras'].includes(row.key));
  const objects = [...new Set(files.flatMap(file => file.content.chunks.map(c => c.id)))].sort();
  const data: Snapshot = {
    app: 'FallVault', version: '4', exportedAt: new Date().toISOString(), objects,
    spaces: tables.spaces, folders: tables.folders, tags: tables.tags,
    // Keep the account preview used by the recovery/inspection tools compatible.
    entries: tables.entries.map(e => ({ ...e, tag_ids: tables.entry_tags.filter(t => t.entry_id === e.id).map(t => t.tag_id) })),
    tables, files, settings,
  };
  const bankCards = tables.fly_meta.find(row => row.key === 'ios_bank_cards');
  if (bankCards) (data as any).bankCards = JSON.parse(bankCards.value);
  const content = await sealSnapshot(data, password, objects);
  await writeTextFile(`${root}/.object-index`, await encryptField(key, JSON.stringify(cache)));
  return { content, entryCount: tables.entries.length, attachmentCount: tables.attachments.length };
}

export async function restoreSnapshot(password: string, text: string, root: string) {
  const key = getMasterKey();
  if (!key) throw new Error('保险库未解锁');
  const data = await openSnapshot<Snapshot>(text, password);
  if (data.app !== 'FallVault' || !['2','3','4'].includes(data.version) || !data.tables || !Array.isArray(data.files)) throw new Error('完整快照格式无效');
  const db = await getDbPath();
  const before = await invoke<Tables>('read_backup_snapshot', { db });
  const tables = data.tables;
  prepareBackupTables(tables, data.version !== '4' && data.spaces === undefined);
  // Upgrade older snapshots before staging, keeping remote sources intact.
  for (const entry of tables.entries) {
    entry.browser_sites ??= '[]';
    if (data.version !== '2' && (typeof entry.domain !== 'string' || typeof entry.icon_file !== 'string')) throw new Error('快照缺少图标来源或文件字段');
    entry.domain = getWebsiteDomain(entry.website || '');
    if (entry.icon_file === undefined) {
      entry.icon_file = localPath(entry.icon) || isManagedIcon(entry.icon) ? entry.icon : '';
      if (entry.icon_file) entry.icon = '';
    }
  }
  const required = new Set<string>(tables.attachments.map(a => a.file_path));
  for (const e of tables.entries) if (localPath(e.icon_file) || isManagedIcon(e.icon_file)) required.add(e.icon_file);
  for (const media of [data.settings.background, ...(data.settings.customBackgrounds || [])]) {
    if (localPath(media?.source)) required.add(media.source);
  }
  const actualObjects = [...new Set(data.files.flatMap(f => f.content.chunks.map(c => c.id)))].sort();
  if (JSON.stringify(actualObjects) !== JSON.stringify([...data.objects].sort())) throw new Error('附件清单与账号快照不一致');
  const declared = new Set(data.files.map(f => f.source));
  if ([...required].some(p => !declared.has(p))) throw new Error('快照缺少附件或媒体引用');
  const destination = await getDataDir();
  // Unique staging names are also the final names: database commit only switches
  // references, never overwrites the previous vault's files.
  const run = crypto.randomUUID();
  const staged: string[] = [];
  const mapped = new Map<string, string>();
  let committed = false;
  const iconSources = new Set(tables.entries.map(e => e.icon_file).filter((icon) => localPath(icon) || isManagedIcon(icon)));
  const otherMedia = new Set([data.settings.background, ...(data.settings.customBackgrounds || [])].map(item => item?.source));
  const icons = new Map<string, string>();
  const iconLeases: PreparedIcon[] = [];
  try {
    for (const file of data.files) {
      const bytes = await readStoredFile(root, file.content);
      if (file.kind === 'media' && iconSources.has(file.source)) {
        await verifyIconBytes(file.source,bytes);
        const prepared = await prepareIconBytes(bytes);
        iconLeases.push(prepared);
        icons.set(file.source, prepared.icon_file);
        if (!otherMedia.has(file.source)) continue;
      }
      const ext = file.source.match(/\.[a-z0-9]{1,12}$/i)?.[0] || '.bin';
      const folder = file.kind === 'attachment' ? 'attachments' : 'media/restored';
      await mkdirAll(`${destination}/${folder}`);
      const path = `${destination}/${folder}/${run}_${mapped.size}${file.kind === 'attachment' ? '.fa' : ext}`;
      const output = file.kind === 'attachment' ? (await encryptAttachment(bytes)).encrypted : bytes;
      staged.push(path);
      await writeFileBytes(path, output);
      mapped.set(file.source, path);
    }
    for (const e of tables.entries) {
      for (const field of sensitiveFields) {
        const value = field === 'custom_fields' ? JSON.stringify(e[field] || []) : (e[field] || '');
        e[field] = value ? await encryptField(key, value) : '';
      }
      if (icons.has(e.icon_file)) e.icon_file = icons.get(e.icon_file);
      else if (mapped.has(e.icon_file)) e.icon_file = mapped.get(e.icon_file);
    }
    for (const h of tables.password_history) h.old_password = h.old_password ? await encryptField(key, h.old_password) : '';
    for (const a of tables.attachments) {
      const file = data.files.find(f => f.source === a.file_path && f.kind === 'attachment');
      if (!file || a.file_size !== file.content.size) throw new Error(`附件大小或类型不一致：${a.file_name}`);
      a.file_path = mapped.get(a.file_path);
    }
    const settings = data.settings;
    if (settings.background && mapped.has(settings.background.source)) settings.background.source = mapped.get(settings.background.source)!;
    for (const bg of settings.customBackgrounds || []) if (mapped.has(bg.source)) bg.source = mapped.get(bg.source)!;
    const localSettings = useAppStore.getState().settings;
    // Preserve the current machine's data directory and saved GitHub connection.
    settings.dataDir = localSettings.dataDir;
    if (settings.githubAutoBackup) settings.githubAutoBackup = {
      ...settings.githubAutoBackup, enabled: false,
      repo: localSettings.githubAutoBackup.repo, tokenLabel: localSettings.githubAutoBackup.tokenLabel,
    };
    // Commit settings handoff with the database. If the process exits before
    // localStorage is updated, startup finishes the handoff from this marker.
    const nextSettings = { ...localSettings, ...settings };
    const encoded = JSON.stringify(nextSettings);
    localStorage.setItem('fallvault-restore-probe', encoded);
    localStorage.removeItem('fallvault-restore-probe');
    tables.app_metadata = tables.app_metadata.filter(row => row.key !== 'restore_settings_pending' && !row.key.startsWith('icon_recovery:'));
    tables.app_metadata.push({ key: 'restore_settings_pending', value: encoded });
    if (!tables.app_metadata.some(row => row.key === 'default_tags_seeded')) tables.app_metadata.push({ key: 'default_tags_seeded', value: '1' });
    // An old snapshot must not immediately trigger the existing 30-day trash
    // purge on first refresh. Keep original deletion dates and grant 30 days
    // from restore for reviewing recovered trash.
    tables.app_metadata = tables.app_metadata.filter(row => row.key !== 'trash_restore_grace_until');
    tables.app_metadata.push({ key: 'trash_restore_grace_until', value: new Date(Date.now() + 30 * 86400000).toISOString() });
    if (getMasterKey() !== key) throw new Error('保险库已锁定或主密码发生变化，未恢复任何账号');
    await invoke('commit_backup_restore', { db, before, data: tables, merge: false });
    committed = true;
    // IDs from the previous vault may be absent or refer to unrelated rows.
    useAppStore.getState().setSelectedSpaceId(null);
    localStorage.setItem('fallvault-settings', encoded);
    useAppStore.getState().updateSettings(nextSettings);
    await finishRestoredSettings();
    await initializeIconStore().catch((error) => console.warn('Restored icon initialization deferred:', error));
    // Make restored objects reusable for subsequent snapshots on this computer.
    try {
      const backupDir = await getBackupDir();
      const cache: Record<string, ObjectRef> = {};
      const { copyFile } = await import('./rustFs');
      const { objectPath } = await import('./backupObjects');
      for (const f of data.files) for (const ref of f.content.chunks) {
        cache[ref.hash] = ref;
        if (backupDir.replace(/\\/g, '/') !== root.replace(/\\/g, '/')) {
          await mkdirAll(`${backupDir}/objects/${ref.id.slice(0, 2)}`);
          await copyFile(objectPath(root, ref.id), objectPath(backupDir, ref.id));
        }
      }
      await writeTextFile(`${backupDir}/.object-index`, await encryptField(key, JSON.stringify(cache)));
    } catch { /* Cache is an optimization, not part of restore success. */ }
    markVaultChanged();
    return { entries: tables.entries.length, folders: tables.folders.length, tags: tables.tags.length,
      newEntries: tables.entries.length, skippedEntries: 0, fullSnapshot: true };
  } catch (error) {
    if (!committed) {
      for (const path of staged) await removePath(path).catch(() => {});
    }
    throw error;
  } finally {
    for (const prepared of iconLeases) if (prepared.lease !== undefined) await invoke('release_icon_lease', { lease: prepared.lease });
    await collectUnusedIcons().catch((error) => console.warn('Restored icon collection deferred:', error));
  }
}

export async function finishRestoredSettings() {
  const { default: Database } = await import('@tauri-apps/plugin-sql');
  const db = await Database.load(await getDbPath());
  const pending = await db.select<{ value: string }[]>("SELECT value FROM app_metadata WHERE key = 'restore_settings_pending'");
  if (!pending.length) return;
  const settings = JSON.parse(pending[0].value);
  localStorage.setItem('fallvault-settings', pending[0].value);
  useAppStore.getState().updateSettings(settings);
  await db.execute("DELETE FROM app_metadata WHERE key = 'restore_settings_pending'");
}
