import { useState, useEffect, useRef } from 'react';
import { DragDropProvider, DragOverlay } from '@dnd-kit/react';
import { isSortable } from '@dnd-kit/react/sortable';
import { X, Save, Star, Eye, EyeOff, History, ImagePlus, Globe, KeyRound, RefreshCw, Plus, GripVertical } from 'lucide-react';
import { EntryLocation, type LocationSelection } from './EntryLocation';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { createEntry, updateEntry, getPasswordHistory, getEntryTags, getAttachments, addAttachment, deleteAttachment } from '@/lib/db';
import { getShareableOtpAuthUri, parseGoogleMigration, parseOtpAuth } from '@/lib/totp';
import { encryptAttachment, decryptAttachment } from '@/lib/crypto';
import { Paperclip, Download, Trash2 } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { readFile } from '@tauri-apps/plugin-fs';
import type { Entry } from '@/types';
import { normalizeSite, maxSites, readSites } from '@/lib/browserSites';
import { httpsOrigin } from '../../shared/browser';
import { getPasswordStrength, generatePassword } from '@/lib/passwordUtils';
import { SpecularButton } from '@/components/SpecularButton';
import { TotpQrTools } from '@/components/TotpQrTools';
import { getAttachmentsDir } from '@/lib/mediaPaths';
import { writeFileBytes, readFileBytes } from '@/lib/rustFs';
import { BUILTIN_TEMPLATES } from '@/lib/templates';
import { encryptedFieldLabel } from '@/lib/entryEncryption';
import { startWindowDragFromBackdrop } from '@/lib/windowDrag';
import { FAVORITES_VIEW_ID, TRASH_VIEW_ID } from '@/lib/constants';
import { SortableRow } from '@/components/SortableRow';
import { WebsiteIconPicker } from '@/components/WebsiteIconPicker';
import { recoverEntryIcon } from '@/lib/iconStore';
import { DOMAIN_INITIAL_ICON, getEntryIconUrl, getWebsiteDomain, getIconRevision } from '@/lib/entryIcon';

