import { open } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { createEntry } from './db';

// 保留引号内的换行和转义引号，兼容分号分隔的旧文件。
export function csvParse(text: string): string[][] {
  const first = text.trimStart().split(/\r?\n/, 1)[0];
  const delimiter = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i <= text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === undefined) throw new Error('Unclosed CSV quote');
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !cell) {
      quoted = true;
    } else if (ch === delimiter || ch === '\n' || ch === '\r' || ch === undefined) {
      row.push(cell);
      cell = '';
      if (ch !== delimiter) {
        if (row.some((value) => value.trim())) rows.push(row);
        row = [];
        if (ch === '\r' && text[i + 1] === '\n') i++;
      }
    } else {
      cell += ch;
    }
  }
  return rows;
}

// 从浏览器导出的 CSV 导入账号（Chrome / Edge 等）
export async function importBrowserCsv(spaceId: number | null = 1): Promise<{ imported: number; skipped: number }> {
  const selected = await open({
    multiple: false,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (!selected || typeof selected !== 'string') return { imported: 0, skipped: 0 };

  const text = await readTextFile(selected);
  const [header = [], ...rows] = csvParse(text);
  const headers = header.map((value) => value.trim().toLowerCase());
  let imported = 0;
  let skipped = 0;

  for (const cells of rows) {
    const r = Object.fromEntries(headers.map((key, i) => [key, cells[i] ?? '']));
    const username = r.username?.trim() || '';
    const password = r['password'] || '';
    // 没有密码的浏览器行（如信用卡/地址）跳过
    if (!password) { skipped++; continue; }
    const url = r.url?.trim() || '';
    const name = r.name?.trim() || '';
    const title = name || url || username || '未命名';
    const website = url.startsWith('http') ? url : (url ? `https://${url}` : '');
    await createEntry({
      title,
      username,
      password,
      website,
      space_id: spaceId ?? 1,
      notes: r.note || r.notes || '',
      icon: '',
      folder_id: null,
      is_favorite: false,
    }, [], 'end');
    imported++;
  }
  return { imported, skipped };
}
