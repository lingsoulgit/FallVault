import { useMemo, useRef, useState } from 'react';
import { ChevronDown, Folder, icons, Search, type LucideIcon } from 'lucide-react';
import { getLucideIconLabel, getLucideIconSearchText } from '@/lib/lucideIconMetadata';

type IconName = keyof typeof icons;

const COMMON_ICONS = {
  space: ['User', 'Briefcase', 'Home', 'Building2', 'Users', 'GraduationCap',
    'Wallet', 'Gamepad2', 'Laptop', 'Cloud', 'Lock', 'Layers'],
  folder: ['Folder', 'Briefcase', 'MessageCircle', 'Gamepad2', 'Landmark', 'CreditCard',
    'ShoppingCart', 'Mail', 'Globe', 'Code2', 'Server', 'ShieldCheck'],
} satisfies Record<string, IconName[]>;

const ICON_COLUMNS = 6;
const ICON_BUTTON_SIZE = 46;
const ICON_GAP = 6;
const ICON_GRID = {
  gridTemplateColumns: `repeat(${ICON_COLUMNS}, minmax(0, ${ICON_BUTTON_SIZE}px))`,
  gap: ICON_GAP,
};
const ICON_ROW_HEIGHT = ICON_BUTTON_SIZE + ICON_GAP;
// 三行按钮及行间距，上下各留 4px 内边距和 1px 边框。
const ICON_VIEWPORT_HEIGHT = 3 * ICON_ROW_HEIGHT - ICON_GAP + 2 * (4 + 1);
const ICON_NAMES = (Object.keys(icons) as IconName[]).sort((a, b) => a.localeCompare(b));
const ICON_NAMES_BY_COMPACT_NAME = new Map(
  ICON_NAMES.map((name) => [name.toLowerCase().replace(/[^a-z0-9]/g, ''), name] as const),
);

function resolveIconName(name: string): IconName | null {
  if (Object.prototype.hasOwnProperty.call(icons, name)) return name as IconName;
  const compactName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ICON_NAMES_BY_COMPACT_NAME.get(compactName) ?? null;
}

export function DynamicLucideIcon({ name, size = 16, className, color, fallback = Folder }: {
  name: string;
  size?: number;
  className?: string;
  color?: string;
  fallback?: LucideIcon;
}) {
  const resolvedName = resolveIconName(name);
  const Icon = resolvedName ? icons[resolvedName] : fallback;
  return <Icon size={size} color={color} className={className} aria-hidden="true" />;
}