export function EntryModal() {
  const {
    editingEntry, setEditingEntry, newEntryPrefill, setNewEntryPrefill,
    setIsEntryModalOpen, refreshAll,
  } = useAppStore();
  const { addToast } = useToastStore();
  const isEn = useAppStore((s) => s.settings?.language === 'en');
  const isEditing = !!editingEntry;

  const [form, setForm] = useState<Partial<Entry>>({
    title: '', username: '', password: '', website: '', notes: '', icon: '', folder_id: null, is_favorite: false,
  });
  const [siteText, setSiteText] = useState('');
  const [sitesEdited, setSitesEdited] = useState(false);
  const [sitesDamaged, setSitesDamaged] = useState(false);
  const drafts = useRef(new Map<number, LocationSelection>());
  const [tagsReady, setTagsReady] = useState(!editingEntry);
  const [selectedTags, setSelectedTags] = useState<number[]>([]);
  const [showPassword, setShowPassword] = useState(false);
  const [passwordHistory, setPasswordHistory] = useState<any[]>([]);
  const [attachments, setAttachments] = useState<any[]>([]);
  const [attachBusy, setAttachBusy] = useState(false);
  const [strength, setStrength] = useState<any>(null);
  const [customIcon, setCustomIcon] = useState<string | null>(null);
  const iconDomain = useRef('');
  const loadedIconCandidates = useRef<{ website: string; images: string[] }>({ website: '', images: [] });
  const [iconPreview, setIconPreview] = useState<{ icon: string; url: string } | null>(null);
  const [customFields, setCustomFields] = useState<{ key: string; value: string; hidden?: boolean }[]>([]);
  const customFieldIds = useRef(new WeakMap<object, string>());
  const nextCustomFieldId = useRef(0);
  const getCustomFieldId = (field: { key: string; value: string; hidden?: boolean }) => {
    let id = customFieldIds.current.get(field);
    if (!id) {
      id = `custom-field-${nextCustomFieldId.current++}`;
      customFieldIds.current.set(field, id);
    }
    return id;
  };
  // 密码生成面板状态
  const [showGenPanel, setShowGenPanel] = useState(false);
  const [genLen, setGenLen] = useState(16);
  const [genUpper, setGenUpper] = useState(true);
  const [genLower, setGenLower] = useState(true);
  const [genNumbers, setGenNumbers] = useState(true);
  const [genSymbols, setGenSymbols] = useState(true);
  const [genExclude, setGenExclude] = useState(true);
  const [totpInfo, setTotpInfo] = useState<{ name?: string; fromMigration: boolean } | null>(null);

  useEffect(() => {
    let active = true;
    drafts.current.clear();
    setSitesEdited(false);
    try {
      setSiteText(readSites((editingEntry ?? newEntryPrefill?.entry)?.browser_sites).join('\n'));
      setSitesDamaged(false);
    } catch {
      setSiteText('');
      setSitesDamaged(true);
    }
    setIconPreview(null);
    loadedIconCandidates.current = { website: '', images: [] };
    iconDomain.current = getWebsiteDomain(editingEntry?.website || newEntryPrefill?.entry.website || '');
    if (editingEntry) {
      setForm({ ...editingEntry });
      setCustomIcon(editingEntry.icon || editingEntry.icon_file || null);
      setCustomFields(editingEntry.customFields && editingEntry.customFields.length ? editingEntry.customFields.map((f) => ({ ...f })) : []);
      loadHistory(editingEntry.id);
      setTagsReady(false);
      getEntryTags(editingEntry.id).then(ids => {
        if (active) { setSelectedTags(ids); setTagsReady(true); }
      }).catch(() => {
        if (active) addToast(isEn ? 'Could not load tags' : '读取标签失败，请重新打开账号', 'error');
      });
      getAttachments(editingEntry.id).then(setAttachments);
    } else {
      setTagsReady(true);
      const { selectedSpaceId, selectedFolderId, selectedTagId } = useAppStore.getState();
      const isRegularFolder = selectedFolderId !== null
        && selectedFolderId !== FAVORITES_VIEW_ID
        && selectedFolderId !== TRASH_VIEW_ID;
      const prefill = newEntryPrefill?.entry;
      setForm({
        title: '', username: '', password: '', website: '', notes: '', icon: '', icon_file: '',
        space_id: selectedSpaceId ?? 1,
        folder_id: newEntryPrefill ? (prefill?.folder_id ?? null) : (isRegularFolder ? selectedFolderId : null),
        is_favorite: newEntryPrefill ? !!prefill?.is_favorite : selectedFolderId === FAVORITES_VIEW_ID,
        ...prefill,
      });
      setCustomIcon(prefill?.icon || prefill?.icon_file || null);
      setCustomFields(prefill?.customFields?.map((field) => ({ ...field })) || []);
      setSelectedTags(newEntryPrefill?.tagIds ?? (selectedTagId !== null ? [selectedTagId] : []));
      setPasswordHistory([]);
      setAttachments([]);
      setStrength(null);
      setTotpInfo(null);
    }
    return () => { active = false; };
  }, [editingEntry]);

  useEffect(() => {
    if (form.password) setStrength(getPasswordStrength(form.password));
    else setStrength(null);
  }, [form.password]);

  async function loadHistory(entryId: number) {
    const history = await getPasswordHistory(entryId);
    setPasswordHistory(history);
  }

  const applyTotpValue = (value: string, fromScanner = false): boolean => {
    const raw = value.trim();
    const lower = raw.toLowerCase();

    if (lower.startsWith('otpauth-migration://')) {
      const list = parseGoogleMigration(raw);
      if (list.length > 0) {
        setForm((prev) => ({ ...prev, totp_secret: list[0].secret }));
        setTotpInfo({ name: list[0].name || list[0].issuer, fromMigration: true });
        if (list.length > 1) {
          addToast(
            isEn
              ? `Imported the first entry "${list[0].name || list[0].issuer || 'Untitled'}"; import the other ${list.length - 1} from Settings → TOTP Migration`
              : `已提取第 1 个「${list[0].name || list[0].issuer || '未命名'}」，其余 ${list.length - 1} 个可在设置→TOTP 批量导入`,
            'info',
          );
        }
        return true;
      }
      if (fromScanner) return false;
    } else if (lower.startsWith('otpauth://')) {
      if (parseOtpAuth(raw)) {
        // 保留完整 URI 中的 algorithm/digits/period 参数，兼容非默认验证码规则。
        setForm((prev) => ({ ...prev, totp_secret: raw }));
        setTotpInfo({ fromMigration: false });
        return true;
      }
      if (fromScanner) return false;
    } else if (fromScanner) {
      // 有些服务的二维码只保存 Base32 密钥；扫码时也允许直接回填这种内容。
      const compactSecret = raw.replace(/[\s=-]/g, '').toUpperCase();
      if (compactSecret.length < 8 || !/^[A-Z2-7]+$/.test(compactSecret)) return false;
      setForm((prev) => ({ ...prev, totp_secret: compactSecret }));
      setTotpInfo({ fromMigration: false });
      return true;
    }

    setForm((prev) => ({ ...prev, totp_secret: raw }));
    setTotpInfo(null);
    return !fromScanner;
  };

  const getTotpShareValue = (): string => {
    return getShareableOtpAuthUri(form.totp_secret || '', form.title?.trim() || 'FallVault');
  };

  const handleUploadIcon = async () => {
    const file = await open({
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    });
    if (!file || typeof file !== 'string') return;

    try {
      const data = await invoke<string>('read_icon_preview', { path: file });
      iconDomain.current = getWebsiteDomain(form.website || '');
      setCustomIcon(data);
      setIconPreview({ icon: data, url: data });
      setForm((prev) => ({ ...prev, icon: data, icon_file: '' }));
    } catch (e) {
      console.error('Icon copy failed:', e);
      addToast('图标保存失败', 'error');
    }
  };

  const handleWebsiteTitle = (requestedWebsite: string, title: string) => {
    if (isEditing) return;
    setForm((prev) => {
      if (prev.title?.trim() || prev.website?.trim() !== requestedWebsite) return prev;
      return { ...prev, title };
    });
  };

  const handleSelectWebsiteIcon = (url: string, previewUrl?: string) => {
    iconDomain.current = getWebsiteDomain(form.website || '');
    setCustomIcon(url);
    setIconPreview(previewUrl && url !== DOMAIN_INITIAL_ICON ? { icon: url, url: previewUrl } : null);
    setForm((prev) => ({ ...prev, icon: url, icon_file: '' }));
  };

  const handleWebsiteChange = (website: string) => {
    loadedIconCandidates.current = { website: website.trim(), images: [] };
    const domain = getWebsiteDomain(website);
    const resetIcon = !!domain && !!iconDomain.current && domain !== iconDomain.current && customIcon !== DOMAIN_INITIAL_ICON;
    if (resetIcon) {
      setCustomIcon(null);
      setIconPreview(null);
      iconDomain.current = '';
    }
    setForm((prev) => ({ ...prev, website, ...(resetIcon ? { icon: '', icon_file: '' } : {}) }));
  };

  const [iconLoadError, setIconLoadError] = useState(false);
  useEffect(() => setIconLoadError(false), [customIcon, form.website, getIconRevision(form.icon_file)]);
  const displayIconUrl = !iconLoadError
    ? (iconPreview?.icon === customIcon ? iconPreview.url : getEntryIconUrl(customIcon, form.website || '', form.icon_file, form.icon_revision))
    : null;

  // ---- 附件：上传（加密存储）/ 下载（解密）/ 删除 ----
  const handleAttachUpload = async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const file = await open({ multiple: false });
    if (!file || typeof file !== 'string') return;
    setAttachBusy(true);
    try {
      const data = await readFile(file);
      const bytes = new Uint8Array(data);
      const { encrypted } = await encryptAttachment(bytes);
      const attDir = await getAttachmentsDir();
      const name = file.split(/[\\/]/).pop() || 'attachment';
      const destName = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.fa`;
      const destPath = `${attDir}\\${destName}`;
      await writeFileBytes(destPath, encrypted);

      let entryId = editingEntry?.id;
      if (!entryId) {
        // 未保存的新账号：暂存状态，保存时写入
        setAttachments((prev) => [...prev, { _pending: true, file_name: name, file_path: destPath, file_size: bytes.length }]);
        addToast('附件已暂存，保存账号后生效', 'success');
        setAttachBusy(false);
        return;
      }
      await addAttachment(entryId, name, destPath, bytes.length);
      setAttachments(await getAttachments(entryId));
      addToast('附件已加密保存', 'success');
    } catch (e) {
      console.error('attach upload failed', e);
      addToast('附件上传失败', 'error');
    } finally {
      setAttachBusy(false);
    }
  };

  const handleAttachDownload = async (att: any) => {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const buf = await readFileBytes(att.file_path);
      const decrypted = await decryptAttachment(new Uint8Array(buf));
      const filePath = await save({
        defaultPath: att.file_name,
        filters: [{ name: 'All files', extensions: ['*'] }],
      });
      if (!filePath) return;
      await writeFileBytes(filePath, decrypted);
      addToast('附件已解密保存', 'success');
    } catch (e) {
      console.error('attach download failed', e);
      addToast('附件下载失败', 'error');
    }
  };

  const handleAttachDelete = async (att: any) => {
    try {
      if (att.id) {
        await deleteAttachment(att.id);
        await refreshAll();
      }
      setAttachments((prev) => prev.filter((a) => a !== att));
      addToast('附件已删除', 'success');
    } catch {
      addToast('删除失败', 'error');
    }
  };

  const handleSave = async () => {
    if (!tagsReady) return;
    if (editingEntry?.decryptErrors?.length) {
      addToast(isEn ? 'Unreadable fields must be recovered before saving.' : '该账号有无法解密的字段，已阻止保存以保留原始数据。', 'warning');
      return;
    }
    if (!form.title?.trim()) {
      addToast('请填写标题', 'warning');
      return;
    }

    const sites = new Set<string>();
    const primary = httpsOrigin(form.website || '');
    for (const [line, raw] of siteText.split('\n').entries()) {
      if (!raw.trim()) continue;
      const site = normalizeSite(raw);
      if (!site) {
        addToast(isEn ? `Invalid HTTPS address or rule on line ${line + 1}` : `关联网址第 ${line + 1} 行不是有效的 HTTPS 网址或规则`, 'warning');
        return;
      }
      if (site !== primary) sites.add(site);
    }
    if (sites.size > maxSites) {
      addToast(isEn ? `Limit of ${maxSites} sites` : `最多添加 ${maxSites} 个关联网址或规则`, 'warning');
      return;
    }
    const browser_sites = !isEditing || sitesEdited ? JSON.stringify([...sites]) : undefined;

    let createdEntryId: number | null = null;
    const iconForSave = customIcon !== DOMAIN_INITIAL_ICON && iconDomain.current && getWebsiteDomain(form.website || '') !== iconDomain.current ? '' : customIcon || '';
    const iconData = iconPreview?.icon === iconForSave ? iconPreview.url : undefined;
    // Freeze only completed previews at click time; later downloads cannot affect this save.
    const iconCandidates = loadedIconCandidates.current.website === form.website?.trim()
      ? [...loadedIconCandidates.current.images] : [];
    try {
      if (isEditing && editingEntry) {
        await updateEntry(editingEntry.id, { ...form, browser_sites, icon: iconForSave, icon_file: iconForSave ? form.icon_file : '', customFields: customFields.filter(f => f.key.trim()) }, selectedTags, iconData, iconCandidates, sitesEdited ? editingEntry.browser_sites : undefined);
        addToast('账号已更新', 'success');
      } else {
        createdEntryId = await createEntry({ ...form, browser_sites, icon: iconForSave, icon_file: iconForSave ? form.icon_file : '', customFields: customFields.filter(f => f.key.trim()) }, selectedTags, 'start', iconData, iconCandidates);
        addToast('账号添加成功', 'success');
        // 把暂存的附件正式写入数据库
        const pending = attachments.filter((a) => a._pending);
        if (pending.length > 0) {
          for (const p of pending) {
            await addAttachment(createdEntryId, p.file_name, p.file_path, p.file_size);
          }
          setAttachments(await getAttachments(createdEntryId));
        }
      }

      if (editingEntry && editingEntry.space_id !== form.space_id) useAppStore.getState().setDetailOpen(false);
      await refreshAll();
      setIsEntryModalOpen(false);
      setEditingEntry(null);
      setNewEntryPrefill(null);
    } catch (e) {
      addToast(e instanceof Error ? e.message : '保存失败，请重试', 'error');
    }
  };

  const handleGeneratePassword = () => {
    // 先清空密码框再填入新密码
    const pwd = generatePassword({
      length: genLen,
      upper: genUpper,
      lower: genLower,
      numbers: genNumbers,
      symbols: genSymbols,
      excludeAmbiguous: genExclude,
    });
    if (!pwd) {
      addToast('请至少勾选一种字符类型', 'warning');
      return;
    }
    setForm((prev) => ({ ...prev, password: pwd }));
    addToast('密码已生成', 'success');
  };


  const strengthColors = ['#D47070', '#D4B070', '#9B8DB5', '#7DB8D3', '#7DD3C0'];
  const strengthLabels = ['极弱', '弱', '一般', '强', '极强'];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onMouseDown={startWindowDragFromBackdrop} />

      <div className="relative z-10 w-full max-w-lg max-h-[90vh] overflow-y-auto p-6"
        style={{
          background: 'var(--glass-bg)',
          border: '1px solid var(--glass-border)',
          borderRadius: '18px',
          backdropFilter: 'blur(var(--glass-blur)) saturate(var(--glass-saturate))',
          boxShadow: '0 0 60px rgba(0,0,0,0.4), 0 0 0 1px rgba(210,210,220,0.05)',
        }}>

        {/* 头部 */}
        <div className="flex items-center justify-between mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl overflow-hidden ring-1 ring-[rgba(210,210,220,0.2)]">
              {displayIconUrl ? (
                <img src={displayIconUrl} alt="" className="w-full h-full object-cover"
                  onError={() => {
                        setIconLoadError(true);
                        if (editingEntry && form.icon === editingEntry.icon) void recoverEntryIcon(editingEntry.id).then((entry) => {
                          if (!entry) return;
                          setForm((prev) => prev.icon === entry.icon ? { ...prev,icon_file:entry.icon_file,icon_revision:entry.icon_revision } : prev);
                          setIconLoadError(false);
                        }).catch(console.warn);
                      }} />
              ) : (
                <div className="w-full h-full bg-[var(--mint-dim)] flex items-center justify-center">
                  <Globe size={18} style={{ color: 'var(--mint)' }} />
                </div>
              )}
            </div>
            <h2 className="text-xl font-bold text-[var(--moon)]">{isEditing ? '编辑账号' : '新建账号'}</h2>
          </div>
          <button onClick={() => { setIsEntryModalOpen(false); setEditingEntry(null); setNewEntryPrefill(null); }}
            className="text-[var(--moon-faint)] hover:text-[var(--moon)] transition-colors p-1 rounded-lg hover:bg-[rgba(192,200,216,0.08)]">
            <X size={22} />
          </button>
        </div>

        <div className="space-y-4">
          {/* 图标上传 */}
          <div className="flex items-center gap-3">
            <button onClick={handleUploadIcon}
              className="w-12 h-12 rounded-xl overflow-hidden flex items-center justify-center border border-dashed border-[rgba(192,200,216,0.2)] hover:border-[var(--mint)] hover:bg-[var(--mint-dim)] transition-all"
              title="上传自定义图标">
              {displayIconUrl ? (
                <img src={displayIconUrl} alt="" className="w-full h-full object-cover"
                  onError={() => {
                        setIconLoadError(true);
                        if (editingEntry && form.icon === editingEntry.icon) void recoverEntryIcon(editingEntry.id).then((entry) => {
                          if (!entry) return;
                          setForm((prev) => prev.icon === entry.icon ? { ...prev,icon_file:entry.icon_file,icon_revision:entry.icon_revision } : prev);
                          setIconLoadError(false);
                        }).catch(console.warn);
                      }} />
              ) : (
                <ImagePlus size={18} style={{ color: 'var(--moon-faint)' }} />
              )}
            </button>
            <div className="flex-1">
              <label className="text-xs text-[var(--moon-faint)]">标题 *</label>
              <input value={form.title} onChange={e => setForm({ ...form, title: e.target.value })}
                placeholder="例如：Steam 账号" className="rune-input w-full px-3 py-2 text-sm mt-1" />
            </div>
            <button onClick={() => setForm({ ...form, is_favorite: !form.is_favorite })}
              className={`self-end p-2.5 rounded-xl transition-all ${form.is_favorite ? 'text-[var(--mint)] bg-[var(--mint-dim)]' : 'text-[var(--moon-faint)] hover:bg-[rgba(192,200,216,0.08)]'}`}>
              <Star size={18} fill={form.is_favorite ? 'currentColor' : 'none'} />
            </button>
          </div>

          {/* 用户名 */}
          <div>
            <label className="text-xs text-[var(--moon-faint)] mb-1 block">账号 / 用户名</label>
            <input value={form.username} onChange={e => setForm({ ...form, username: e.target.value })}
              placeholder="邮箱、手机号或用户名" className="rune-input w-full px-3 py-2.5 text-sm" />
          </div>

          {/* 密码 */}
          <div>
            <label className="text-xs text-[var(--moon-faint)] mb-1 block">密码</label>
            <div className="relative">
              <input type={showPassword ? 'text' : 'password'} value={form.password}
                onChange={e => setForm({ ...form, password: e.target.value })}
                placeholder="输入或生成密码" className="rune-input w-full pl-3 pr-28 py-2.5 text-sm font-mono" />
              <div className="absolute right-2 top-1/2 -translate-y-1/2 flex gap-1">
                <button onClick={() => { setShowGenPanel(!showGenPanel); }}
                  className="p-1.5 rounded-lg text-[var(--moon-faint)] hover:text-[var(--mint)] hover:bg-[rgba(192,200,216,0.08)] transition-all"
                  title="生成密码">
                  <KeyRound size={15} />
                </button>
                <button onClick={() => setShowPassword(!showPassword)}
                  className="p-1.5 rounded-lg text-[var(--moon-faint)] hover:text-[var(--moon)] hover:bg-[rgba(192,200,216,0.08)] transition-all">
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {/* 密码生成面板 */}
            {showGenPanel && (
              <div className="mt-2 p-3 rounded-xl rune-panel">
                <div className="flex items-center gap-3">
                  <span className="text-xs text-[var(--moon-dim)] whitespace-nowrap">长度</span>
                  <input type="range" min={6} max={32} value={genLen}
                    onChange={e => setGenLen(Number(e.target.value))} className="flex-1 accent-[var(--mint)]" />
                  <span className="text-sm font-mono text-[var(--mint)] w-8 text-right">{genLen}</span>
                </div>
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {[
                    { label: '大写 A-Z', on: genUpper, set: setGenUpper },
                    { label: '小写 a-z', on: genLower, set: setGenLower },
                    { label: '数字 0-9', on: genNumbers, set: setGenNumbers },
                    { label: '符号 !@#', on: genSymbols, set: setGenSymbols },
                    { label: '排除易混淆', on: genExclude, set: setGenExclude },
                  ].map((opt) => (
                    <button key={opt.label} onClick={() => opt.set(!opt.on)}
                      className={`text-xs px-2.5 py-1 rounded-full border transition-all ${
                        opt.on
                          ? 'border-transparent text-white'
                          : 'border-[rgba(192,200,216,0.15)] text-[var(--moon-faint)] hover:border-[rgba(192,200,216,0.3)]'
                      }`}
                      style={opt.on ? { backgroundColor: 'var(--mint)', color: '#12121E' } : {}}>
                      {opt.label}
                    </button>
                  ))}
                  <button onClick={handleGeneratePassword}
                    className="rune-btn rune-btn-primary px-3 py-1 text-xs flex items-center gap-1 ml-auto">
                    <RefreshCw size={12} /> 生成
                  </button>
                </div>
              </div>
            )}

            {strength && (
              <div className="mt-2 flex items-center gap-3">
                <div className="flex-1 h-1 rounded-full overflow-hidden bg-[rgba(192,200,216,0.1)]">
                  <div className="h-full rounded-full transition-all duration-500"
                    style={{ width: `${(strength.score + 1) * 20}%`, background: strengthColors[strength.score] }} />
                </div>
                <span className="text-xs" style={{ color: strengthColors[strength.score] }}>{strengthLabels[strength.score]}</span>
              </div>
            )}
          </div>

          {/* 网站 */}
          <WebsiteIconPicker
            key={editingEntry?.id ?? 'new'}
            website={form.website || ''}
            selectedIcon={customIcon}
            isEn={isEn}
            onWebsiteChange={handleWebsiteChange}
            onSelect={handleSelectWebsiteIcon}
            onTitle={handleWebsiteTitle}
            onCandidatesChange={(website, images) => { loadedIconCandidates.current = { website, images }; }}
          />

          <details className="rounded-xl border border-[var(--glass-border)] bg-black/20 px-3 py-2 text-[var(--moon)]"
            key={editingEntry?.id ?? 'new-sites'}>
            <summary className="cursor-pointer text-sm font-medium">
              {isEn ? 'Linked sites & rules' : '关联网址与规则'}
              {siteText.trim() && <span className="ml-2 text-xs text-[var(--mint)]">{siteText.split('\n').filter(s => s.trim()).length}</span>}
              {sitesDamaged && <span className="ml-2 text-xs text-red-300">{isEn ? 'Unreadable' : '规则异常'}</span>}
            </summary>
            <textarea className="rune-input mt-3 w-full px-3 py-2 font-mono text-sm" rows={4}
              aria-label={isEn ? 'Linked sites & rules' : '关联网址与规则'} spellCheck={false} autoComplete="off"
              placeholder={'https://example.net\n*.example.com\nc{数字}-example.com'}
              value={siteText} onChange={e => { setSiteText(e.target.value); setSitesEdited(true); }} />
            <p className="mt-1 text-xs leading-5">
              {isEn ? 'One HTTPS site per line. * matches part of a hostname, {数字} matches digits. Patterns require confirmation.'
                : '每行一个 HTTPS 网址或规则。* 匹配一段域名（不跨点），{数字} 匹配连续数字。规则命中后需确认填写。'}
            </p>
          </details>

          <fieldset disabled={!tagsReady} className="min-w-0 space-y-4">
            <EntryLocation value={{ spaceId: form.space_id ?? 1, folderId: form.folder_id ?? null, tagIds: selectedTags }}
              onChange={next => {
                const current = form.space_id ?? 1;
                if (current !== next.spaceId) {
                  drafts.current.set(current, { spaceId: current, folderId: form.folder_id ?? null, tagIds: selectedTags });
                  next = drafts.current.get(next.spaceId) ?? next;
                }
                setForm({ ...form, space_id: next.spaceId, folder_id: next.folderId });
                setSelectedTags(next.tagIds);
              }} />
            {editingEntry && form.space_id !== editingEntry.space_id && (
              <p className="text-xs text-[var(--warning)]">{isEn ? 'Changing spaces removes the previous folder and tags.' : '更换空间会移除原文件夹和标签关联。'}</p>
            )}
          </fieldset>

          {/* 备注 */}
          <div>
            <label className="text-xs text-[var(--moon-faint)] mb-1 block">备注</label>
            <textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })}
              placeholder="安全提问答案、备用邮箱等..." rows={3}
              className="rune-input w-full px-3 py-2.5 text-sm resize-none" />
            {/* 模板：选择后把结构填充到备注 */}
            <select
              value=""
              onChange={(e) => {
                const id = e.target.value;
                if (!id) return;
                const tpl = BUILTIN_TEMPLATES.find((t) => t.id === id);
                if (tpl) {
                  const parts: string[] = [];
                  if (tpl.notes) parts.push(tpl.notes);
                  const fieldLines = tpl.customFields
                    .map((f) => `${f.key}：${f.value || ''}`)
                    .join('\n');
                  if (fieldLines) parts.push(fieldLines);
                  if (parts.length) {
                    const block = parts.join('\n');
                    const prev = form.notes?.trim();
                    const add = prev ? `${prev}\n\n${block}` : block;
                    setForm((f) => ({ ...f, notes: add }));
                  }
                }
                e.target.value = '';
              }}
              className="rune-input w-full px-3 py-2 text-xs bg-transparent mt-2"
            >
              <option value="" style={{ background: '#1A1A2E' }}>{isEn ? '插入模板到备注…' : '插入模板到备注…'}</option>
              {BUILTIN_TEMPLATES.map((tpl) => (
                <option key={tpl.id} value={tpl.id} style={{ background: '#1A1A2E' }}>{tpl.icon} {isEn ? tpl.nameEn : tpl.name}</option>
              ))}
            </select>
          </div>

          {/* 自定义字段 */}
          <div>
            <div className="mb-2 flex items-center justify-between text-xs text-[var(--moon-faint)]">
              <span>自定义字段</span>
              <button
                type="button"
                onClick={() => setCustomFields((fields) => [...fields, { key: '', value: '', hidden: false }])}
                className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--moon-dim)] transition-colors hover:bg-[rgba(210,210,220,0.08)] hover:text-[var(--mint)]"
              >
                <Plus size={12} /> 添加字段
              </button>
            </div>
            {customFields.length > 0 && (
                <DragDropProvider onDragEnd={(event) => {
                if (event.canceled) return;
                const source = event.operation.source;
                if (!isSortable(source) || source.initialIndex === source.index) return;
                setCustomFields((fields) => {
                  const next = [...fields];
                  const [moved] = next.splice(source.initialIndex, 1);
                  next.splice(source.index, 0, moved);
                  return next;
                });
              }}>
                <div className="space-y-2">
                  {customFields.map((f, i) => (
                    <SortableRow key={getCustomFieldId(f)} id={getCustomFieldId(f)} index={i} className="rounded-lg">
                      {(handleRef) => (
                        <div className="flex items-center gap-2 rounded-lg">
                          <button
                            type="button"
                            ref={handleRef as React.Ref<HTMLButtonElement>}
                            onClick={(event) => event.stopPropagation()}
                            className="flex h-8 w-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-[var(--moon-faint)] transition-colors hover:bg-[rgba(210,210,220,0.08)] hover:text-[var(--mint)] active:cursor-grabbing"
                            title={isEn ? 'Drag to reorder field' : '拖动排序字段'}
                            aria-label={isEn ? 'Drag to reorder field' : '拖动排序字段'}
                          >
                            <GripVertical size={13} />
                          </button>
                          <input value={f.key} onChange={e => { const n = [...customFields]; n[i].key = e.target.value; setCustomFields(n); }}
                            placeholder="字段名（如：会员ID）" className="rune-input flex-1 px-2.5 py-2 text-xs" />
                          <div className="relative flex-[1.4]">
                            <input type={f.hidden ? 'password' : 'text'} value={f.value}
                              onChange={e => { const n = [...customFields]; n[i].value = e.target.value; setCustomFields(n); }}
                              placeholder="值" className="rune-input w-full pl-2.5 pr-8 py-2 text-xs" />
                            <button type="button" onClick={() => { const n = [...customFields]; n[i].hidden = !n[i].hidden; setCustomFields(n); }}
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--moon-faint)] hover:text-[var(--moon)]" title="隐藏/显示">
                              {f.hidden ? <EyeOff size={12} /> : <Eye size={12} />}
                            </button>
                          </div>
                          <button type="button" onClick={() => setCustomFields(customFields.filter((_, j) => j !== i))}
                            className="p-1.5 rounded text-[var(--moon-faint)] hover:text-[var(--danger,#D47070)]" title="删除字段">
                            <Trash2 size={13} />
                          </button>
                        </div>
                      )}
                    </SortableRow>
                  ))}
                </div>
                <DragOverlay dropAnimation={{ duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }}>
                  {(source) => {
                    const field = customFields.find((item) => getCustomFieldId(item) === String(source.id));
                    return field ? (
                      <div className="pointer-events-none max-w-[320px] truncate rounded-lg border border-[var(--glass-border)] bg-[var(--glass-bg)] px-3 py-2 text-xs font-semibold text-[var(--moon)] shadow-2xl backdrop-blur-xl">
                        {field.key || (isEn ? 'Custom field' : '自定义字段')}
                      </div>
                    ) : null;
                  }}
                </DragOverlay>
              </DragDropProvider>
            )}
          </div>

          {/* 两步验证密钥 (TOTP) */}
          <div>
            <label className="text-xs text-[var(--moon-faint)] mb-1 block flex items-center gap-1.5">
              <KeyRound size={11} /> 两步验证 (2FA) 密钥
            </label>
            <input
              value={form.totp_secret || ''}
              onChange={e => applyTotpValue(e.target.value)}
              placeholder="粘贴 TOTP 密钥 / otpauth:// URI / 谷歌验证器迁移链接"
              className="rune-input w-full px-3 py-2.5 text-sm font-mono"
            />
            <TotpQrTools
              isEn={isEn}
              onDetected={(value) => applyTotpValue(value, true)}
              shareValue={getTotpShareValue()}
              shareLabel={form.title?.trim() || 'FallVault'}
            />
            {form.totp_secret && (
              <p className="text-[11px] text-[var(--mint)] mt-1.5 flex items-center gap-1">
                <RefreshCw size={10} />
                {totpInfo?.fromMigration && totpInfo.name
                  ? `已从迁移链接解析「${totpInfo.name}」：保存后卡片上会实时显示 6 位验证码`
                  : '保存后卡片上会实时显示 6 位验证码'}
              </p>
            )}
          </div>

          {/* 密码历史 */}
          {isEditing && passwordHistory.length > 0 && (
            <div className="pt-2">
              <label className="text-xs text-[var(--moon-faint)] mb-2 flex items-center gap-1">
                <History size={12} /> 密码历史
              </label>
              <div className="space-y-1">
                {passwordHistory.slice(0, 5).map((h, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs text-[var(--moon-faint)]">
                    <span>••••{h.old_password.slice(-4)}</span>
                    <span className="text-[var(--moon-faint)] opacity-50">{h.changed_at}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 附件（加密存储） */}
          <div className="pt-1">
            <label className="text-xs text-[var(--moon-faint)] mb-2 flex items-center gap-1.5">
              <Paperclip size={11} /> 附件
            </label>
            <button
              onClick={handleAttachUpload}
              disabled={attachBusy}
              className="w-full px-3 py-2 rounded-xl text-xs border border-dashed border-[rgba(192,200,216,0.3)] hover:border-[var(--mint)] text-[var(--moon-dim)] hover:text-[var(--mint)] transition-all disabled:opacity-50 flex items-center justify-center gap-1.5"
            >
              {attachBusy ? '上传中…' : '+ 上传附件（AES 加密存储）'}
            </button>
            {attachments.length > 0 && (
              <div className="mt-2 space-y-1">
                {attachments.map((att, i) => (
                  <div key={i} className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[rgba(192,200,216,0.05)] text-xs text-[var(--moon-dim)]">
                    <Paperclip size={11} className="flex-shrink-0" style={{ color: 'var(--mint)' }} />
                    <span className="flex-1 truncate">{att.file_name}</span>
                    <span className="text-[10px] text-[var(--moon-faint)]">
                      {(att.file_size / 1024).toFixed(att.file_size > 102400 ? 0 : 1)} KB
                    </span>
                    {att._pending && (
                      <span className="text-[10px]" style={{ color: 'var(--warning, #D4B070)' }}>待保存</span>
                    )}
                    <button onClick={() => handleAttachDownload(att)} className="p-1 rounded hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)]" title="下载（解密）">
                      <Download size={12} />
                    </button>
                    <button onClick={() => handleAttachDelete(att)} className="p-1 rounded hover:text-[var(--danger, #D47070)] hover:bg-[rgba(212,112,112,0.1)]" title="删除">
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 底部按钮 */}
        <div className="flex justify-end gap-3 mt-6 pt-4 border-t border-[rgba(192,200,216,0.08)]">
          <button onClick={() => { setIsEntryModalOpen(false); setEditingEntry(null); setNewEntryPrefill(null); }}
            className="rune-btn px-5 py-2.5 text-sm">取消</button>
          {editingEntry?.decryptErrors?.length ? <p className="text-xs text-amber-200 flex-1">{isEn ? 'Unreadable fields (saving blocked): ' : '无法解密，已阻止保存：'}{editingEntry.decryptErrors.map((field) => encryptedFieldLabel(field, isEn)).join('、')}</p> : null}
          <SpecularButton disabled={!tagsReady || !!editingEntry?.decryptErrors?.length} onClick={handleSave} className="px-6 py-2.5 text-sm" style={{ borderRadius: '12px', background: 'rgba(210,210,220,0.15)', borderColor: 'rgba(210,210,220,0.35)', color: 'var(--mint)' }}>
            <Save size={16} /> {isEditing ? '保存' : '保存'}
          </SpecularButton>
        </div>
      </div>
    </div>
  );
}
