import { useLayoutEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { decryptField, encryptField, metaGet, getMasterKey, hasGraceSession, isUnlockGraceValid } from '@/lib/crypto';
import { filterEntriesByQuery, getDb, getEntryById } from '@/lib/db';
import { getDbPath } from '@/lib/dbPath';
import { getWebsiteDomain } from '@/lib/entryIcon';
import { markVaultChanged } from '@/lib/vaultChange';
import { useAppStore } from '@/stores/appStore';
import { BrowserApprovals, browserRequest } from '@/lib/browserVault';
import type { VaultRequest } from '../../shared/browser';

export function useBrowserBridge(locked: boolean) {
  useLayoutEffect(() => {
    let active = true;
    let sessionKey = getMasterKey();
    let approvals = new BrowserApprovals();
    const stop = listen<{ id: number; pairing: string; request: VaultRequest }>('fallvault:browser', async ({ payload }) => {
      if (!active) return;
      const key = getMasterKey();
      if (sessionKey !== key) {
        sessionKey = key;
        approvals = new BrowserApprovals();
      }
      const unlocked = () => active && !locked && !!key && key === getMasterKey() &&
        (!hasGraceSession() || isUnlockGraceValid());
      const result = await browserRequest(payload.request, {
        unlocked, approvals, pairing: payload.pairing,
        salt: () => metaGet('master_salt'),
        encrypt: value => encryptField(key!, value),
        commit: async (change, salt) => {
          const db = await getDbPath();
          if (!unlocked()) return null;
          if (change.kind === 'update' && useAppStore.getState().editingEntry?.id === change.id) {
            return 'editing';
          }
          const id = await invoke<number | null>('commit_browser_credential', {
            db, salt, change: change.kind === 'create'
              ? { ...change, domain: getWebsiteDomain(change.website) } : change,
          });
          if (!id) return null;
          markVaultChanged();
          // A committed write must not be retried if refreshing the visible row fails.
          if (unlocked()) {
            const entry = await getEntryById(id).catch(() => null);
            if (entry && !entry.deleted_at && unlocked()) useAppStore.setState(state => {
              if (change.kind === 'create') {
                if (state.selectedTagId || (state.selectedFolderId ?? 0) > 0 ||
                    !filterEntriesByQuery([entry], state.searchQuery).length ||
                    state.entries.some(item => item.id === id)) return state;
                return { entries: [entry, ...state.entries] };
              }
              const update = (row: typeof entry) => row.id === id
                ? { ...row, password: entry.password, updated_at: entry.updated_at } : row;
              return { entries: state.entries.map(update), favorites: state.favorites.map(update) };
            });
          }
          return id;
        },
        execute: (sql, params) => getDb().execute(sql, params),
        associated: (id, browser_sites) => {
          markVaultChanged();
          if (!unlocked()) return;
          useAppStore.setState(state => {
            const update = (row: (typeof state.entries)[number]) => row.id === id ? { ...row, browser_sites } : row;
            return { entries: state.entries.map(update), favorites: state.favorites.map(update) };
          });
        },
        select: (sql, params) => getDb().select(sql, params),
        decrypt: value => decryptField(key!, value),
      });
      await invoke('browser_reply', {
        id: payload.id,
        response: payload.request.action === 'probe' || payload.request.action === 'ping' || unlocked()
          ? result
          : { error: 'locked' },
      }).catch(() => {});
    });
    return () => {
      active = false;
      void stop.then(unlisten => unlisten());
    };
  }, [locked]);
}
