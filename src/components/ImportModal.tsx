import { useEffect, useMemo, useState } from 'react';
import { X, Upload, FileSpreadsheet, AlertTriangle } from 'lucide-react';
import { useToastStore } from '@/stores/toastStore';
import {
  countImportDuplicates, defaultImportTargets, folderParts, importEntries, parseImportFile,
  type ConflictMode, type ParsedRow,
} from '@/lib/importEntries';
import { MAX_FOLDER_DEPTH } from '@/lib/spaces';
import { open } from '@tauri-apps/plugin-dialog';
import { useAppStore } from '@/stores/appStore';
import { startWindowDragFromBackdrop } from '@/lib/windowDrag';

interface ImportModalProps {
  onClose: () => void;
  onImported: () => void;
}

export function ImportModal({ onClose, onImported }: ImportModalProps) {
  const { settings, spaces, selectedSpaceId } = useAppStore();
  const { addToast } = useToastStore();
  const isEn = settings.language === 'en';

  const [rows, setRows] = useState<ParsedRow[] | null>(null);
  const [fileName, setFileName] = useState('');
  const [targets, setTargets] = useState(new Map<string, number>());
  const [duplicates, setDuplicates] = useState<number | null>(null);
  const [mode, setMode] = useState<ConflictMode>('all_skip');
  const [importing, setImporting] = useState(false);

  const selected = useMemo(() => (rows ?? []).filter((row) => targets.get(row.space || '') !== -1), [rows, targets]);
  const missingTarget = [...targets.values()].some((id) => id !== -1 && !spaces.some((space) => space.id === id));
  const tooDeep = selected.some((row) => folderParts(row.folder).length > MAX_FOLDER_DEPTH);
  const ready = selected.length > 0 && !missingTarget && !tooDeep;

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    countImportDuplicates(selected, targets).then((count) => {
      if (!cancelled) setDuplicates(count);
    }).catch(() => {
      if (!cancelled) addToast(isEn ? 'Duplicate check failed' : '检查重复账号失败', 'error');
    });
    return () => { cancelled = true; };
  }, [ready, selected, targets, addToast, isEn]);

  const changeTargets = (next: Map<string, number>) => {
    setDuplicates(null);
    setMode('all_skip');
    setTargets(next);
  };

  const pickFile = async () => {
    const file = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: isEn ? 'Import files' : '支持的文件', extensions: ['xlsx', 'xls', 'csv', 'txt', 'json'] },
      ],
    });
    if (!file || typeof file !== 'string') return;
    setFileName(file.split(/[\\/]/).pop() || file);
    try {
      setRows(null);
      const parsed = await parseImportFile(file);
      if (parsed.length === 0) {
        addToast(isEn ? 'No valid entries found in file' : '文件中没有识别到有效账号', 'warning');
        return;
      }
      changeTargets(defaultImportTargets(parsed, spaces, selectedSpaceId));
      setRows(parsed);
    } catch (e) {
      console.error('parse import failed', e);
      addToast(isEn ? 'Failed to parse file' : '解析文件失败', 'error');
    }
  };

  const doImport = async () => {
    if (!ready || duplicates === null || importing) return;
    setImporting(true);
    try {
      const result = await importEntries(selected, mode, targets);
      addToast(
        isEn
          ? `Imported ${result.imported}${result.skipped ? `, skipped ${result.skipped}` : ''}`
          : `已导入 ${result.imported} 条${result.skipped ? `，跳过 ${result.skipped} 条` : ''}`,
        result.errors.length === 0 ? 'success' : 'warning'
      );
      if (result.errors.length) {
        addToast(isEn ? `Failed to import ${result.errors.length} entries` : `${result.errors.length} 条导入失败`, 'error');
      }
      onImported();
      onClose();
    } catch (e) {
      console.error('import failed', e);
      addToast(isEn ? 'Import failed' : '导入失败', 'error');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-6"
      style={{ background: 'rgba(8,8,16,0.6)', backdropFilter: 'blur(4px)' }}
      onMouseDown={startWindowDragFromBackdrop}
    >
      <div
        className="glass-card w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-3xl p-6"
        style={{
          background: 'var(--glass-bg)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
          border: '1px solid var(--glass-border, rgba(255,245,245,0.4))',
          boxShadow: '0 20px 60px rgba(0,0,0,0.4)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-5">
          <h3 className="text-base font-semibold text-[var(--moon)] flex items-center gap-2">
            <Upload size={16} style={{ color: 'var(--mint)' }} />
            {isEn ? 'Import Entries' : '导入账号'}
          </h3>
          <button disabled={importing} onClick={onClose} className="text-[var(--moon-faint)] hover:text-[var(--moon)]">
            <X size={16} />
          </button>
        </div>

        {/* 选择文件 */}
        {!rows && (
          <>
            <button
              onClick={pickFile}
              className="w-full py-8 rounded-2xl border-2 border-dashed border-[rgba(192,200,216,0.3)] hover:border-[var(--mint)] transition-all flex flex-col items-center gap-3 text-[var(--moon-dim)] hover:text-[var(--mint)]"
            >
              <FileSpreadsheet size={32} style={{ color: 'var(--mint)' }} />
              <span className="text-sm">{isEn ? 'Choose xlsx / csv / txt / json file' : '选择 xlsx / csv / txt / json 文件'}</span>
              <span className="text-[11px] text-[var(--moon-faint)]">
                {isEn ? 'Auto-detects columns by header' : '自动识别表头对应字段'}
              </span>
            </button>
            {fileName && <p className="mt-2 text-xs text-[var(--moon-dim)] truncate">📄 {fileName}</p>}
            <div className="flex justify-end mt-4">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onClose(); }}
                className="px-4 py-2 rounded-xl text-sm bg-[rgba(192,200,216,0.08)] text-[var(--moon-dim)] hover:bg-[rgba(192,200,216,0.15)] transition-all"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
            </div>
          </>
        )}

        {/* 解析预览 */}
        {rows && (
          <>
            <div className="flex items-center justify-between text-xs text-[var(--moon-dim)] mb-3">
              <span>📄 {fileName}</span>
              <span className="text-[var(--mint)]">{isEn ? `${rows.length} entries` : `${rows.length} 条`}</span>
            </div>

            <div className="mb-3 space-y-2 max-h-36 overflow-y-auto">
              {[...targets].map(([source, target]) => (
                <label key={source} className="flex items-center gap-3 text-xs text-[var(--moon-dim)]">
                  <span className="flex-1 truncate" title={source}>
                    {source ? source + ' →' : (isEn ? 'Import into' : '导入到')}
                  </span>
                  <select
                    className="rune-input w-3/5 px-3 py-2"
                    disabled={importing}
                    value={target}
                    onChange={(e) => changeTargets(new Map(targets).set(source, Number(e.target.value)))}
                  >
                    <option value={0} disabled>{isEn ? 'Choose destination' : '选择目标空间'}</option>
                    {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
                    {targets.size > 1 && <option value={-1}>{isEn ? 'Skip this space' : '跳过此空间'}</option>}
                  </select>
                </label>
              ))}
            </div>
            {tooDeep && (
              <p className="mb-3 text-xs text-[var(--warning)]">
                {isEn ? 'Folder paths can have up to 3 levels. Edit the file or skip that space.' : '文件夹路径最多三级，请修改文件或跳过对应空间。'}
              </p>
            )}

            <div
              className="max-h-60 overflow-y-auto rounded-xl border border-[rgba(192,200,216,0.12)]"
            >
              <table className="w-full text-xs">
                <thead className="sticky top-0" style={{ background: 'rgba(18,18,30,0.9)' }}>
                  <tr>
                    <th className="px-3 py-2 text-left text-[var(--moon-faint)]">#</th>
                    <th className="px-3 py-2 text-left text-[var(--moon-faint)]">{isEn ? 'Title' : '标题'}</th>
                    <th className="px-3 py-2 text-left text-[var(--moon-faint)]">{isEn ? 'Username' : '账号'}</th>
                    <th className="px-3 py-2 text-left text-[var(--moon-faint)]">{isEn ? 'Website' : '网站'}</th>
                    <th className="px-3 py-2 text-left text-[var(--moon-faint)]">{isEn ? 'Folder' : '文件夹'}</th>
                    {targets.size > 1 && <th className="px-3 py-2 text-left text-[var(--moon-faint)]">{isEn ? 'Source' : '来源空间'}</th>}
                  </tr>
                </thead>
                <tbody>
                  {selected.slice(0, 50).map((r, i) => (
                    <tr key={i} className="border-t border-[rgba(192,200,216,0.06)]">
                      <td className="px-3 py-1.5 text-[var(--moon-faint)]">{i + 1}</td>
                      <td className="px-3 py-1.5 text-[var(--moon)] truncate max-w-28">{r.title || '—'}</td>
                      <td className="px-3 py-1.5 text-[var(--moon)] truncate max-w-28">{r.username || '—'}</td>
                      <td className="px-3 py-1.5 text-[var(--moon-faint)] truncate max-w-32">{r.website || '—'}</td>
                      <td className="px-3 py-1.5 text-[var(--moon-dim)]" title={r.folder}>{r.folder || '—'}</td>
                      {targets.size > 1 && <td className="px-3 py-1.5 text-[var(--moon-dim)]">{r.space || '—'}</td>}
                    </tr>
                  ))}
                  {selected.length > 50 && (
                    <tr><td colSpan={targets.size > 1 ? 6 : 5} className="px-3 py-2 text-center text-[var(--moon-faint)]">
                      {isEn ? `... and ${selected.length - 50} more` : `... 还有 ${selected.length - 50} 条`}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* 重复处理 */}
            {ready && duplicates !== null && duplicates > 0 && (
              <div className="mt-4 p-3 rounded-xl" style={{ background: 'rgba(212,112,112,0.08)' }}>
                <div className="flex items-center gap-2 text-xs font-semibold mb-2" style={{ color: '#D47070' }}>
                  <AlertTriangle size={13} />
                  {isEn ? `${duplicates} duplicates found` : `发现 ${duplicates} 条重复账号`}
                </div>
                <div className="flex gap-2">
                  {([
                    ['all_skip', isEn ? 'Skip all' : '全部跳过'],
                    ['all_replace', isEn ? 'Replace all' : '全部覆盖'],
                    ['all_both', isEn ? 'Keep both' : '两者都保留'],
                  ] as [ConflictMode, string][]).map(([v, label]) => (
                    <button
                      key={v}
                      disabled={importing}
                      onClick={() => setMode(v)}
                      className={`flex-1 text-[11px] px-2 py-1.5 rounded-lg border transition-all ${
                        mode === v
                          ? 'border-[var(--mint)] text-[var(--mint)] bg-[rgba(125,211,192,0.1)]'
                          : 'border-[rgba(192,200,216,0.15)] text-[var(--moon-dim)] hover:border-[rgba(192,200,216,0.3)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex gap-2 mt-5">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onClose(); }}
                disabled={importing}
                className="px-4 py-2.5 rounded-xl text-sm bg-[rgba(212,112,112,0.1)] text-[#D47070] hover:bg-[rgba(212,112,112,0.2)] transition-all disabled:opacity-40"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                onClick={() => setRows(null)}
                disabled={importing}
                className="flex-1 px-4 py-2.5 rounded-xl text-sm bg-[rgba(192,200,216,0.08)] text-[var(--moon-dim)] hover:bg-[rgba(192,200,216,0.15)] transition-all disabled:opacity-40"
              >
                {isEn ? 'Back' : '重新选择'}
              </button>
              <button
                onClick={doImport}
                disabled={importing || !ready || duplicates === null}
                className="flex-1 px-4 py-2.5 rounded-xl font-semibold text-sm transition-all disabled:opacity-40"
                style={{ background: 'rgba(125,211,192,0.2)', color: 'var(--mint)' }}
              >
                {importing ? (isEn ? 'Importing...' : '导入中…') : (isEn ? `Import ${selected.length}` : `导入 ${selected.length} 条`)}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
