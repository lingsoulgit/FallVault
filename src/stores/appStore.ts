import { create } from 'zustand';
import type { Entry, Folder, Tag, Space, AppSettings, ThemeDef } from '@/types';
import { THEMES, applyTheme } from '@/types';
import { DEFAULT_BG_TOKEN, FAVORITES_VIEW_ID, TRASH_VIEW_ID } from '@/lib/constants';

interface NewEntryPrefill {
  entry: Partial<Entry>;
  tagIds: number[];
}

interface AppState {
  spaces: Space[];
  selectedSpaceId: number | null;
  entryCounts: { space_id: number; folder_id: number | null; count: number }[];
  setSelectedSpaceId: (id: number | null) => void;
  selecting: boolean;
  setSelecting: (selecting: boolean) => void;
  moveRequest: { ids: number[]; spaceId?: number; folderId?: number | null } | null;
  openMoveEntries: (ids: number[], spaceId?: number, folderId?: number | null) => void;
  closeMoveEntries: () => void;

  // Data
  entries: Entry[];
  folders: Folder[];
  tags: Tag[];
  favorites: Entry[];
  trashEntries: Entry[];
  selectedFolderId: number | null;
  selectedTagId: number | null;
  searchQuery: string;
  selectedEntryId: number | null;
  isDetailOpen: boolean;
  isLoading: boolean;

  // UI
  isSidebarOpen: boolean;
  isEntryModalOpen: boolean;
  editingEntry: Entry | null;
  newEntryPrefill: NewEntryPrefill | null;
  isSettingsOpen: boolean;
  isBrowserPairingOpen: boolean;
  isPasswordGeneratorOpen: boolean;
  isSecurityAuditOpen: boolean;
  isTotpMigrationOpen: boolean;
  confirmDialog: {
    open: boolean;
    title?: string;
    message?: string;
    confirmText?: string;
    cancelText?: string;
    onConfirm?: () => void;
    onCancel?: () => void;
  };

  // Settings
  settings: AppSettings;
  __lastPersist?: number;

  // Actions
  setEntries: (entries: Entry[]) => void;
  setFolders: (folders: Folder[]) => void;
  setTags: (tags: Tag[]) => void;
  setFavorites: (favorites: Entry[]) => void;
  setTrashEntries: (entries: Entry[]) => void;
  setSelectedFolderId: (id: number | null) => void;
  setSelectedTagId: (id: number | null) => void;
  setSearchQuery: (query: string) => void;
  setSelectedEntryId: (id: number | null) => void;
  setDetailOpen: (open: boolean) => void;
  setIsLoading: (loading: boolean) => void;
  setIsSidebarOpen: (open: boolean) => void;
  setIsEntryModalOpen: (open: boolean) => void;
  setEditingEntry: (entry: Entry | null) => void;
  setNewEntryPrefill: (prefill: NewEntryPrefill | null) => void;
  setIsSettingsOpen: (open: boolean) => void;
  setIsBrowserPairingOpen: (open: boolean) => void;
  setIsPasswordGeneratorOpen: (open: boolean) => void;
  setIsSecurityAuditOpen: (open: boolean) => void;
  setIsTotpMigrationOpen: (open: boolean) => void;
  setConfirmDialog: (dialog: Partial<AppState['confirmDialog']>) => void;
  updateSettings: (settings: Partial<AppSettings>) => void;
  toggleEntryFavorite: (id: number) => Promise<boolean | undefined>;
  refreshAll: () => Promise<void>;
}

const defaultSettings: AppSettings = {
  language: 'zh',
  theme: 'default',
  glassOpacity: 0.65,
  background: {
    type: 'image',
    source: DEFAULT_BG_TOKEN,
    name: '默认壁纸',
    blur: 0,
    opacity: 1,
    darkOverlay: 0.45,
  },
  clipboardClearSeconds: 30,
  securityAudit: { weak: true, reused: true, breached: true },
  autoBackupEnabled: true,
  autoBackupMax: 5,
  autoBackupIntervalMin: 60,
  unlockGraceEnabled: false,
  unlockGraceMin: 15,
  totpOffsetSec: 0,
  autofillResetAfterUse: false,
  quickOpenHotkey: 'Ctrl+Q',
  githubAutoBackup: {
    enabled: false,
    intervalMin: 360, // 默认 6 小时；修改后另有 3 分钟防抖备份
    maxBackups: 10,
    repo: '',
    tokenLabel: '',
  },
  dataDir: '',
  customBackgrounds: [],
  autofillHotkey: 'Ins',
};

