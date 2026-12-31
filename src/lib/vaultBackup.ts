import { getWebsiteDomain, isManagedIcon } from './entryIcon';
import { initializeIconStore } from './iconStore';
// .fvault 加密备份：导出（含附件）与恢复
// v2：加密完整快照 + 同级 objects/ 独立加密附件；仍支持读取旧版内嵌备份。
// 备份密码通过 PBKDF2(15万次) 派生密钥 → 随机 data key 加密数据 → data key 抛加密存文件头
import Database from '@tauri-apps/plugin-sql';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { getMasterKey, encryptField, decryptField, isEncryptedField, decryptAttachment, encryptAttachment } from './crypto';
import { buildSnapshot, restoreSnapshot, backupRoot, prepareBackupTables, type Tables } from './snapshotBackup';
import { mkdirAll, readFileBytes, removePath, writeFileBytes, writeTextFile } from './rustFs';
import { getDbPath } from './dbPath';
import { markVaultChanged } from './vaultChange';

const PBKDF2_ITERATIONS = 150_000;

const unb64 = (s: string) => {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}


async function aesDecrypt(key: CryptoKey, iv: string, ct: string): Promise<Uint8Array> {
  const dec = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(iv) as unknown as BufferSource },
    key,
    unb64(ct) as unknown as BufferSource
  );
  return new Uint8Array(dec);
}

interface BackupData {
  app: string;
  version: string;
  exportedAt: string;
  folders: { id: number; name: string; icon: string; parent_id: number | null }[];
  tags: { id: number; name: string; color: string }[];
  entries: {
    id: number;
    space_id?: number;
    title: string;
    username: string;
    password: string;
    website: string;
    notes: string;
    totp_secret: string;
    custom_fields?: { key: string; value: string; hidden?: boolean }[];
    icon: string;
    folder_id: number | null;
    is_favorite: boolean;
    created_at: string;
    updated_at: string;
    tag_ids: number[];
    attachments?: { name: string; data_b64: string; size: number }[];
  }[];
  // iOS 端专属数据（银行卡等）：桌面版没有对应界面，但必须原样保留并回传，
  // 否则「iOS → PC 恢复 → PC 再备份 → iOS 恢复」这一圈会把卡片全丢掉。
  bankCards?: unknown[];
  iosExtras?: Record<string, unknown>;
}

export interface BackupResult {
  exported: number;
  attachments: number;
}

// 读取当前时间，用于生成默认文件名
export function backupStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}

// 导出：返回加密后的文件内容字符串 + 计数（不写盘，由调用方决定如何落盘）
export async function buildBackupContent(
  password: string,
  includeAttachments: boolean = true,
  root?: string,
): Promise<{ content: string; entryCount: number; attachmentCount: number }> {
  const dir = root ?? await (await import('./backupManager')).getBackupDir();
  return buildSnapshot(password, dir, includeAttachments);
}


export async function exportVault(
  password: string,
  savePath: string,
  includeAttachments: boolean = true,
): Promise<BackupResult> {
  const { content, entryCount, attachmentCount } = await buildBackupContent(password, includeAttachments, backupRoot(savePath));
  await writeTextFile(savePath, content);
  return { exported: entryCount, attachments: attachmentCount };
}

// ============ 恢复 ============
export interface RestoreResult {
  entries: number;
  folders: number;
  tags: number;
  newEntries: number;
  skippedEntries: number;
  fullSnapshot?: boolean;
}

export async function restoreVault(password: string, filePath: string): Promise<RestoreResult> {
  const { readTextFile } = await import('./rustFs');
  const text = await readTextFile(filePath);
  if (JSON.parse(text).fvault === 2) return restoreSnapshot(password, text, backupRoot(filePath));
  return applyBackupContent(password, text);
}

// 与 restoreVault 相同，但接收已读取的文件内容字符串（用于走 Rust 读取的自动备份恢复）
export async function restoreVaultFromContent(password: string, text: string, root?: string): Promise<RestoreResult> {
  if (JSON.parse(text).fvault === 2) {
    if (!root) throw new Error('恢复完整快照需要备份所在目录及 objects 文件夹');
    return restoreSnapshot(password, text, root);
  }
  return applyBackupContent(password, text);
}

