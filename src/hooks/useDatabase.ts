import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { initDatabase } from '@/lib/db';
import { useAppStore } from '@/stores/appStore';
import { initializeIconStore } from '@/lib/iconStore';

export function useDatabase() {
  const [startup, setStartup] = useState<'loading' | 'ready' | 'failed'>('loading');
  const refreshAll = useAppStore((s) => s.refreshAll);
  const selectedSpaceId = useAppStore((s) => s.selectedSpaceId);
  const selectedFolderId = useAppStore((s) => s.selectedFolderId);
  const selectedTagId = useAppStore((s) => s.selectedTagId);
  const searchQuery = useAppStore((s) => s.searchQuery);

  useEffect(() => {
    let mounted = true;
    async function init() {
      await initDatabase();
      const { finishRestoredSettings } = await import('@/lib/snapshotBackup');
      await finishRestoredSettings();
      if (mounted) {
        // The updater waits for database initialization, not the user's password.
        const reason = await invoke<string | null>('update_ready', { success: true });
        if (!mounted) return;
        if (reason) sessionStorage.setItem('fallvault:updateFailure', reason);
        setStartup('ready');
      }
      if (!mounted) return;
      await initializeIconStore().catch((error) => console.warn('Icon initialization deferred:', error));
      if (mounted) {
        await refreshAll().catch(() => {});
      }
    }
    init().catch(async () => {
      if (!mounted) return;
      const restoring = await invoke<string | null>('update_ready', { success: false }).catch(() => false);
      if (mounted && !restoring) setStartup(current => current === 'loading' ? 'failed' : current);
    });
    return () => { mounted = false; };
  }, [refreshAll]);

  // 分类/标签/搜索变化时自动刷新列表
  useEffect(() => {
    refreshAll();
  }, [selectedSpaceId, selectedFolderId, selectedTagId, searchQuery, refreshAll]);
  return startup;
}
