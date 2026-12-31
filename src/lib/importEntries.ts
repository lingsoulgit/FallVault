// 账号导入工具：支持 xlsx / csv / json，字段自动映射 + 冲突检测
import ExcelJS from 'exceljs';
import { readFile } from '@tauri-apps/plugin-fs';
import type { Space } from '@/types';
import { createEntry, createFolder, createTag, getEntries, getEntryById, getFolders, getSpaces, getTags, updateEntry } from './db';
import { getMasterKey } from './crypto';
import { csvParse } from './csvImport';
import { MAX_FOLDER_DEPTH } from './spaces';

export interface ParsedRow {
  title: string;
  username: string;
  password: string;
  website: string;
  notes: string;
  space?: string;
  folder?: string;
  totp?: string;
  tags?: string;
}

export type ConflictAction = 'skip' | 'replace' | 'both';
export type ConflictMode = 'ask' | 'all_skip' | 'all_replace' | 'all_both';

export interface ImportResult {
  imported: number;
  skipped: number;
  duplicates: number;
  errors: string[];
}

// ---- 表头别名映射 ----
const HEADER_ALIASES: Record<string, keyof ParsedRow> = {
  title: 'title', name: 'title', 标题: 'title', 名称: 'title', 站点: 'title', 网站名称: 'title',
  username: 'username', user: 'username', account: 'username', email: 'username', phone: 'username',
  用户名: 'username', 账号: 'username', 账户: 'username', 邮箱: 'username', 手机: 'username', 手机号: 'username', 用户: 'username',
  password: 'password', pwd: 'password', pass: 'password', 密码: 'password', 口令: 'password',
  website: 'website', url: 'website', link: 'website', site: 'website',
  网站: 'website', 网址: 'website', 地址: 'website', 链接: 'website', url地址: 'website', 网站地址: 'website',
  notes: 'notes', note: 'notes', remark: 'notes', comment: 'notes', description: 'notes',
  备注: 'notes', 说明: 'notes', 注释: 'notes', 描述: 'notes', 详情: 'notes',
  space: 'space', spacename: 'space', 空间: 'space', 空间名: 'space', 空间名称: 'space',
  totp: 'totp', totpsecret: 'totp', '2fa密钥': 'totp',
  folderpath: 'folder', foldername: 'folder', 文件夹路径: 'folder', 分类路径: 'folder',
  folder: 'folder', category: 'folder', group: 'folder',
  文件夹: 'folder', 分类: 'folder', 分组: 'folder', 类别: 'folder',
  tags: 'tags', tag: 'tags', label: 'tags', labels: 'tags',
  标签: 'tags', 标记: 'tags', 关键词: 'tags',
};

function normalizeHeader(h: string): string {
  return String(h || '').trim().toLowerCase().replace(/[_\-\s]/g, '');
}

function mapField(header: string): keyof ParsedRow | null {
  const norm = normalizeHeader(header);
  for (const [alias, field] of Object.entries(HEADER_ALIASES)) {
    if (normalizeHeader(alias) === norm) return field;
  }
  if (norm.includes('历史') || norm.includes('history')) return null;
  // 模糊匹配：包含关键词
  if (norm.includes('密码') || norm.includes('password') || norm.includes('pwd')) return 'password';
  if (norm.includes('用户') || norm.includes('账号') || norm.includes('账号名') || norm.includes('username') || norm.includes('user') || norm.includes('email') || norm.includes('邮箱')) return 'username';
  if (norm.includes('网站') || norm.includes('网址') || norm.includes('url') || norm.includes('website') || norm.includes('link')) return 'website';
  if (norm.includes('备注') || norm.includes('说明') || norm.includes('notes') || norm.includes('remark')) return 'notes';
  if (norm.includes('分类') || norm.includes('分组') || norm.includes('folder') || norm.includes('category')) return 'folder';
  if (norm.includes('标签') || norm.includes('tag')) return 'tags';
  if (norm.includes('标题') || norm.includes('名称') || norm.includes('name') || norm.includes('title') || norm.includes('站点')) return 'title';
  return null;
}

