import { useMemo } from 'react';
import {
  Inbox, Star, ChevronRight, ChevronLeft, Settings, Sparkles, Trash2, ShieldAlert, Globe2,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { runSecurityAudit } from '@/lib/securityAudit';
import { StrokeText } from '@/components/StrokeText';
import { ClickSpark } from '@/components/ClickSpark';
import { GlareHover } from '@/components/GlareHover';
import { SidebarTree } from '@/components/SidebarTree';
import { FAVORITES_VIEW_ID, TRASH_VIEW_ID } from '@/lib/constants';

export function Sidebar() {
  const {
    entries, entryCounts, selectedSpaceId, selectedFolderId, selectedTagId, favorites, trashEntries,
    isSidebarOpen, setIsSidebarOpen, setSelectedSpaceId, setSelectedFolderId,
    setIsSettingsOpen, setIsBrowserPairingOpen, setIsPasswordGeneratorOpen, setIsSecurityAuditOpen,
  } = useAppStore();
  const total = entryCounts.reduce((sum, item) => sum + item.count, 0);
  const showAll = () => setSelectedSpaceId(null);

  const isEn = useAppStore((s) => s.settings.language === 'en');
  const auditChecks = useAppStore((s) => s.settings.securityAudit);

  const auditIssues = useMemo(() => {
    try { return runSecurityAudit(entries, auditChecks).issuesCount; } catch { return 0; }
  }, [entries, auditChecks]);

  // 收起状态
  if (!isSidebarOpen) {
    return (
      <GlareHover>
        <div
          className="h-full m-3 flex flex-col items-center py-4 gap-3"
          style={{
            width: '52px',
            background: 'var(--glass-bg)',
            border: '1px solid var(--glass-border)',
            borderRadius: '14px',
            backdropFilter: 'blur(var(--glass-blur)) saturate(var(--glass-saturate))',
            boxShadow: '0 0 0 1px rgba(210,210,220,0.03), 0 8px 32px rgba(0,0,0,0.3)',
            animation: 'sidebarCollapse 0.35s cubic-bezier(0.4, 0, 0.2, 1) forwards',
          }}
        >
          {/* Logo 小图标 — 已移除 */}

          <div className="w-6 h-px bg-[rgba(192,200,216,0.1)]" />

          {/* 展开按钮 - 中间位置 */}
          <ClickSpark sparkColor="#7DD3C0" sparkCount={6}>
            <button
              onClick={() => setIsSidebarOpen(true)}
              className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all duration-300"
              title="展开侧边栏"
            >
              <ChevronRight size={20} />
            </button>
          </ClickSpark>

          <div className="w-6 h-px bg-[rgba(192,200,216,0.1)]" />

          {/* 常用快捷 */}
          <button
            onClick={showAll}
            className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all"
            title="全部账号"
          >
            <Inbox size={16} />
          </button>
          <button
            onClick={() => setSelectedFolderId(FAVORITES_VIEW_ID)}
            className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all"
            title="收藏夹"
          >
            <Star size={16} />
          </button>
          <button
            onClick={() => setSelectedFolderId(TRASH_VIEW_ID)}
            className={`relative w-10 h-10 rounded-xl flex items-center justify-center transition-all ${selectedFolderId === TRASH_VIEW_ID ? 'text-[var(--mint)] bg-[rgba(210,210,220,0.1)]' : 'text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)]'}`}
            title={isEn ? 'Trash' : '回收站'}
          >
            <Trash2 size={16} />
            {trashEntries.length > 0 && (
              <span className="absolute right-1 top-1 min-w-3.5 h-3.5 px-1 rounded-full text-[8px] leading-[14px] text-center font-semibold bg-[var(--danger)] text-white">
                {trashEntries.length > 99 ? '99+' : trashEntries.length}
              </span>
            )}
          </button>

          <div className="w-6 h-px bg-[rgba(192,200,216,0.1)] mt-auto" />

          <button
            onClick={() => setIsBrowserPairingOpen(true)}
            className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all mb-2"
            title={isEn ? 'Browser extension' : '浏览器插件'}
          >
            <Globe2 size={16} />
          </button>

          <button
            onClick={() => setIsSecurityAuditOpen(true)}
            className="relative w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all mb-2"
            title={isEn ? 'Security Audit' : '安全审计'}
          >
            <ShieldAlert size={16} />
            {auditIssues > 0 && (
              <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full" style={{ background: '#D47070' }} />
            )}
          </button>

          <button
            onClick={() => setIsSettingsOpen(true)}
            className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all mb-2"
            title="设置"
          >
            <Settings size={16} />
          </button>
        </div>
      </GlareHover>
    );
  }

  return (
    <aside
      className="h-full m-3 flex flex-col overflow-hidden"
      style={{
        width: '260px',
        background: 'var(--glass-bg)',
        border: '1px solid var(--glass-border)',
        borderRadius: '14px',
        backdropFilter: 'blur(var(--glass-blur)) saturate(var(--glass-saturate))',
        boxShadow: '0 0 0 1px rgba(210,210,220,0.03), 0 8px 32px rgba(0,0,0,0.3)',
        animation: 'sidebarExpand 0.35s cubic-bezier(0.4, 0, 0.2, 1) forwards',
      }}
    >
      {/* Logo 区域 */}
      <div className="p-4 pb-3 flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <StrokeText
            text="FallVault"
            strokeColor="#7DD3C0"
            fontSize={24}
            duration={1.4}
            className="w-full"
          />
          <p className="text-[10px] text-[var(--moon-faint)] mt-0.5">守护你的秘密钥匙</p>
        </div>
        <ClickSpark sparkColor="#7DD3C0" sparkCount={6}>
          <button
            onClick={() => setIsSidebarOpen(false)}
            className="w-7 h-7 rounded-lg flex items-center justify-center text-[var(--moon-faint)] hover:text-[var(--mint)] hover:bg-[rgba(210,210,220,0.1)] transition-all"
            title="收起"
          >
            <ChevronLeft size={16} />
          </button>
        </ClickSpark>
      </div>

      {/* 魔法阵装饰线 */}
      <div className="rune-line mx-4 mb-2" />

      <div className="flex-1 overflow-y-auto px-2 py-1 space-y-0.5 min-h-0">
        {/* 快速入口 */}
        <SidebarItem active={selectedSpaceId === null && selectedFolderId === null && selectedTagId === null} onClick={showAll} icon={<Inbox size={16} />} label={isEn ? 'All accounts' : '全部账号'} badge={total} />
        <SidebarItem active={selectedFolderId === FAVORITES_VIEW_ID} onClick={() => setSelectedFolderId(FAVORITES_VIEW_ID)} icon={<Star size={16} />} label={isEn ? 'Favorites' : '收藏夹'} badge={favorites.length || undefined} />
        <SidebarItem active={selectedFolderId === TRASH_VIEW_ID} onClick={() => setSelectedFolderId(TRASH_VIEW_ID)} icon={<Trash2 size={16} />} label={isEn ? 'Trash' : '回收站'} badge={trashEntries.length || undefined} badgeColor={trashEntries.length ? '#D47070' : undefined} />
        <SidebarTree />
      </div>

      {/* 底部 */}
      <div className="p-2 pb-3 pt-3 border-t border-[rgba(192,200,216,0.06)] space-y-0.5 flex-shrink-0">
        <SidebarItem onClick={() => setIsBrowserPairingOpen(true)} icon={<Globe2 size={15} />} label={isEn ? 'Browser extension' : '浏览器插件'} />
        <SidebarItem onClick={() => setIsSecurityAuditOpen(true)} icon={<ShieldAlert size={15} />} label={isEn ? 'Security Audit' : '安全审计'} badge={auditIssues || undefined} badgeColor={auditIssues ? '#D47070' : undefined} />
        <SidebarItem onClick={() => setIsPasswordGeneratorOpen(true)} icon={<Sparkles size={15} />} label="密码生成器" />
        <SidebarItem onClick={() => setIsSettingsOpen(true)} icon={<Settings size={15} />} label="设置" />
      </div>
    </aside>
  );
}

function SidebarItem({ active, onClick, icon, label, badge, badgeColor }: {
  active?: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: number;
  badgeColor?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={`group w-full flex items-center gap-2 px-3 py-2 rounded-xl transition-all duration-200 ${active ? 'bg-[rgba(210,210,220,0.1)] text-[var(--mint)] shadow-[0_0_12px_rgba(210,210,220,0.1)]' : 'text-[var(--moon-dim)] hover:text-[var(--moon)] hover:bg-[rgba(192,200,216,0.05)]'}`}
    >
      <span className={active ? 'text-[var(--mint)]' : 'text-[var(--moon-faint)]'}>{icon}</span>
      <span className="text-[13px] font-semibold flex-1 text-left">{label}</span>
      {badge !== undefined && <span className="text-[10px] px-1.5 py-0.5 rounded-full font-semibold" style={{ background: badgeColor ? `${badgeColor}22` : 'var(--mint-dim)', color: badgeColor || 'var(--mint)' }}>{badge}</span>}
    </button>
  );
}