async function decryptBackupContent(password: string, text: string): Promise<BackupData> {
  let header: any;
  try {
    header = JSON.parse(text);
  } catch {
    throw new Error('不是有效的 FallVault 备份文件');
  }
  if (![1, 2].includes(header.fvault) || !header.salt || !header.wrapped_iv || !header.wrapped_ct || !header.body_iv || !header.body_ct) {
    throw new Error('备份文件格式不正确');
  }

  // 1. 用备份密码解出 data key
  const receiverKey = await deriveKey(password, unb64(header.salt));
  let dataKeyRaw: Uint8Array;
  try {
    dataKeyRaw = await aesDecrypt(receiverKey, header.wrapped_iv, header.wrapped_ct);
  } catch {
    throw new Error('备份密码错误');
  }
  const dataKey = await crypto.subtle.importKey(
    'raw', dataKeyRaw as unknown as BufferSource, { name: 'AES-GCM', length: 256 },
    true, ['encrypt', 'decrypt']
  );

  // 2. 解密数据包
  let dataBytes: Uint8Array;
  try {
    dataBytes = await aesDecrypt(dataKey as CryptoKey, header.body_iv, header.body_ct);
  } catch {
    throw new Error('备份数据损坏或密码错误');
  }
  const data: BackupData = JSON.parse(new TextDecoder().decode(dataBytes));
  if (data.app !== 'FallVault') throw new Error('不是 FallVault 备份');
  return data;
}

export type RecoverableEntryField = 'username' | 'password' | 'notes' | 'totp_secret' | 'custom_fields';

export interface EntryRecoveryIssue {
  spaceId: number;
  entryId: number;
  title: string;
  website: string;
  fields: string[];
}

export interface EntryRecoveryPreview {
  spaceId: number;
  backupName: string;
  backupTime: string;
  entryId: number;
  title: string;
  fields: RecoverableEntryField[];
  values: Partial<Record<RecoverableEntryField, string>>;
}

const RECOVERABLE_ENTRY_FIELDS: RecoverableEntryField[] = [
  'username', 'password', 'notes', 'totp_secret', 'custom_fields',
];

function inspectBackupDataForEntryRecovery(
  data: BackupData,
  issue: EntryRecoveryIssue,
  backupName: string,
  backupTime: string,
): EntryRecoveryPreview | null {
  const candidates = data.entries.filter(item => (item.space_id ?? 1) === issue.spaceId);
  let entry = candidates.find((item) =>
    Number(item.id) === issue.entryId &&
    (item.title === issue.title || (!!issue.website && item.website === issue.website))
  );
  if (!entry) {
    const matches = candidates.filter((item) =>
      item.title === issue.title && item.website === issue.website
    );
    if (matches.length !== 1) return null;
    entry = matches[0];
  }

  const values: EntryRecoveryPreview['values'] = {};
  const fields: RecoverableEntryField[] = [];
  for (const field of RECOVERABLE_ENTRY_FIELDS) {
    if (!issue.fields.includes(field)) continue;
    const value = field === 'custom_fields'
      ? (entry.custom_fields?.length ? JSON.stringify(entry.custom_fields) : '')
      : entry[field];
    // An empty historical value cannot repair a ciphertext failure and must
    // never overwrite the current raw value.
    if (!value) continue;
    values[field] = value;
    fields.push(field);
  }
  if (!fields.length) return null;
  return { backupName, backupTime, spaceId: issue.spaceId, entryId: issue.entryId, title: issue.title, fields, values };
}

// Read one encrypted backup without importing it, and return only the fields
// currently known to be unreadable for one matching account.
export async function inspectBackupForEntryRecovery(
  password: string,
  text: string,
  issue: EntryRecoveryIssue,
  backupName: string,
  backupTime: string,
): Promise<EntryRecoveryPreview | null> {
  const data = await decryptBackupContent(password, text);
  return inspectBackupDataForEntryRecovery(data, issue, backupName, backupTime);
}