// ---- JSON 解析 ----
function parseJson(text: string): ParsedRow[] {
  const data = JSON.parse(text);
  const arr: any[] = Array.isArray(data) ? data
    : [data?.entries, data?.items, data?.data, ...Object.values(data ?? {})].find(Array.isArray) ?? [];
  return arr.filter((r) => r && typeof r === 'object').map((r) => ({
    title: String(r.title ?? r.name ?? r.标题 ?? r.名称 ?? ''),
    username: String(r.username ?? r.account ?? r.email ?? r.账号 ?? r.用户名 ?? r.邮箱 ?? ''),
    password: String(r.password ?? r.pwd ?? r.密码 ?? ''),
    website: String(r.website ?? r.url ?? r.网站 ?? r.网址 ?? ''),
    notes: String(r.notes ?? r.remark ?? r.备注 ?? r.说明 ?? ''),
    space: String(r.space ?? r.spaceName ?? r.space_name ?? r.空间 ?? r.空间名称 ?? '').trim(),
    folder: String(r.folderPath ?? r.folder_path ?? r.folder ?? r.category ?? r.文件夹路径 ?? r.文件夹 ?? r.分类 ?? r.分组 ?? '').trim(),
    totp: String(r.totp ?? r.totp_secret ?? r['2FA 密钥'] ?? ''),
    tags: String(r.tags ?? r.tag ?? r.标签 ?? '').replace(/[\[\]"]/g, ''),
  }));
}

// 兼容 FallVault 旧版的纯文本导出，其他 txt 仍按分隔列解析。
function parseTextExport(text: string): ParsedRow[] {
  const rows: ParsedRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const title = line.match(/^【\d+】(.*)$/);
    if (title) {
      rows.push({ title: title[1], username: '', password: '', website: '', notes: '' });
      continue;
    }
    const pair = line.match(/^  ([^：]+)：(.*)$/);
    if (!pair || !rows.length) continue;
    const field = HEADER_ALIASES[normalizeHeader(pair[1])];
    if (field) rows[rows.length - 1][field] = pair[2];
  }
  return rows;
}

function rowsFromMatrix(matrix: string[][]): ParsedRow[] {
  if (!matrix.length) return [];
  const [headerCells, ...dataRows] = matrix;
  const map = headerCells.map(mapField);
  const hasHeader = map.filter(Boolean).length >= 2 ||
    headerCells.some((cell) => /^(标题|密码|账号|用户|网站|备注|title|password|username|website|pwd|email|url)$/i.test(cell.trim()));
  if (!hasHeader) {
    return matrix.map(([title = '', username = '', password = '', website = '', notes = '']) => ({
      title, username, password, website: website.trim(), notes,
    })).filter((r) => r.title || r.password || r.username);
  }
  return dataRows.map((cells) => {
    const row: ParsedRow = { title: '', username: '', password: '', website: '', notes: '' };
    cells.forEach((cell, i) => {
      const field = map[i];
      if (field && cell !== undefined) row[field] = field === 'password' ? cell : cell.trim();
    });
    return row;
  }).filter((r) => r.title || r.username || r.password || r.website);
}

// ---- 解析文件 ----
export async function parseImportFile(filePath: string): Promise<ParsedRow[]> {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const buf = await readFile(filePath);
  const bytes = new Uint8Array(buf);

  if (ext === 'json') {
    const text = new TextDecoder('utf-8').decode(bytes);
    return parseJson(text);
  }

  if (ext === 'csv' || ext === 'txt') {
    // 尝试 UTF-8 / GBK 解码
    let text: string;
    try {
      text = new TextDecoder('utf-8').decode(bytes);
      // UTF-8 中文可能乱码，检测（有替换字符则试 GBK）
      if (text.includes('\uFFFD')) throw new Error('gbk');
    } catch {
      // Windows Chinese 的 csv 常是 GBK/GB18030
      const decoder = new (TextDecoder as any)('gb18030');
      text = decoder.decode(bytes);
    }
    if (ext === 'txt' && /^═+\r?\n\s*FallVault 账号信息导出/.test(text)) return parseTextExport(text);
    return rowsFromMatrix(csvParse(text));
  }

  if (ext === 'xlsx' || ext === 'xls') {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as any);
    const sheet = wb.worksheets[0];
    if (!sheet) return [];
    const matrix: string[][] = [];
    sheet.eachRow((row, rowNum) => {
      const cells: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        const v = cell.value;
        cells.push(v == null ? '' : String(v instanceof Date ? v.toISOString() : v));
      });
      matrix.push(cells);
    });
    return rowsFromMatrix(matrix);
  }

  throw new Error('unsupported format');
}

// 文件中的空间名称只用于匹配，ID 始终来自当前库。
export type ImportTargets = number | ReadonlyMap<string, number>;

export function defaultImportTargets(rows: ParsedRow[], spaces: Space[], selectedSpaceId: number | null) {
  const byName = new Map(spaces.map((space) => [space.name, space.id]));
  const targets = new Map<string, number>();
  for (const row of rows) {
    const name = row.space || '';
    targets.set(name, name ? byName.get(name) ?? 0 : selectedSpaceId ?? 1);
  }
  return targets;
}

function targetId(row: ParsedRow, targets: ImportTargets): number {
  return typeof targets === 'number' ? targets : targets.get(row.space || '') ?? 0;
}

function entryKey(row: ParsedRow, spaceId: number): string {
  const site = (row.website || '').trim().toLowerCase();
  const user = (row.username || '').trim().toLowerCase();
  return site || user ? JSON.stringify([spaceId, site, user]) : '';
}

async function existingEntries(rows: ParsedRow[], targets: ImportTargets) {
  const ids = new Set(rows.map((row) => targetId(row, targets)));
  const entries = await getEntries(undefined, undefined, undefined, ids.size === 1 ? [...ids][0] : undefined);
  // 同一目标空间中有多个匹配项时，不任意覆盖其中一条。
  const existing = new Map<string, number | null>();
  for (const entry of entries) {
    const spaceId = entry.space_id ?? 1;
    const key = entryKey(entry, spaceId);
    if (key && ids.has(spaceId)) existing.set(key, existing.has(key) ? null : entry.id);
  }
  return existing;
}

