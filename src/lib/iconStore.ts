import type { Entry } from '@/types';
import { invoke } from '@tauri-apps/api/core';
import { getIconsDir } from './mediaPaths';
import { getDbPath } from './dbPath';
import { configureIconDirectory, DOMAIN_INITIAL_ICON, getWebsiteDomain, isManagedIcon, markIconRepaired, forgetIconRevision } from './entryIcon';
import { markVaultChanged } from './vaultChange';

export interface PreparedIcon { icon: string; icon_file: string; lease?: number; replacements?: string[] }
interface StoredIcon { icon: string; lease: number; replacements?: string[] }
export interface CachedIcon { url: string; imageUrl: string; label: string; priority: number }
const pendingDownloads = new Map<string, Promise<string | null>>();
async function database() { return (await import('./db')).getDb(); }
async function directory() {
  const root = await getIconsDir(); configureIconDirectory(root); return root;
}

export async function prepareIconForSave(icon = '', previewData?: string, loadedCandidates: readonly string[] = [], options: { file?: string; repair?: boolean } = {}): Promise<PreparedIcon> {
  if ((!icon || icon === 'Lock' || icon === DOMAIN_INITIAL_ICON) && !options.file && !previewData) return { icon: icon || 'Lock', icon_file: '' };
  if (icon === 'Lock' || icon === DOMAIN_INITIAL_ICON) return { icon, icon_file: '' };
  const snapshot = [...new Set(loadedCandidates)].filter((data) => data.startsWith('data:image/'));
  const root = await directory();
  const source = /^https?:\/\//i.test(icon) ? icon : '';
  let data = previewData?.startsWith('data:image/') ? previewData : undefined;
  if (!data && icon.startsWith('data:image/')) data = icon;
  const file = options.file || (isManagedIcon(icon) ? icon : '');
  if (!data && file) data = await invoke<string>('read_local_icon', { root, icon: file }).catch(() => undefined);
  if (!data && source) {
    const rows = await (await database()).select<{ icon_file: string }[]>("SELECT DISTINCT icon_file FROM entries WHERE icon=? AND icon_file<>''", [source]);
    for (const row of rows) {
      data = await invoke<string>('read_local_icon', { root, icon: row.icon_file }).catch(() => undefined);
      if (data) break;
    }
    if (!data) return { icon: source, icon_file: options.file || '' };
  }
  if (!data && /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(icon)) data = await invoke<string>('read_icon_preview', { path: icon });
  if (!data) return { icon: source, icon_file: file };
  const candidates = (await Promise.all(snapshot.map(async (candidate) => {
    try {
      const mime = candidate.match(/^data:(image\/(?:svg\+xml|avif));/i)?.[1];
      return mime ? await rasterizePreview(candidate, mime) : candidate;
    } catch (error) { console.warn('Optional icon candidate conversion skipped:', error); return null; }
  }))).filter((candidate): candidate is string => candidate !== null);
  if (/^data:image\/svg\+xml(?:,|;utf8,)/i.test(data)) data = await rasterizePreview(data,'image/svg+xml');
  const repair = !!options.repair || !!previewData?.startsWith('data:image/') || icon.startsWith('data:image/');
  let stored: StoredIcon;
  try { stored = await invoke<StoredIcon>('store_icon_data', { root, data, candidates, repair }); }
  catch (error) {
    const fallback = String(error).match(/^ICON_BROWSER_DECODE_REQUIRED:(image\/[a-z+]+)$/);
    if (!fallback) throw error;
    data = await rasterizePreview(data, fallback[1]);
    stored = await invoke<StoredIcon>('store_icon_data', { root, data, candidates, repair });
  }
  return { icon: source, icon_file: stored.icon, lease: stored.lease, replacements: stored.replacements };
}

async function rasterizePreview(data: string, mime: string): Promise<string> {
  const image = new Image();
  image.src = data.replace(/^data:[^;,]+/, `data:${mime}`);
  await image.decode();
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth > 4096 || image.naturalHeight > 4096) throw new Error('图标尺寸无效或过大');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法转换图标');
  const scale = Math.min(128 / image.naturalWidth, 128 / image.naturalHeight);
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  context.drawImage(image, Math.floor((128-width)/2), Math.floor((128-height)/2), width, height);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('无法编码图标')), 'image/png'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function collectUnusedIcons(): Promise<void> {
  const removed = await invoke<string[]>('collect_unused_icons', { db: await getDbPath(), root: await directory() });
  removed.forEach(forgetIconRevision);
}

async function patchIconReferences(mappings: [string,string][]): Promise<void> {
  if (!mappings.length) return;
  const replacements = new Map(mappings);
  const patch = (rows: Entry[]) => rows.map((entry) => replacements.has(entry.icon_file || '') ? { ...entry, icon_file: replacements.get(entry.icon_file!)! } : entry);
  const { useAppStore } = await import('../stores/appStore');
  useAppStore.setState((state) => ({ entries: patch(state.entries), favorites: patch(state.favorites), trashEntries: patch(state.trashEntries) }));
}

