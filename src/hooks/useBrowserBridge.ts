import { useLayoutEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { decryptField, getMasterKey, hasGraceSession, isUnlockGraceValid } from '@/lib/crypto';
import { getDb } from '@/lib/db';
import { markVaultChanged } from '@/lib/vaultChange';
import { useAppStore } from '@/stores/appStore';
import { BrowserApprovals, browserRequest } from '@/lib/browserVault';
import type { VaultRequest } from '../../shared/browser';

export function useBrowserBridge(locked: boolean) {
  useLayoutEffect(() => {
    let active = true;
    const approvals = new BrowserApprovals();
    const stop = listen<{ id: number; pairing: string; request: VaultRequest }>('fallvault:browser', async ({ payload }) => {
      if (!active) return;
      const key = getMasterKey();
      const unlocked = () => active && !locked && !!key && key === getMasterKey() &&
        (!hasGraceSession() || isUnlockGraceValid());
      const result = await browserRequest(payload.request, {
        unlocked, approvals, pairing: payload.pairing,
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
