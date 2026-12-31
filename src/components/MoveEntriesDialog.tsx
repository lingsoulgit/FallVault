import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderInput } from 'lucide-react';
import { moveEntries } from '@/lib/db';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { EntryLocation, type LocationSelection } from './EntryLocation';
import type { Entry } from '@/types';

export function MoveEntriesDialog({ entries, request, onMoved }: {
  entries: Entry[];
  request: { ids: number[]; spaceId?: number; folderId?: number | null };
  onMoved: () => void;
}) {
  const { settings, closeMoveEntries, refreshAll } = useAppStore();
  const { addToast } = useToastStore();
  const en = settings.language === 'en';
  const [busy, setBusy] = useState(false);
  const ids = new Set(request.ids);
  const moving = entries.filter(entry => ids.has(entry.id));
  const [location, setLocation] = useState<LocationSelection>({
    spaceId: request.spaceId ?? moving[0]?.space_id ?? 1,
    folderId: request.folderId ?? null,
    tagIds: [],
  });
  const crossing = moving.some(entry => entry.space_id !== location.spaceId);

  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (!busy && e.key === 'Escape') closeMoveEntries();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, closeMoveEntries]);

  async function submit() {
    if (busy || !moving.length || moving.length !== ids.size) return;
    setBusy(true);
    try {
      await moveEntries(request.ids, location.spaceId, location.folderId, location.tagIds);
      closeMoveEntries();
      onMoved();
      await refreshAll();
      addToast(en ? 'Accounts moved' : `已移动 ${moving.length} 个账号`, 'success');
    } catch {
      setBusy(false);
      addToast(en ? 'Could not move accounts' : '移动失败，请检查目标空间和文件夹', 'error');
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[100] grid place-items-center bg-black/50 p-6 backdrop-blur-sm"
      onMouseDown={e => { if (e.target === e.currentTarget && !busy) closeMoveEntries(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="move-title"
        className="rune-panel max-h-full w-full max-w-md space-y-5 overflow-auto p-6">
        <h2 id="move-title" className="flex items-center gap-2 font-semibold text-[var(--moon)]">
          <FolderInput size={18} className="shrink-0 text-[var(--mint)]" />
          <span className="truncate">{en ? 'Move' : '移动'} {moving.length === 1 ? moving[0].title : en ? `${moving.length} accounts` : `${moving.length} 个账号`}</span>
        </h2>
        <EntryLocation value={location} onChange={setLocation} addingTags />
        {crossing && <p className="text-xs text-[var(--warning)]">
          {en ? 'Accounts changing spaces lose their previous tags.' : '跨空间移动的账号将移除原空间的标签。'}
        </p>}
        <div className="flex justify-end gap-2 text-sm">
          <button className="rune-btn px-4 py-2" onClick={closeMoveEntries} disabled={busy}>{en ? 'Cancel' : '取消'}</button>
          <button className="rune-btn px-4 py-2 text-[var(--mint)]" onClick={submit}
            disabled={busy || moving.length !== ids.size || !moving.length}>{en ? 'Move' : '移动'}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}
