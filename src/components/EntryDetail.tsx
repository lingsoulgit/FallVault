import { useState, useEffect, useMemo } from 'react';
import { Lock, Star, ExternalLink, Copy, Eye, EyeOff, Edit2, Trash2, Paperclip, X, Wand2, Folder, ChevronDown, Check } from 'lucide-react';
import { SpaceBadge } from './SpaceBadge';
import { folderPath } from '@/lib/spaces';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { getEntryTags, moveEntryToTrash } from '@/lib/db';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { recoverEntryIcon } from '@/lib/iconStore';
import { getEntryIconUrl } from '@/lib/entryIcon';
import { getShareableOtpAuthUri, getTotpPeriod, getTotpWithRemaining } from '@/lib/totp';
import type { Entry } from '@/types';
import { setFillTarget } from '@/lib/autofill';
import { readSites } from '@/lib/browserSites';
import { openExternalWebsite } from '@/lib/openExternal';
import { TotpQrTools } from '@/components/TotpQrTools';
import { startWindowDragFromBackdrop } from '@/lib/windowDrag';


export function EntryDetail() {
  const {
    entries, folders, selectedEntryId, isDetailOpen, setDetailOpen,
    setEditingEntry, setNewEntryPrefill, setIsEntryModalOpen, setConfirmDialog, toggleEntryFavorite, refreshAll,
  } = useAppStore();
  const { addToast } = useToastStore();
  const isEn = useAppStore((s) => s.settings.language === 'en');

  const entry: Entry | undefined = entries.find((e) => e.id === selectedEntryId);

  const [showPassword, setShowPassword] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [iconError, setIconError] = useState(false);
  useEffect(() => setIconError(false), [entry?.icon, entry?.website, entry?.icon_file, entry?.icon_revision]);
  const [totp, setTotp] = useState<{ code: string; remaining: number; period: number } | null>(null);

  // 打开时重置显示状态
  useEffect(() => {
    if (isDetailOpen) {
      setShowPassword(false);
      setCopied(null);
    }
  }, [isDetailOpen, selectedEntryId]);

  // TOTP 刷新：每秒按真实时间计算剩余秒数，并尊重 URI 中的自定义周期。
  useEffect(() => {
    if (!isDetailOpen || !entry?.totp_secret) {
      setTotp(null);
      return;
    }
    let cancelled = false;
    let lastCounter = -1;
    const periodSeconds = getTotpPeriod(entry.totp_secret);
    const tick = () => {
      const now = Math.floor(Date.now() / 1000);
      const counter = Math.floor(now / periodSeconds);
      const remaining = periodSeconds - (now % periodSeconds);
      if (counter !== lastCounter) {
        lastCounter = counter;
        getTotpWithRemaining(entry.totp_secret!).then((v) => {
          if (!cancelled) setTotp({ ...v, period: periodSeconds });
        }).catch(() => {});
      } else if (!cancelled) {
        setTotp((p) => (p ? { ...p, remaining } : p));
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => { cancelled = true; clearInterval(t); };
  }, [isDetailOpen, entry?.totp_secret]);

  if (!isDetailOpen || !entry) return null;

  const hasCustomIcon = entry.icon && entry.icon !== 'Lock' && entry.icon !== '';
  const customIconUrl = getEntryIconUrl(entry.icon, entry.website, entry.icon_file, entry.icon_revision);

  const handleCopy = async (text: string, field: string) => {
    try {
      await writeText(text);
    } catch {
      addToast(isEn ? 'Unable to copy' : '复制失败', 'error');
      return;
    }
    setCopied(field);
    addToast(
      field === 'password' ? (isEn ? 'Password copied' : '密码已复制')
        : field === 'totp' ? (isEn ? 'Code copied' : '验证码已复制')
          : (field === 'website' || field.startsWith('website:')) ? (isEn ? 'Website copied' : '网站已复制')
          : (isEn ? 'Username copied' : '账号已复制'), 'success');
    if (field === 'username' || field === 'password') {
      setFillTarget({ username: entry.username || '', password: entry.password || '' });
    }
    setTimeout(() => setCopied(null), 2000);
  };

  const handleToggleFavorite = async () => {
    try {
      const isFavorite = await toggleEntryFavorite(entry.id);
      if (isFavorite !== undefined) {
        addToast(isFavorite ? (isEn ? 'Favorited' : '已添加到收藏夹') : (isEn ? 'Unfavorited' : '已取消收藏'), 'success');
      }
    } catch {
      addToast(isEn ? 'Unable to update favorite. Please try again.' : '收藏操作失败，请重试', 'error');
    }
  };

  const handleDelete = () => {
    setConfirmDialog({
      open: true,
      title: isEn ? 'Move to Trash' : '移入回收站',
      message: isEn
        ? `Move "${entry.title}" to Trash? You can restore it later.`
        : `确定要将 "${entry.title}" 移入回收站吗？之后可以在回收站中恢复。`,
      confirmText: isEn ? 'Move to Trash' : '移入回收站',
      onConfirm: async () => {
        await moveEntryToTrash(entry.id);
        await refreshAll();
        addToast(isEn ? 'Moved to Trash' : '已移入回收站', 'success');
        setDetailOpen(false);
        setConfirmDialog({ open: false });
      },
      onCancel: () => setConfirmDialog({ open: false }),
    });
  };

  const handleEdit = () => {
    setFillTarget({ username: entry.username || '', password: entry.password || '' });
    setEditingEntry(entry);
    setIsEntryModalOpen(true);
    setDetailOpen(false);
  };

  const handleDuplicate = async () => {
    if (entry.decryptErrors?.includes('custom_fields')) {
      addToast(isEn ? 'Custom field names are unreadable and cannot be duplicated safely' : '自定义字段名称无法解密，无法安全复制新增', 'warning');
      return;
    }

    try {
      const tagIds = await getEntryTags(entry.id);
      setNewEntryPrefill({
        entry: {
          title: entry.title,
          website: entry.website,
          browser_sites: entry.browser_sites,
          icon: entry.icon || '',
          icon_file: entry.icon_file || '',
          domain: entry.domain || '',
          space_id: entry.space_id,
          folder_id: entry.folder_id,
          is_favorite: entry.is_favorite,
          customFields: entry.customFields?.map((field) => ({ key: field.key, value: '' })) || [],
        },
        tagIds,
      });
      setEditingEntry(null);
      setIsEntryModalOpen(true);
      setDetailOpen(false);
    } catch (error) {
      console.error('Duplicate entry preparation failed:', error);
      addToast(isEn ? 'Unable to prepare a duplicate' : '复制新增准备失败，请重试', 'error');
    }
  };

  const handleAutofill = () => {
    setFillTarget({ username: entry.username || '', password: entry.password || '' });
    setDetailOpen(false);
    addToast(isEn ? 'Fill target set — press the hotkey in your browser' : '已设为待填：去浏览器按热键即可填充', 'success');
  };

  const handleOpenWebsite = async (website: string) => {
    try {
      await openExternalWebsite(website);
    } catch {
      addToast(isEn ? 'Unable to open website' : '无法打开网站链接', 'error');
    }
  };

  const folderName = (entry.folder_id && folderPath(folders, entry.folder_id)) || entry.folder_name || (isEn ? 'Uncategorized' : '未分类');
  const tagNames = entry.tag_names ? entry.tag_names.split(',') : [];
  const tagColors = entry.tag_colors ? entry.tag_colors.split(',') : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(8,8,16,0.66)', backdropFilter: 'blur(6px)' }}
      onMouseDown={startWindowDragFromBackdrop}
    >
      <div
        className="rune-panel relative w-full max-w-[560px] max-h-[88vh] overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 关闭 */}
        <button
          onClick={() => setDetailOpen(false)}
          className="absolute top-4 right-4 text-[var(--moon-dim)] hover:text-[var(--moon)] p-1.5 rounded-lg hover:bg-[rgba(210,210,220,0.08)] transition-all"
        >
          <X size={18} />
        </button>

        {/* 头部 */}
        <div className="flex items-center gap-3.5 pr-8">
          <div className="w-14 h-14 rounded-2xl flex items-center justify-center flex-shrink-0 overflow-hidden"
            style={{ background: hasCustomIcon ? 'transparent' : 'var(--mint-dim)', boxShadow: '0 0 16px rgba(210,210,220,0.18)' }}>
            {customIconUrl && !iconError ? (
              <img src={customIconUrl} alt="" className="w-full h-full object-cover" onError={() => { setIconError(true);void recoverEntryIcon(entry.id).catch(console.warn); }} />
            ) : (
              <Lock size={22} style={{ color: 'var(--mint)' }} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-bold text-[var(--moon)] text-lg leading-tight truncate">{entry.title}</h2>
            {entry.website && (
              <div className="group mt-1 flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleOpenWebsite(entry.website)}
                  className="flex min-w-0 items-center gap-1 text-[12px] font-medium text-[var(--moon-dim)] transition-colors hover:text-[var(--mint)]"
                  title={isEn ? 'Open website in browser' : '在浏览器中打开网站'}
                >
                  <span className="truncate">{entry.website}</span>
                  <ExternalLink size={10} className="shrink-0" />
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy(entry.website, 'website')}
                  className={`shrink-0 rounded p-1 transition-all ${copied === 'website' ? 'opacity-100 text-[var(--mint)]' : 'opacity-0 text-[var(--moon-dim)] group-hover:opacity-100 hover:text-[var(--mint)]'}`}
                  title={isEn ? 'Copy website' : '复制网站'}
                  aria-label={isEn ? 'Copy website' : '复制网站'}
                >
                  <Copy size={11} />
                </button>
              </div>
            )}
          </div>
          <button onClick={handleToggleFavorite}
            className={`transition-all p-1.5 rounded-lg ${entry.is_favorite ? 'text-[var(--mint)]' : 'text-[var(--moon-dim)] hover:text-[var(--moon)]'}`}>
            <Star size={20} fill={entry.is_favorite ? 'currentColor' : 'none'} />
          </button>
        </div>

        <LinkedSites key={entry.id} raw={entry.browser_sites} isEn={isEn}
          copied={copied} onCopy={handleCopy} onOpen={handleOpenWebsite} />

        {/* 主字段 */}
        <div className="mt-5 space-y-3">
          <FieldRow
            label={isEn ? 'Username' : '账号'} value={entry.username}
            revealed showCopy copied={copied === 'username'}
            onCopy={() => handleCopy(entry.username, 'username')}
          />
          <FieldRow
            label={isEn ? 'Password' : '密码'} value={entry.password}
            revealed={showPassword}
            onToggleReveal={() => setShowPassword((v) => !v)}
            showCopy copied={copied === 'password'}
            onCopy={() => handleCopy(entry.password || '', 'password')}
          />
        </div>

        {/* TOTP */}
        {entry.totp_secret && totp && (
          <div className="mt-3 flex items-center gap-2 group">
            <span className="text-[11px] text-[var(--moon-dim)] w-12 font-semibold uppercase tracking-wider">2FA</span>
            <code className="flex-1 text-base font-mono tracking-[0.3em]" style={{ color: 'var(--mint)' }}>{totp.code}</code>
            <div className="relative w-10 h-1.5 rounded-full overflow-hidden" style={{ background: 'rgba(192,200,216,0.15)' }}>
              <div className="absolute left-0 top-0 bottom-0 rounded-full transition-all duration-1000 ease-linear"
                style={{ width: `${Math.min(100, (totp.remaining / totp.period) * 100)}%`, background: totp.remaining <= 5 ? 'var(--danger,#D47070)' : 'var(--mint)' }} />
            </div>
            <span className="w-7 text-right text-[11px] font-mono" style={{ color: totp.remaining <= 5 ? 'var(--danger,#D47070)' : 'var(--moon-dim)' }}>
              {totp.remaining}s
            </span>
            <TotpQrTools
              isEn={isEn}
              shareOnly
              shareValue={getShareableOtpAuthUri(entry.totp_secret, entry.title || 'FallVault')}
              shareLabel={entry.title || 'FallVault'}
            />
            <button onClick={() => handleCopy(totp.code, 'totp')} className="text-[var(--moon-dim)] hover:text-[var(--mint)] p-1" title={isEn ? 'Copy code' : '复制验证码'}>
              <Copy size={14} />
            </button>
          </div>
        )}

        {/* 自定义字段（全部） */}
        {entry.customFields && entry.customFields.length > 0 && (
          <div className="mt-4 space-y-2.5">
            <div className="text-[11px] text-[var(--moon-dim)] font-semibold uppercase tracking-wider">{isEn ? 'Custom Fields' : '自定义字段'}</div>
            {entry.customFields.map((f, i) => {
              const value = f.hidden
                ? (showPassword ? f.value : '•'.repeat(Math.min((f.value?.length || 8), 24)))
                : f.value;
              const fieldId = `cf${i}`;
              const isCopied = copied === fieldId;

              return (
                <div key={i} className="group flex min-w-0 items-center gap-2">
                  <span className="w-[38%] max-w-[180px] shrink-0 break-words text-[11px] font-semibold normal-case leading-tight tracking-normal text-[var(--moon-dim)]">
                    {f.key}
                  </span>
                  <code className="min-w-0 flex-1 truncate break-all text-[13px] font-mono font-semibold text-[var(--moon)]">
                    {value}
                  </code>
                  <button
                    type="button"
                    onClick={() => handleCopy(f.value || '', fieldId)}
                    className={`shrink-0 p-1 transition-opacity ${isCopied ? 'text-[var(--mint)] opacity-100' : 'text-[var(--moon-dim)] opacity-60 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--mint)]'}`}
                    title={isEn ? 'Copy value' : '复制字段值'}
                    aria-label={isEn ? 'Copy value' : '复制字段值'}
                  >
                    <Copy size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* 备注 */}
        {entry.notes && (
          <div className="mt-4">
            <div className="text-[11px] text-[var(--moon-dim)] font-semibold uppercase tracking-wider mb-1.5">{isEn ? 'Notes' : '备注'}</div>
            <div className="text-[13px] text-[var(--moon)] whitespace-pre-wrap leading-relaxed bg-[rgba(18,18,30,0.5)] rounded-xl p-3 border border-[rgba(192,200,216,0.08)]">
              {entry.notes}
            </div>
          </div>
        )}

        {/* 分类和标签 */}
        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          <SpaceBadge id={entry.space_id} className="self-stretch border border-[color:color-mix(in_srgb,currentColor_15%,transparent)]" />
          <span
            className="flex max-w-full items-center gap-1.5 rounded border border-[rgba(192,200,216,0.15)] bg-[rgba(192,200,216,0.06)] px-2.5 py-1 text-[11px] font-medium text-[var(--moon-dim)]"
            title={`${isEn ? 'Folder' : '文件夹'}：${folderName}`}
          >
            <Folder size={12} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-all">{folderName}</span>
          </span>
          {tagNames.map((name: string, i: number) => (
            <span key={i} className="text-[11px] px-2.5 py-1 rounded-full font-medium"
              style={{ backgroundColor: `${tagColors[i]}18`, color: tagColors[i] || 'var(--moon-dim)', border: `1px solid ${tagColors[i] ? `${tagColors[i]}25` : 'rgba(192,200,216,0.1)'}` }}>
              {name}
            </span>
          ))}
        </div>

        {/* 附件 */}
        {Number(entry.attach_count) > 0 && (
          <div className="flex items-center gap-2 mt-4 text-[12px] text-[var(--moon-dim)]">
            <Paperclip size={14} />
            {isEn ? `${entry.attach_count} attachment(s)` : `${entry.attach_count} 个附件`}
          </div>
        )}

        {/* 底部操作 */}
        <div className="flex items-center gap-2 mt-6 pt-4 border-t border-[rgba(192,200,216,0.08)]">
          <button onClick={handleAutofill}
            className="flex items-center gap-2 text-sm font-semibold px-4 py-2.5 rounded-xl bg-[var(--mint)] text-[#0d0d18] hover:brightness-110 transition-all">
            <Wand2 size={15} /> {isEn ? 'Auto-fill' : '自动填充'}
          </button>
          <button onClick={handleEdit}
            className="flex items-center gap-2 text-sm font-semibold px-4 py-2.5 rounded-xl bg-[rgba(210,210,220,0.1)] text-[var(--moon)] hover:bg-[rgba(210,210,220,0.18)] transition-all">
            <Edit2 size={15} /> {isEn ? 'Edit' : '编辑'}
          </button>
          <button onClick={handleDuplicate}
            className="flex items-center gap-2 text-sm font-semibold px-4 py-2.5 rounded-xl bg-[rgba(210,210,220,0.1)] text-[var(--moon)] hover:bg-[rgba(210,210,220,0.18)] transition-all">
            <Copy size={15} /> {isEn ? 'Duplicate' : '复制新增'}
          </button>
          <button onClick={handleDelete}
            className="flex items-center gap-2 text-sm font-semibold px-4 py-2.5 rounded-xl text-[var(--danger)] hover:bg-[rgba(212,112,112,0.12)] transition-all ml-auto">
            <Trash2 size={15} /> {isEn ? 'Delete' : '删除'}
          </button>
        </div>
      </div>
    </div>
  );
}

function LinkedSites({ raw, isEn, copied, onCopy, onOpen }: {
  raw?: string;
  isEn: boolean;
  copied: string | null;
  onCopy: (text: string, field: string) => void;
  onOpen: (website: string) => void;
}) {
  const groups = useMemo(() => {
    try {
      const sites = readSites(raw);
      return {
        links: sites.filter(site => site.startsWith('https://')),
        rules: sites.filter(site => !site.startsWith('https://')),
      };
    } catch {
      return null;
    }
  }, [raw]);

  if (!groups) return <p className="mt-3 text-xs text-red-300">{isEn ? 'Unable to read linked sites and rules' : '无法读取关联网址与规则'}</p>;
  const { links, rules } = groups;
  if (!links.length && !rules.length) return null;

  return (
    <details className="group mt-3 rounded-xl border border-[var(--glass-border)] bg-black/10 text-[var(--moon)]">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium hover:text-[var(--mint)] [&::-webkit-details-marker]:hidden">
        {links.length > 0 && <span>{isEn ? 'Linked sites' : '关联网址'} <b className="text-[var(--mint)]">{links.length}</b></span>}
        {links.length > 0 && rules.length > 0 && <span aria-hidden="true" className="opacity-70">·</span>}
        {rules.length > 0 && <span>{isEn ? 'Matching rules' : '匹配规则'} <b className="text-[var(--mint)]">{rules.length}</b></span>}
        <ChevronDown size={15} className="ml-auto opacity-80 transition-transform group-open:rotate-180" />
      </summary>
      <div className="max-h-48 overflow-y-auto px-3 pb-2 text-[13px]">
        {links.length > 0 && (
          <ul aria-label={isEn ? 'Linked sites' : '关联网址'}>
            {links.map(url => {
              const field = `website:${url}`;
              return (
                <li key={url} className="flex items-center gap-2 py-0.5">
                  <button type="button" onClick={() => onOpen(url)} title={isEn ? 'Open in browser' : '在浏览器中打开'}
                    className="flex min-w-0 items-center gap-1.5 text-left hover:text-[var(--mint)]">
                    <bdi dir="ltr" className="break-all">{url}</bdi>
                    <ExternalLink size={11} className="shrink-0 opacity-75" />
                  </button>
                  <button type="button" onClick={() => onCopy(url, field)} title={isEn ? 'Copy website' : '复制网站'}
                    aria-label={`${isEn ? 'Copy website' : '复制网站'} ${url}`}
                    className="ml-auto shrink-0 rounded p-1.5 hover:text-[var(--mint)]">
                    {copied === field ? <Check size={14} className="text-[var(--mint)]" /> : <Copy size={14} className="opacity-80" />}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {rules.length > 0 && (
          <ul aria-label={isEn ? 'Matching rules' : '匹配规则'}
            className={`flex flex-wrap gap-1.5 py-1 ${links.length ? 'mt-1 border-t border-[var(--glass-border)] pt-2' : ''}`}>
            {rules.map(rule => (
              <li key={rule} className="max-w-full break-all rounded-md bg-white/[0.07] px-2 py-1 font-mono text-xs">{rule}</li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

// 详情页字段行：标签 + 值 + 显示/复制
function FieldRow({ label, value, revealed, onToggleReveal, showCopy, copied, onCopy }: {
  label: string; value: string; revealed?: boolean; onToggleReveal?: () => void;
  showCopy?: boolean; copied?: boolean; onCopy?: () => void;
}) {
  return (
    <div className="flex items-center gap-2 group">
      <span className="text-[11px] text-[var(--moon-dim)] w-12 font-semibold uppercase tracking-wider flex-shrink-0">{label}</span>
      <code className="flex-1 text-[14px] text-[var(--moon)] truncate font-mono font-semibold break-all">{revealed ? value : '•'.repeat(Math.min((value?.length || 8), 24))}</code>
      <div className="flex items-center gap-1 opacity-60 group-hover:opacity-100 transition-opacity">
        {onToggleReveal && (
          <button onClick={onToggleReveal} className="text-[var(--moon-dim)] hover:text-[var(--moon)] p-1">
            {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        )}
        {showCopy && onCopy && (
          <button onClick={onCopy} className="text-[var(--moon-dim)] hover:text-[var(--mint)] p-1" title="复制">
            <Copy size={14} />
          </button>
        )}
        {copied && <span className="text-[10px] text-[var(--mint)]">{copied}</span>}
      </div>
    </div>
  );
}