// 从 localStorage 恢复设置
function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem('fallvault-settings');
    if (raw) {
      const saved = JSON.parse(raw);
      const merged = {
        ...defaultSettings,
        ...saved,
        background: { ...defaultSettings.background, ...(saved.background || {}) },
        securityAudit: { ...defaultSettings.securityAudit, ...(saved.securityAudit || {}) },
        githubAutoBackup: { ...defaultSettings.githubAutoBackup, ...(saved.githubAutoBackup || {}) },
      };
      // 迁移旧版 1 分钟测试档及 48/96 小时档位到新的正式间隔。
      const githubIntervals = [30, 60, 180, 360, 720, 1440];
      const savedGithubInterval = Number(merged.githubAutoBackup.intervalMin);
      if (!githubIntervals.includes(savedGithubInterval)) {
        merged.githubAutoBackup.intervalMin = Number.isFinite(savedGithubInterval)
          ? (githubIntervals.find((interval) => savedGithubInterval <= interval) || 1440)
          : defaultSettings.githubAutoBackup.intervalMin;
      }
      const savedGithubMax = Number(merged.githubAutoBackup.maxBackups);
      if (![5, 10, 20, 30, 50].includes(savedGithubMax)) {
        merged.githubAutoBackup.maxBackups = defaultSettings.githubAutoBackup.maxBackups;
      }
      // 迁移：旧版保存的 shiro 视频路径（写死绝对路径、换机器读不到）统一替换为内置图片
      const OLD_SHIRO = 'D:\\Steam\\steamapps\\workshop\\content\\431960\\3640752243\\白凪shiro.mp4';
      if (merged.background?.source === OLD_SHIRO || (merged.background?.source || '').toLowerCase().endsWith('白凪shiro.mp4')) {
        merged.background.type = 'image';
        merged.background.source = DEFAULT_BG_TOKEN;
        merged.background.name = '默认壁纸';
      }
      return merged;
    }
  } catch { }
  return defaultSettings;
}

const initialSettings = loadSettings();
let refreshVersion = 0;
const pendingFavoriteIds = new Set<number>();