export async function finishIconSave(prepared: PreparedIcon, committed: boolean): Promise<void> {
  try {
    if (committed && prepared.replacements?.length) {
      const mappings = await invoke<[string,string][]>('prefer_icon_asset', { db: await getDbPath(), root: await directory(), icon: prepared.icon_file, names: prepared.replacements });
      await patchIconReferences(mappings);
    }
  } catch (error) { console.warn('Icon reference update deferred:', error); }
  finally { if (prepared.lease !== undefined) await invoke('release_icon_lease', { lease: prepared.lease }); }
  await collectUnusedIcons().catch((error) => console.warn('Icon collection deferred:', error));
  if (committed && prepared.lease === undefined && /^https?:\/\//i.test(prepared.icon)) void (async () => {
    const rows = await (await database()).select<{id:number}[]>('SELECT id FROM entries WHERE icon=? AND icon_file=? LIMIT 1',[prepared.icon,prepared.icon_file]);
    if (rows[0]) await recoverEntryIcon(rows[0].id);
  })().catch((error)=>console.warn('Icon recovery deferred:',error));
}

export async function initializeIconStore(): Promise<void> {
  const root = await directory();
  const db = await database();
  const rows = await db.select<{ id: number; icon: string; icon_file: string }[]>('SELECT id,icon,icon_file FROM entries');
  for (const row of rows) {
    if (!row.icon_file || (isManagedIcon(row.icon_file) && !/\.(svg|avif)$/.test(row.icon_file))) continue;
    let prepared: PreparedIcon | undefined;
    try {
      const path = /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(row.icon_file) ? row.icon_file : `${root}/${row.icon_file}`;
      const data = row.icon_file.startsWith('data:image/') ? row.icon_file
        : isManagedIcon(row.icon_file) ? await invoke<string>('read_local_icon',{root,icon:row.icon_file})
        : await invoke<string>('read_icon_preview', { path });
      prepared = await prepareIconForSave(row.icon, data);
      await db.execute('UPDATE entries SET icon_file=? WHERE id=? AND icon_file=?', [prepared.icon_file,row.id,row.icon_file]);
    } catch (error) { console.warn('Local icon migration deferred:', error); }
    finally { if (prepared?.lease !== undefined) await invoke('release_icon_lease', { lease: prepared.lease }); }
  }
  const report = await invoke<{ errors: string[]; replacements?: [string,string][]; removed_files?: string[] }>('normalize_icon_assets', { db: await getDbPath(), root: await directory() });
  await patchIconReferences(report.replacements || []);
  report.removed_files?.forEach(forgetIconRevision);
  if (report.replacements?.length) markVaultChanged();
  if (report.errors.length) console.warn('Icon normalization deferred:', report.errors);
  void recoverStoredIcons().catch((error) => console.warn('Icon recovery deferred:', error));
}

export async function getCachedIcons(website: string): Promise<CachedIcon[]> {
  const domain = getWebsiteDomain(website);
  if (!domain) return [];
  const db = await database();
  const rows = await db.select<{ icon: string; icon_file: string }[]>("SELECT DISTINCT icon,icon_file FROM entries WHERE domain=? AND icon_file<>''",[domain]);
  const root = await directory();
  const names = new Set<string>();
  const results = await Promise.all(rows.filter((row) => {
    if (!isManagedIcon(row.icon_file) || names.has(row.icon_file)) return false;
    names.add(row.icon_file);return true;
  }).map(async (row) => {
    try { return { url: row.icon || row.icon_file, imageUrl: await invoke<string>('read_local_icon', { root, icon: row.icon_file }), label: '本地缓存', priority: 0 }; }
    catch { return null; }
  }));
  return results.filter((icon): icon is CachedIcon => icon !== null);
}

export function fetchIconData(url: string, provider?: string, domain?: string): Promise<string | null> {
  const existing = pendingDownloads.get(url);
  if (existing) return existing;
  const request = (provider
    ? invoke<string | null>('fetch_verified_favicon', { provider, domain })
    : invoke<string>('fetch_icon_image', { url }))
    .finally(() => { if (pendingDownloads.get(url) === request) pendingDownloads.delete(url); });
  pendingDownloads.set(url, request);
  return request;
}

export async function prepareIconBytes(bytes: Uint8Array): Promise<PreparedIcon> {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return prepareIconForSave(`data:image/octet-stream;base64,${btoa(binary)}`);
}

async function recoveryImage(source: string): Promise<string | null> {
  const url = new URL(source);
  if ((url.hostname==='www.google.com' || url.hostname==='google.com') && url.pathname==='/s2/favicons' && url.searchParams.get('domain')) {
    const domain=new URL(`https://${url.searchParams.get('domain')}`).hostname.replace(/^www\./,'');
    return fetchIconData(source,'google',domain);
  }
  if (url.hostname==='icons.duckduckgo.com' && /^\/ip3\/[^/]+\.ico$/.test(url.pathname)) {
    return fetchIconData(source,'duckduckgo',decodeURIComponent(url.pathname.slice(5,-4)));
  }
  if (url.hostname==='icon.horse') url.searchParams.set('fallback','404');
  return fetchIconData(url.href);
}