export async function countImportDuplicates(rows: ParsedRow[], targets: ImportTargets): Promise<number> {
  const seen = new Set((await existingEntries(rows, targets)).keys());
  let duplicates = 0;
  for (const row of rows) {
    const key = entryKey(row, targetId(row, targets));
    if (!key) continue;
    if (seen.has(key)) duplicates++;
    seen.add(key);
  }
  return duplicates;
}

export function folderParts(path?: string): string[] {
  // 路径以 / 分级，名称中原有的 / 和 \ 在导出时转义。
  const parts: string[] = [];
  let name = '';
  for (let i = 0; path && i < path.length; i++) {
    const ch = path[i];
    if (ch === '\\' && (path[i + 1] === '/' || path[i + 1] === '\\')) {
      name += path[++i];
    } else if (ch === '/') {
      if (name.trim()) parts.push(name.trim());
      name = '';
    } else {
      name += ch;
    }
  }
  if (name.trim()) parts.push(name.trim());
  return parts;
}

export async function importEntries(
  rows: ParsedRow[],
  mode: ConflictMode,
  targets?: ImportTargets,
): Promise<ImportResult> {
  if (!getMasterKey()) throw new Error('vault locked');
  const spaces = await getSpaces();
  const destinations = targets ?? defaultImportTargets(rows, spaces, null);
  const valid = new Set(spaces.map((space) => space.id));
  if (rows.some((row) => !valid.has(targetId(row, destinations)))) throw new Error('Unknown import space');

  const existing = await existingEntries(rows, destinations);
  const folderKey = (space: number, parent: number | null, name: string) => JSON.stringify([space, parent, name]);
  const tagKey = (space: number, name: string) => JSON.stringify([space, name]);
  const folders = new Map((await getFolders()).map((f) => [folderKey(f.space_id ?? 1, f.parent_id ?? null, f.name), f.id]));
  const tags = new Map((await getTags()).map((t) => [tagKey(t.space_id ?? 1, t.name), t.id]));

  async function resolveFolder(path: string, spaceId: number) {
    const parts = folderParts(path);
    if (parts.length > MAX_FOLDER_DEPTH) throw new Error('Folder path exceeds maximum depth');
    let parent: number | null = null;
    for (const name of parts) {
      const key = folderKey(spaceId, parent, name);
      if (!folders.has(key)) folders.set(key, await createFolder(name, 'Folder', parent, spaceId));
      parent = folders.get(key)!;
    }
    return parent;
  }

  async function resolveTags(value: string, spaceId: number) {
    const names = new Set(value.split(/[,，、;；|]/).map((s) => s.trim()).filter(Boolean));
    const ids: number[] = [];
    for (const name of names) {
      const key = tagKey(spaceId, name);
      if (!tags.has(key)) tags.set(key, await createTag(name, '#7DD3C0', spaceId));
      ids.push(tags.get(key)!);
    }
    return ids;
  }

  const result: ImportResult = { imported: 0, skipped: 0, duplicates: 0, errors: [] };
  for (const row of rows) {
    const spaceId = targetId(row, destinations);
    const key = entryKey(row, spaceId);
    const duplicateId = existing.get(key);
    if (duplicateId !== undefined) {
      result.duplicates++;
      if (mode === 'ask' || mode === 'all_skip') {
        result.skipped++;
        continue;
      }
    }

    try {
      const replacing = mode === 'all_replace' && duplicateId !== undefined;
      const previous = replacing && duplicateId != null ? await getEntryById(duplicateId) : null;
      if (replacing && (!previous || previous.deleted_at || previous.space_id !== spaceId ||
          previous.decryptErrors?.length || entryKey(previous, spaceId) !== key)) {
        throw new Error('Ambiguous or changed import target');
      }
      const folderId = row.folder ? await resolveFolder(row.folder, spaceId) : previous?.folder_id ?? null;
      const tagIds = row.tags ? await resolveTags(row.tags, spaceId) : undefined;
      const entry = {
        title: row.title || previous?.title || (row.website ? row.website.replace(/^https?:\/\/(www\.)?/, '') : '未命名'),
        username: row.username || '',
        password: row.password || previous?.password || '',
        website: row.website || '',
        notes: row.notes || previous?.notes || '',
        totp_secret: row.totp || previous?.totp_secret || '',
        space_id: spaceId,
        folder_id: folderId,
        icon: previous?.icon ?? '',
        icon_file: previous?.icon_file,
        is_favorite: previous?.is_favorite ?? false,
      };
      if (previous) {
        await updateEntry(previous.id, entry, tagIds);
      } else {
        const id = await createEntry(entry, tagIds ?? [], 'end');
        if (key) existing.set(key, id);
      }
      result.imported++;
    } catch (e) {
      result.errors.push(e instanceof Error ? e.message : 'Import failed');
    }
  }
  return result;
}