export async function inspectBackupForEntryRecoveries(
  password: string,
  text: string,
  issues: EntryRecoveryIssue[],
  backupName: string,
  backupTime: string,
): Promise<EntryRecoveryPreview[]> {
  const data = await decryptBackupContent(password, text);
  return issues
    .map((issue) => inspectBackupDataForEntryRecovery(data, issue, backupName, backupTime))
    .filter((preview): preview is EntryRecoveryPreview => preview !== null);
}

// Preflight every account, encrypt replacements, then commit all rows in one
// native SQLite transaction. Full-row compare-and-set prevents overwriting a
// concurrent edit and rolls the entire batch back if any account changed.
export async function applyEntryRecoveries(previews: EntryRecoveryPreview[]): Promise<number> {
  if (!previews.length) throw new Error('没有可恢复的异常字段');
  const dbPath = await getDbPath();
  const d = await Database.load(dbPath);
  const masterKey = getMasterKey();
  if (!masterKey) throw new Error('vault locked');
  const fieldIndexes = new Map(RECOVERABLE_ENTRY_FIELDS.map((field, index) => [field, index]));
  const entries: {
    id: number;
    title: string;
    space_id: number;
    before: (string | null)[];
    after: (string | null)[];
  }[] = [];
  let recoveredFields = 0;

  for (const preview of previews) {
    const rows: any[] = await d.select(
      'SELECT id, space_id, title, username, password, notes, totp_secret, custom_fields FROM entries WHERE id = ?',
      [preview.entryId],
    );
    const row = rows[0];
    if (!row || row.space_id !== preview.spaceId || row.title !== preview.title) throw new Error(`账号“${preview.title}”已发生变化，请重新检查`);
    const before = RECOVERABLE_ENTRY_FIELDS.map((field) => row[field] ?? null);
    const after = [...before];
    let entryFields = 0;

    for (const field of preview.fields) {
      const value = preview.values[field];
      if (!value) continue;
      let stillBroken = false;
      try {
        const plain = await decryptField(masterKey as any, row[field]);
        if (field === 'custom_fields' && plain && !Array.isArray(JSON.parse(plain))) stillBroken = true;
      } catch {
        stillBroken = true;
      }
      if (!stillBroken) continue;
      after[fieldIndexes.get(field) as number] = await encryptField(masterKey as any, value);
      entryFields++;
    }
    if (!entryFields) throw new Error(`账号“${preview.title}”的异常字段已变化，请重新执行完整性检查`);
    recoveredFields += entryFields;
    entries.push({ id: preview.entryId, space_id: preview.spaceId, title: preview.title, before, after });
  }

  await tauriInvoke('commit_entry_recovery', { db: dbPath, data: { entries } });
  markVaultChanged();
  return recoveredFields;
}

export async function applyEntryRecovery(preview: EntryRecoveryPreview): Promise<number> {
  return applyEntryRecoveries([preview]);
}

// Reserve all source IDs before resolving collisions, so a remapped row
// cannot consume the original ID of a later row.
function allocateIds(existing: Tables[string], incoming: { id: number }[]) {
  const used = new Set(existing.map(row => row.id));
  let next = 1;
  for (const id of used) next = Math.max(next, id + 1);
  for (const row of incoming) next = Math.max(next, row.id + 1);
  return (preferred?: number) => {
    const id = preferred !== undefined && !used.has(preferred) ? preferred : next++;
    if (!Number.isSafeInteger(id)) throw new Error('无法分配备份 ID');
    used.add(id);
    return id;
  };
}

