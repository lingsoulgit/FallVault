const DIRTY_STORAGE_KEY = 'fallvault:github-backup-dirty';
const LAST_SUCCESS_STORAGE_KEY = 'fallvault:github-backup-last-success';

export const VAULT_CHANGED_EVENT = 'fallvault:vault-changed';
export const GITHUB_BACKUP_RESULT_EVENT = 'fallvault:github-backup-result';

interface GithubBackupResult {
  at: number;
  ok: boolean;
  lastSuccessAt: number | null;
  source?: 'auto' | 'manual';
  reason?: string;
}

let memoryMarker: string | null = null;
const backupResults = new Map<string, GithubBackupResult>();
let markerSequence = 0;

function emitVaultChanged(marker: string | null): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(VAULT_CHANGED_EVENT, { detail: marker }));
  }
}

export function markVaultChanged(): string {
  const marker = `${Date.now()}-${++markerSequence}`;
  memoryMarker = marker;
  try {
    localStorage.setItem(DIRTY_STORAGE_KEY, marker);
  } catch { /* localStorage 不可用时保留内存标记 */ }
  emitVaultChanged(marker);
  return marker;
}

export function getVaultChangeMarker(): string | null {
  try {
    return localStorage.getItem(DIRTY_STORAGE_KEY) || memoryMarker;
  } catch {
    return memoryMarker;
  }
}

export function getVaultChangeTime(): number | null {
  const marker = getVaultChangeMarker();
  if (!marker) return null;
  const timestamp = Number(marker.split('-', 1)[0]);
  return Number.isFinite(timestamp) ? timestamp : null;
}

const resultKey = (repo: string) => `fallvault:github-backup-result:${repo}`;

export function getGithubBackupResult(repo: string): GithubBackupResult | null {
  if (!repo) return null;
  const cached = backupResults.get(repo);
  if (cached) return cached;
  try {
    const saved = JSON.parse(localStorage.getItem(resultKey(repo)) || 'null');
    if (Number.isFinite(saved?.at) && typeof saved.ok === 'boolean') return saved;
    // 旧版只保存最近一次成功上传，无法区分手动和自动。
    const legacy = JSON.parse(localStorage.getItem(LAST_SUCCESS_STORAGE_KEY) || 'null');
    if (legacy?.repo === repo && Number.isFinite(legacy.at)) {
      return { at: legacy.at, ok: true, lastSuccessAt: legacy.at };
    }
  } catch { /* 无可用记录 */ }
  return null;
}

// 调度器只按成功时间限频，失败不能推迟重试。
export function getLastGithubBackupAt(repo: string): number | null {
  return getGithubBackupResult(repo)?.lastSuccessAt ?? null;
}

export function recordGithubBackupResult(repo: string, source: 'auto' | 'manual', ok: boolean, reason?: string): void {
  const at = Date.now();
  const value = {
    at,
    source,
    ok,
    lastSuccessAt: ok ? at : getLastGithubBackupAt(repo),
    ...(ok ? {} : { reason: reason?.trim().slice(0, 240) || (source === 'auto' ? '自动备份失败' : '手动备份失败') }),
  };
  backupResults.set(repo, value);
  try {
    localStorage.setItem(resultKey(repo), JSON.stringify(value));
  } catch { /* localStorage 不可用时保留内存记录 */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(GITHUB_BACKUP_RESULT_EVENT, { detail: repo }));
  }
}

// 解锁等状态恢复后，若仍有未备份修改，通知调度器重新开始防抖计时。
export function requestPendingVaultBackup(): void {
  if (!getVaultChangeMarker() || typeof window === 'undefined') return;
  emitVaultChanged(getVaultChangeMarker());
}

// 仅清除本次备份开始时捕获的标记；备份过程中若又有修改，新标记会继续保留。
export function clearVaultChangeMarker(expectedMarker: string | null): void {
  if (!expectedMarker || getVaultChangeMarker() !== expectedMarker) return;
  memoryMarker = null;
  try {
    localStorage.removeItem(DIRTY_STORAGE_KEY);
  } catch { /* ignore */ }
  emitVaultChanged(null);
}
