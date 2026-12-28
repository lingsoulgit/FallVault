import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { createBackup } from '@/lib/backupManager';
import { getMasterKey } from '@/lib/crypto';
import { checkpointDatabase } from '@/lib/db';
import { getVaultChangeMarker } from '@/lib/vaultChange';
import { useToastStore } from './toastStore';

export const components = ['desktop', 'browser'] as const;
export type Component = typeof components[number];
type Installed = { desktop: string; browser: string | null; browserError: string | null; directory: string };
type Catalog = Record<Component, { version: string; notes: string; latest: string; minimum: string; blocked: boolean } | null>;
type Phase = 'check' | 'download' | 'backup' | 'install';

export function isUpgrade(current: string | null, latest?: string) {
  if (!latest) return false;
  if (!current) return true;
  const parts = current.split('.').map(Number);
  const next = latest.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (parts[i] !== next[i]) return next[i] > parts[i];
  return false;
}

interface UpdateState {
  automatic: boolean;
  installed?: Installed;
  catalog?: Catalog;
  checkedAt?: number;
  phase?: Phase;
  updating?: Component;
  error?: string;
  failedComponent?: Component;
  browserResult?: 'installed' | 'updated';
  toggle: () => void;
  local: () => Promise<Installed | undefined>;
  check: (notify?: boolean, en?: boolean, force?: boolean) => Promise<void>;
  install: (component: Component) => Promise<void>;
}

const automaticKey = 'fallvault:autoCheckReleases';
export const useUpdates = create<UpdateState>((set, get) => ({
  automatic: localStorage.getItem(automaticKey) !== 'off',
  toggle() {
    const automatic = !get().automatic;
    localStorage.setItem(automaticKey, automatic ? 'on' : 'off');
    set({ automatic });
  },
  async local() {
    try {
      const installed = await invoke<Installed>('installed_versions');
      set({ installed });
      return installed;
    } catch { set({ error: 'local' }); }
  },
  async check(notify = false, en = false, force = false) {
    if (get().phase) return;
    set({ phase: 'check', error: undefined });
    try {
      const installed = await get().local();
      if (!installed) return;
      const catalog = await invoke<Catalog>('check_updates', { force });
      set({ catalog, checkedAt: Date.now() });
      if (notify && getMasterKey() && get().automatic &&
          components.some(k => installed[k] && !catalog[k]?.blocked && isUpgrade(installed[k], catalog[k]?.version))) {
        useToastStore.getState().addToast(en ? 'Updates available in Settings → Updates' : '发现新版本，可在「设置 → 版本更新」中更新', 'info');
      }
    } catch (e) {
      set({ error: String(e), catalog: undefined });
    } finally { set({ phase: undefined }); }
  },
  async install(component) {
    const { phase, catalog, installed } = get();
    const version = catalog?.[component]?.version;
    const key = getMasterKey();
    if (phase || !key || !installed || !version || catalog?.[component]?.blocked || !isUpgrade(installed[component], version)
      || (component === 'browser' && installed.browserError)) return;
    set({ updating: component, phase: 'download', error: undefined, browserResult: undefined });
    try {
      await invoke('prepare_update', { component, version });
      if (key !== getMasterKey()) throw 'locked';
      if (component === 'desktop') {
        set({ phase: 'backup' });
        const before = getVaultChangeMarker();
        if (!await createBackup('update')) throw 'backup';
        await checkpointDatabase();
        if (before !== getVaultChangeMarker()) throw 'changed';
      }
      if (key !== getMasterKey()) throw 'locked';
      set({ phase: 'install' });
      await invoke('install_update', { component, version });
      if (component === 'browser') {
        await get().local();
        set({ browserResult: installed.browser ? 'updated' : 'installed' });
        if (catalog?.desktop?.blocked || (catalog?.browser?.latest && catalog.browser.latest !== version)
            || (catalog?.desktop?.latest && catalog.desktop.latest !== catalog.desktop.version)) {
          try { set({ catalog: await invoke<Catalog>('check_updates', { force: true }), checkedAt: Date.now() }); }
          catch (e) { set({ catalog: undefined, error: String(e) }); }
        }
      }
    } catch (e) {
      await invoke('discard_update').catch(() => {});
      set({ error: String(e), failedComponent: component });
    } finally { set({ updating: undefined, phase: undefined }); }
  },
}));

let started = false;
export function checkAfterUnlock(en: boolean) {
  if (started) return;
  started = true;
  const failure = sessionStorage.getItem('fallvault:updateFailure');
  if (failure) {
    sessionStorage.removeItem('fallvault:updateFailure');
    useToastStore.getState().addToast(en ? 'Update failed. Check the installed version in Settings.' : '更新未完成，请在设置中检查当前版本', 'error');
  }
  if (useUpdates.getState().automatic) void useUpdates.getState().check(true, en);
}