export const useAppStore = create<AppState>((set, get) => ({
  spaces: [],
  entryCounts: [],
  selectedSpaceId: null,
  selecting: false,
  setSelecting: (selecting) => set({ selecting }),
  moveRequest: null,
  openMoveEntries: (ids, spaceId, folderId) => set({ moveRequest: { ids, spaceId, folderId } }),
  closeMoveEntries: () => set({ moveRequest: null }),
  entries: [],
  folders: [],
  tags: [],
  favorites: [],
  trashEntries: [],
  selectedFolderId: null,
  selectedTagId: null,
  searchQuery: '',
  selectedEntryId: null,
  isDetailOpen: false,
  isLoading: false,
  isSidebarOpen: true,
  isEntryModalOpen: false,
  editingEntry: null,
  newEntryPrefill: null,
  isSettingsOpen: false,
  isBrowserPairingOpen: false,
  isPasswordGeneratorOpen: false,
  isSecurityAuditOpen: false,
  isTotpMigrationOpen: false,
  confirmDialog: { open: false },
  settings: initialSettings,

  setEntries: (entries) => set({ entries }),
  setFolders: (folders) => set({ folders }),
  setTags: (tags) => set({ tags }),
  setFavorites: (favorites) => set({ favorites }),
  setTrashEntries: (trashEntries) => set({ trashEntries }),
  setSelectedSpaceId: (id) => set({ selectedSpaceId: id, selectedFolderId: null, selectedTagId: null, searchQuery: '' }),
  setSelectedFolderId: (id) => set({ selectedSpaceId: get().folders.find(f => f.id === id)?.space_id ?? null, selectedFolderId: id, selectedTagId: null, searchQuery: '' }),
  setSelectedTagId: (id) => set({ selectedSpaceId: get().tags.find(t => t.id === id)?.space_id ?? null, selectedTagId: id, selectedFolderId: null, searchQuery: '' }),
  setSearchQuery: (query) => set({ searchQuery: query, selectedSpaceId: null, selectedFolderId: null, selectedTagId: null }),
  setSelectedEntryId: (id) => set({ selectedEntryId: id }),
  setDetailOpen: (open) => set({ isDetailOpen: open }),
  setIsLoading: (loading) => set({ isLoading: loading }),
  setIsSidebarOpen: (open) => set({ isSidebarOpen: open }),
  setIsEntryModalOpen: (open) => set({ isEntryModalOpen: open }),
  setEditingEntry: (entry) => set({ editingEntry: entry }),
  setNewEntryPrefill: (prefill) => set({ newEntryPrefill: prefill }),
  setIsSettingsOpen: (open) => set({ isSettingsOpen: open }),
  setIsBrowserPairingOpen: (open) => set({ isBrowserPairingOpen: open }),
  setIsPasswordGeneratorOpen: (open) => set({ isPasswordGeneratorOpen: open }),
  setIsSecurityAuditOpen: (open) => set({ isSecurityAuditOpen: open }),
  setIsTotpMigrationOpen: (open) => set({ isTotpMigrationOpen: open }),
  setConfirmDialog: (dialog) => set({ confirmDialog: { ...get().confirmDialog, ...dialog } }),
  updateSettings: (partial) => {
    const next = { ...get().settings, ...partial };
    // 主题切换时立即应用 CSS 变量
    if (partial.theme) {
      const theme = THEMES.find((t) => t.id === next.theme) || THEMES[0];
      applyTheme(theme);
    }
    // 毛玻璃透明度直接应用（JS 计算 alpha，CSS 负责叠加暗色保护层）
    if (partial.glassOpacity !== undefined) {
      const alpha = Math.round(partial.glassOpacity * 100) / 100;
      const root = document.documentElement;
      root.style.setProperty('--glass-opacity', String(alpha));
      // 线性映射：20%→0.12（轻度白），95%→0.72（明显白玻璃但文字仍可读）
      const glassAlpha = 0.12 + ((alpha - 0.2) / 0.75) * 0.6;
      root.style.setProperty('--glass-alpha', Math.min(0.75, Math.max(0.1, glassAlpha)).toFixed(2));
    }
    // 持久化到 localStorage（拖动时节流；审计勾选立即保存，避免快速切换丢失）
    try {
      const now = Date.now();
      const last = get().__lastPersist ?? 0;
      if (partial.securityAudit !== undefined || now - last > 500) {
        localStorage.setItem('fallvault-settings', JSON.stringify(next));
        set({ settings: next, __lastPersist: now });
      } else {
        set({ settings: next });
      }
    } catch {
      set({ settings: next });
    }
  },

  toggleEntryFavorite: async (id) => {
    if (pendingFavoriteIds.has(id)) return;
    pendingFavoriteIds.add(id);
    try {
      const { toggleFavorite, getFavorites } = await import('@/lib/db');
      await toggleFavorite(id);
      const favorites = await getFavorites();
      const isFavorite = favorites.some((entry) => entry.id === id);
      let applied = false;
      set((state) => {
        // 解锁状态或当前列表已变化时，不把旧请求的数据重新写回。
        if (!state.entries.some((entry) => entry.id === id)
          && !state.favorites.some((entry) => entry.id === id)) return state;
        applied = true;
        return {
          entries: state.entries.map((entry) => entry.id === id ? { ...entry, is_favorite: isFavorite } : entry),
          favorites,
        };
      });
      return applied ? isFavorite : undefined;
    } finally {
      pendingFavoriteIds.delete(id);
    }
  },

  refreshAll: async () => {
    const version = ++refreshVersion;
    const { selectedSpaceId, selectedFolderId, selectedTagId, searchQuery } = get();
    set({ isLoading: true });
    try {
      const db = await import('@/lib/db');
      const { isLocked } = await import('@/lib/crypto');
      const [spaces, folders, tags, entryCounts] = await Promise.all([
        db.getSpaces(), db.getFolders(), db.getTags(), db.getEntryCounts(),
      ]);
      if (version !== refreshVersion) return;
      const isVirtualView = selectedFolderId === FAVORITES_VIEW_ID || selectedFolderId === TRASH_VIEW_ID;
      const [entries, favorites, trashEntries] = isLocked() ? [[], [], []] : await Promise.all([
        db.getEntries(isVirtualView ? undefined : selectedFolderId ?? undefined, selectedTagId ?? undefined,
          searchQuery || undefined, selectedSpaceId ?? undefined),
        db.getFavorites(),
        db.getTrashedEntries(),
      ]);
      // 快速切换目录或输入搜索词时，较早的解密结果不能覆盖当前视图。
      if (version !== refreshVersion || isLocked()) return;
      set({ spaces, folders, tags, entryCounts, entries, favorites, trashEntries });
    } catch (error) {
      if (version === refreshVersion) set({ entries: [], favorites: [], trashEntries: [] });
      console.error('Refresh failed:', error);
    } finally {
      if (version === refreshVersion) set({ isLoading: false });
    }
  },
}));