interface RecoveryEntry { id: number; icon: string; icon_file: string; attempt?: string | null }
const recoveries = new Map<string,Promise<Entry | null>>();
const waiting: (() => void)[] = [];
let active = 0;
// Avoid request bursts while allowing transient outages to recover on a later load.
const RETRY_DELAY = 5 * 60 * 1000;
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= 5) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try { return await work(); }
  finally { const next = waiting.shift();if (next) next();else active--; }
}

export async function recoverEntryIcon(id: number): Promise<Entry | null> {
  const db = await database();
  const rows = await db.select<RecoveryEntry[]>("SELECT e.id,e.icon,e.icon_file,m.value AS attempt FROM entries e LEFT JOIN app_metadata m ON m.key='icon_recovery:'||e.id WHERE e.id=?",[id]);
  const row = rows[0];if (!row || !/^https?:\/\//i.test(row.icon)) return null;
  const key = `${row.icon}\n${row.icon_file}`;
  const pending = recoveries.get(key);if (pending) return pending;
  const task = slot(async () => {
    const root = await directory();
    if (row.icon_file && await invoke('read_local_icon',{root,icon:row.icon_file}).then(()=>true,()=>false)) return null;
    try {
      const attempt = JSON.parse(row.attempt || 'null');
      if (attempt?.url === row.icon && attempt?.file === row.icon_file && Date.now()-attempt.time < RETRY_DELAY) return null;
    } catch { /* malformed retry metadata should not prevent recovery */ }
    const attempt = JSON.stringify({url:row.icon,file:row.icon_file,time:Date.now()});
    await db.execute("INSERT OR REPLACE INTO app_metadata (key,value) SELECT 'icon_recovery:'||id,? FROM entries WHERE icon=? AND icon_file=?",[attempt,row.icon,row.icon_file]);
    let prepared: PreparedIcon | undefined;
    try {
      let data: string | null = null;
      const cached = await db.select<{icon_file:string}[]>("SELECT DISTINCT icon_file FROM entries WHERE icon=? AND icon_file<>''",[row.icon]);
      for (const asset of cached) {
        data = await invoke<string>('read_local_icon',{root,icon:asset.icon_file}).catch(()=>null);
        if (data) break;
      }
      if (!data) data = await recoveryImage(row.icon);
      if (!data) return null;
      prepared = await prepareIconForSave(row.icon,data,[],{repair:true});
      const ids = await invoke<number[]>('commit_icon_recovery',{db:await getDbPath(),root,source:row.icon,previous:row.icon_file,file:prepared.icon_file});
      if (!ids.length) return null;
      if (prepared.replacements?.length) {
        const mappings = await invoke<[string,string][]>('prefer_icon_asset',{db:await getDbPath(),root,icon:prepared.icon_file,names:prepared.replacements});
        await patchIconReferences(mappings);
      }
      markVaultChanged();
      const changed = new Set(ids);
      const file = prepared.icon_file;const revision = markIconRepaired(file);
      const patch = (entries: Entry[]) => entries.map((entry) => entry.icon_file === file
        ? {...entry,icon_revision:revision}
        : changed.has(entry.id) && entry.icon===row.icon && (entry.icon_file || '')===row.icon_file
          ? {...entry,icon_file:file,icon_revision:revision} : entry);
      const {useAppStore} = await import('../stores/appStore');
      useAppStore.setState((state) => ({entries:patch(state.entries),favorites:patch(state.favorites),trashEntries:patch(state.trashEntries)}));
      return { id:row.id,icon:row.icon,icon_file:file,icon_revision:revision } as Entry;
    } catch (error) {console.warn('Icon recovery failed:',error);return null;}
    finally {
      if (prepared?.lease !== undefined) await invoke('release_icon_lease',{lease:prepared.lease});
      await collectUnusedIcons().catch((error)=>console.warn('Icon collection deferred:',error));
    }
  }).finally(()=>recoveries.delete(key));
  recoveries.set(key,task);return task;
}

let scanning: Promise<void> | undefined;
export function recoverStoredIcons(): Promise<void> {
  if (scanning) return scanning;
  scanning = (async () => {
    const rows = await (await database()).select<{id:number;icon:string;icon_file:string}[]>("SELECT id,icon,icon_file FROM entries WHERE icon LIKE 'http://%' OR icon LIKE 'https://%'");
    const root = await directory();
    const checked = new Map<string,Promise<boolean>>();
    const groups = new Map<string,{id:number;file:string}>();
    for (const row of rows) groups.set(`${row.icon}\n${row.icon_file}`,{id:row.id,file:row.icon_file});
    await Promise.all([...groups.values()].map(async (group) => {
      if (group.file) {
        if (!checked.has(group.file)) checked.set(group.file,slot(()=>invoke('read_local_icon',{root,icon:group.file}).then(()=>true,()=>false)));
        if (await checked.get(group.file)) return;
      }
      await recoverEntryIcon(group.id);
    }));
  })().finally(()=>{scanning=undefined;});
  return scanning;
}