export function LucideIconPicker({ kind, value, onChange }: {
  kind: keyof typeof COMMON_ICONS;
  value: string;
  onChange: (name: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [previewIconName, setPreviewIconName] = useState('');
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const selectedIconName = resolveIconName(value);
  const showSelectedIcon = selectedIconName && !COMMON_ICONS[kind].some((name) => name === selectedIconName);

  const filteredIconNames = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return ICON_NAMES;
    return ICON_NAMES.filter((name) => getLucideIconSearchText(name).includes(normalizedQuery));
  }, [query]);

  const rowCount = Math.ceil(filteredIconNames.length / ICON_COLUMNS);
  const startRow = Math.max(0, Math.floor(scrollTop / ICON_ROW_HEIGHT) - 2);
  const endRow = Math.min(
    rowCount,
    Math.ceil((scrollTop + ICON_VIEWPORT_HEIGHT) / ICON_ROW_HEIGHT) + 2,
  );

  const handleSearch = (nextQuery: string) => {
    setQuery(nextQuery);
    setScrollTop(0);
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  };

  function closeLibrary() {
    setExpanded(false);
    setQuery('');
    setScrollTop(0);
    setPreviewIconName('');
  }

  function renderIconButton(iconName: IconName) {
    const label = getLucideIconLabel(iconName);
    const displayName = `${label} (${iconName})`;
    return (
      <button
        key={iconName}
        type="button"
        onClick={() => {
          onChange(iconName);
          if (expanded) {
            closeLibrary();
            toggleRef.current?.focus();
          }
        }}
        onMouseEnter={() => expanded && setPreviewIconName(iconName)}
        onFocus={() => expanded && setPreviewIconName(iconName)}
        aria-label={`选择 ${displayName}`}
        aria-pressed={selectedIconName === iconName}
        title={displayName}
        className={`aspect-square w-full rounded-lg flex items-center justify-center transition-colors ${selectedIconName === iconName
          ? 'text-[var(--mint)] bg-[var(--mint-dim)] ring-inset ring-1 ring-[var(--mint)]'
          : 'text-[color:color-mix(in_srgb,var(--moon-faint),var(--moon-dim))] hover:text-[var(--moon)] hover:bg-[rgba(210,210,220,0.1)]'
          }`}
      >
        <DynamicLucideIcon name={iconName} size={18} />
      </button>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="px-0.5 text-[10px] font-medium text-[var(--moon)]">常用图标</div>
      <div role="group" aria-label="常用图标" className="grid justify-center px-1 py-0.5" style={ICON_GRID}>
        {COMMON_ICONS[kind].map((name) => renderIconButton(name))}
      </div>

      <button
        ref={toggleRef}
        type="button"
        aria-expanded={expanded}
        onClick={() => expanded ? closeLibrary() : setExpanded(true)}
        className="flex w-full items-center gap-2 rounded-lg bg-[rgba(210,210,220,0.05)] px-2.5 py-2 text-xs font-medium text-[var(--moon)] hover:bg-[rgba(210,210,220,0.1)]"
      >
        <span>全部图标</span>
        <span className="mr-auto text-[10px] text-[var(--moon-dim)]">
          {filteredIconNames.length === ICON_NAMES.length
            ? ICON_NAMES.length
            : `${filteredIconNames.length} / ${ICON_NAMES.length}`}
        </span>
        {showSelectedIcon && (
          <span title={`${getLucideIconLabel(selectedIconName)} (${selectedIconName})`} className="text-[var(--mint)]">
            <DynamicLucideIcon name={selectedIconName} size={16} />
            <span className="sr-only">当前图标：{getLucideIconLabel(selectedIconName)} ({selectedIconName})</span>
          </span>
        )}
        <ChevronDown size={14} aria-hidden className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {expanded && (
        <>
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--moon-faint)] pointer-events-none" />
            <input
              value={query}
              onChange={(event) => handleSearch(event.target.value)}
              placeholder="搜索图标（中文、英文名称或关键词）..."
              aria-label="搜索图标"
              className="rune-input w-full pl-8 pr-2 py-1.5 text-xs"
            />
          </div>

          <div className={`min-h-[26px] rounded-md px-1.5 py-1 flex items-center justify-center text-center text-[10px] leading-tight break-all bg-[rgba(210,210,220,0.05)] ${previewIconName ? 'font-semibold text-[var(--moon)]' : 'text-[var(--moon-dim)]'}`}>
            {previewIconName ? `图标名：${getLucideIconLabel(previewIconName)} (${previewIconName})` : '鼠标悬停图标可查看名称'}
          </div>

          <div
            ref={scrollContainerRef}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            className="relative overflow-y-auto rounded-lg border border-[var(--glass-border)] bg-[rgba(210,210,220,0.04)] p-1 scroll-p-1"
            style={{ height: ICON_VIEWPORT_HEIGHT }}
          >
            {filteredIconNames.length ? (
              <div className="relative" style={{ height: rowCount * ICON_ROW_HEIGHT - ICON_GAP }}>
                {Array.from({ length: endRow - startRow }, (_, rowOffset) => {
                  const rowIndex = startRow + rowOffset;
                  const rowIcons = filteredIconNames.slice(
                    rowIndex * ICON_COLUMNS,
                    rowIndex * ICON_COLUMNS + ICON_COLUMNS,
                  );

                  return (
                    <div
                      key={rowIndex}
                      className="absolute inset-x-0 grid items-center justify-center"
                      style={{ ...ICON_GRID, top: rowIndex * ICON_ROW_HEIGHT, height: ICON_BUTTON_SIZE }}
                    >
                      {rowIcons.map((iconName) => renderIconButton(iconName))}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-[var(--moon-faint)]">
                没有匹配的图标
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