async function applyBackupContent(password: string, text: string): Promise<RestoreResult> {
  const data = await decryptBackupContent(password, text);
  if ('tables' in data || 'spaces' in data) throw new Error('旧版备份格式无效');
  const source: Tables = {
    folders: data.folders, tags: data.tags, entries: data.entries,
    entry_tags: data.entries.flatMap(e => e.tag_ids.map(tag_id => ({ entry_id: e.id, tag_id }))),
    attachments: [], password_history: [], app_metadata: [], fly_meta: [],
  };
  prepareBackupTables(source, true);
  const masterKey = getMasterKey();
  if (!masterKey) throw new Error('vault locked');
  const db = await getDbPath();
  const before = await tauriInvoke<Tables>('read_backup_snapshot', { db });
  const added: Tables = {
    spaces: [], folders: [], tags: [], entries: [], entry_tags: [],
    attachments: [], password_history: [], app_metadata: [], fly_meta: [],
  };
  // v1 has no creation time for folders, tags or attachments.
  const created_at = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });

  // Keep local iOS data on a merge, including when the incoming list is empty.
  if (Array.isArray(data.bankCards) && data.bankCards.length) {
    const key = 'ios_bank_cards';
    const cards: unknown[] = JSON.parse(before.fly_meta.find(row => row.key === key)?.value ?? '[]');
    const known = new Set(cards.map(card => JSON.stringify(card)));
    const extra = data.bankCards.filter(card => !known.has(JSON.stringify(card)));
    if (extra.length) added.fly_meta.push({ key, value: JSON.stringify([...cards, ...extra]) });
  }

  if (data.iosExtras) {
    const key = 'ios_extras';
    const local = JSON.parse(before.fly_meta.find(row => row.key === key)?.value ?? '{}');
    for (const [name, value] of Object.entries(data.iosExtras)) {
      if (Object.prototype.hasOwnProperty.call(local, name) && JSON.stringify(local[name]) !== JSON.stringify(value)) {
        throw new Error('旧版备份与本机的 iOS 附加数据冲突，未覆盖任何数据');
      }
    }
    const value = JSON.stringify({ ...local, ...data.iosExtras });
    if (value !== JSON.stringify(local)) added.fly_meta.push({ key, value });
  }

  const folderIds = new Map<number, number>();
  const folderId = allocateIds(before.folders, data.folders);
  const available = before.folders.filter(f => f.space_id === 1);
  for (const f of data.folders) {
    const parent_id = f.parent_id === null ? null : folderIds.get(f.parent_id)!;
    const match = available.findIndex(row => row.parent_id === parent_id && row.name === f.name && (row.icon || '') === (f.icon || ''));
    if (match >= 0) {
      folderIds.set(f.id, available.splice(match, 1)[0].id);
    } else {
      const id = folderId(f.id);
      folderIds.set(f.id, id);
      added.folders.push({ id, space_id: 1, name: f.name, icon: f.icon || '', parent_id, sort_order: 0, created_at });
    }
  }
  const tagIds = new Map<number, number>();
  const tagId = allocateIds(before.tags, data.tags);
  for (const t of data.tags) {
    const match = before.tags.find(row => row.space_id === 1 && row.name === t.name);
    const id = match?.id ?? tagId(t.id);
    tagIds.set(t.id, id);
    if (!match) added.tags.push({ id, space_id: 1, name: t.name, color: t.color || '#7DD3C0', sort_order: 0, created_at });
  }

  // v1 carried ciphertext without the source salt. Authenticate every file
  // before staging anything. Some exporters recorded ciphertext length as size.
  const plainFiles = new Map<string, Uint8Array>();
  for (const e of data.entries) for (const att of e.attachments || []) {
    try {
      plainFiles.set(att.data_b64, await decryptAttachment(unb64(att.data_b64)));
    } catch {
      throw new Error('旧版备份的附件缺少原保险库密钥，无法在此电脑完整恢复。请在原电脑解锁后重新生成新版完整备份。');
    }
  }
  const enc = (value: string) => value ? encryptField(masterKey, value) : '';
  const dec = (value: string) => isEncryptedField(value) ? decryptField(masterKey, value) : value || '';
  const entryId = allocateIds(before.entries, data.entries);
  const attachmentId = allocateIds(before.attachments, []);
  const candidates = before.entries.filter(row => row.space_id === 1 && row.deleted_at == null);
  const staged: string[] = [];
  let directory: string | undefined;
  let changed = false;
  try {
    for (const e of data.entries) {
      const folder_id = e.folder_id === null ? null : folderIds.get(e.folder_id)!;
      const tags = e.tag_ids.map(tid => tagIds.get(tid)!);
      const custom = e.custom_fields?.length ? JSON.stringify(e.custom_fields) : '';
      const files = e.attachments || [];
      // Never skip a distinct account, a different folder, or additional data.
      let duplicate = false;
      for (const row of candidates) {
        if (row.title !== e.title || row.folder_id !== folder_id || (row.website || '') !== (e.website || '') ||
            !!row.is_favorite !== !!e.is_favorite) continue;
        const links = before.entry_tags.filter(link => link.entry_id === row.id);
        const attachments = before.attachments.filter(a => a.entry_id === row.id);
        if (tags.length !== links.length || !links.every(link => tags.includes(link.tag_id)) || files.length !== attachments.length) continue;
        try {
          if (await dec(row.username) !== (e.username || '') || await dec(row.password) !== (e.password || '') ||
              await dec(row.notes) !== (e.notes || '') || await dec(row.totp_secret) !== (e.totp_secret || '') ||
              (await dec(row.custom_fields) || '[]') !== (custom || '[]')) continue;
          for (const file of files) {
            const match = attachments.findIndex(a => a.file_name === file.name);
            if (match < 0) break;
            const bytes = await decryptAttachment(await readFileBytes(attachments[match].file_path));
            const plain = plainFiles.get(file.data_b64)!;
            if (bytes.length !== plain.length || !bytes.every((byte, i) => byte === plain[i])) break;
            attachments.splice(match, 1);
          }
          if (attachments.length) continue;
        } catch { continue; } // Unreadable target data is never a match.
        candidates.splice(candidates.indexOf(row), 1);
        duplicate = true;
        break;
      }
      if (duplicate) continue;
      const id = entryId(e.id);
      const localIcon = isManagedIcon(e.icon) || /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(e.icon || '');
      added.entries.push({
        id, space_id: 1, folder_id, title: e.title, username: await enc(e.username), password: await enc(e.password),
        totp_secret: await enc(e.totp_secret), notes: await enc(e.notes), custom_fields: await enc(custom),
        website: e.website || '', domain: getWebsiteDomain(e.website || ''), browser_sites: '[]',
        icon: localIcon ? '' : e.icon || 'Lock', icon_file: localIcon ? e.icon : '',
        is_favorite: e.is_favorite ? 1 : 0, created_at: e.created_at || '', updated_at: e.updated_at || '',
        sort_order: 0, deleted_at: null,
      });
      for (const tag_id of tags) added.entry_tags.push({ entry_id: id, tag_id });
      for (const att of files) {
        if (!directory) {
          const { getDataDir } = await import('./backupManager');
          directory = `${await getDataDir()}/attachments`;
          await mkdirAll(directory);
        }
        const file_path = `${directory}/att_${crypto.randomUUID()}.fa`;
        const bytes = plainFiles.get(att.data_b64)!;
        staged.push(file_path);
        await writeFileBytes(file_path, (await encryptAttachment(bytes)).encrypted);
        added.attachments.push({ id: attachmentId(), entry_id: id, file_name: att.name, file_path, file_size: bytes.length, created_at });
      }
    }
    if (getMasterKey() !== masterKey) throw new Error('保险库已锁定或主密码发生变化，未恢复任何账号');
    changed = Object.values(added).some(rows => rows.length);
    if (changed) {
      await tauriInvoke('commit_backup_restore', { db, before, data: added, merge: true });
    }
  } catch (error) {
    for (const path of staged) await removePath(path).catch(() => {});
    throw error;
  }

  if (changed) markVaultChanged();
  await initializeIconStore().catch((error) => console.warn('Imported icon initialization deferred:', error));
  return { entries: data.entries.length, folders: data.folders.length, tags: data.tags.length,
    newEntries: added.entries.length, skippedEntries: data.entries.length - added.entries.length };
}
