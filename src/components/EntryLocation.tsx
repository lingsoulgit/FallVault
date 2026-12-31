import { useAppStore } from '@/stores/appStore';
import { FolderTreeSelect } from './FolderTreeSelect';

export interface LocationSelection {
  spaceId: number;
  folderId: number | null;
  tagIds: number[];
}

export function EntryLocation({ value, onChange, addingTags = false }: {
  value: LocationSelection;
  onChange: (next: LocationSelection) => void;
  addingTags?: boolean;
}) {
  const { spaces, folders, tags, settings } = useAppStore();
  const en = settings.language === 'en';
  const { spaceId, folderId, tagIds } = value;
  const available = tags.filter(tag => tag.space_id === spaceId);
  return (
    <>
      <div className="grid grid-cols-[2fr_3fr] gap-3">
        <label className="min-w-0 text-xs text-[var(--moon-faint)]">
          {en ? 'Space' : '所属空间'}
          <select className="rune-input mt-1 w-full px-3 py-2.5 text-sm" value={spaceId}
            onChange={e => onChange({ spaceId: Number(e.target.value), folderId: null, tagIds: [] })}>
            {spaces.map(space => <option key={space.id} value={space.id} className="bg-[#1A1A2E]">{space.name}</option>)}
          </select>
        </label>
        <FolderTreeSelect key={spaceId} folders={folders} spaceId={spaceId} value={folderId} en={en}
          onChange={folderId => onChange({ ...value, folderId })} />
      </div>
      {available.length > 0 && (
        <fieldset>
          <legend className="mb-2 text-xs text-[var(--moon-faint)]">
            {addingTags ? (en ? 'Add tags' : '添加标签') : (en ? 'Tags' : '标签')}
          </legend>
          <div className="flex flex-wrap gap-2">
            {available.map(tag => {
              const checked = tagIds.includes(tag.id);
              return (
                <button key={tag.id} type="button" aria-pressed={checked}
                  onClick={() => onChange({ ...value, tagIds: checked ? tagIds.filter(id => id !== tag.id) : [...tagIds, tag.id] })}
                  className="rounded-full border px-3 py-1.5 text-xs transition-colors"
                  style={{ borderColor: checked ? tag.color : 'var(--glass-border)', color: checked ? tag.color : 'var(--moon-dim)',
                    backgroundColor: checked ? `${tag.color}24` : undefined }}>
                  {tag.name}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}
    </>
  );
}
