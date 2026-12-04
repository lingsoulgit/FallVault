import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, Globe } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { DOMAIN_INITIAL_ICON, getDomainInitialIconUrl } from '@/lib/entryIcon';
import { fetchIconData, getCachedIcons } from '@/lib/iconStore';

interface WebsiteIconPickerProps {
  website: string;
  selectedIcon: string | null;
  isEn?: boolean;
  onWebsiteChange: (website: string) => void;
  onSelect: (url: string, previewUrl?: string) => void;
  onTitle?: (website: string, title: string) => void;
  onCandidatesChange?: (website: string, images: string[]) => void;
}

interface IconCandidate {
  url: string;
  label: string;
  priority: number;
  size?: number;
  provider?: string;
  imageUrl?: string;
}

function parseWebsiteUrl(website: string): URL | null {
  const value = website.trim();
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

export function WebsiteIconPicker({
  website, selectedIcon, isEn = false, onWebsiteChange, onSelect, onTitle, onCandidatesChange,
}: WebsiteIconPickerProps) {
  const inputId = useId();
  const [candidates, setCandidates] = useState<IconCandidate[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [hasFetched, setHasFetched] = useState(false);
  const requestId = useRef(0);
  const candidatesWebsite = useRef(website);
  const cancellations = useRef<(() => void)[]>([]);
  const parsedWebsite = parseWebsiteUrl(website);
  const domainLabels = parsedWebsite?.hostname.split('.') ?? [];
  const hasCompleteDomain = domainLabels.length > 1
    && domainLabels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    && /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(domainLabels[domainLabels.length - 1]);

  const fallbackIcon: IconCandidate = {
    url: DOMAIN_INITIAL_ICON,
    imageUrl: getDomainInitialIconUrl(website) || undefined,
    label: isEn ? 'Initial' : '首字母', priority: 8,
  };
  const displayedCandidates = hasCompleteDomain ? [...candidates, fallbackIcon] : [];

  useLayoutEffect(() => {
    onCandidatesChange?.(website.trim(), candidatesWebsite.current === website ? candidates.flatMap((candidate) =>
      candidate.imageUrl?.startsWith('data:image/') ? [candidate.imageUrl] : []) : []);
  }, [candidates, website, onCandidatesChange]);

  function cancelRequests() {
    requestId.current++;
    cancellations.current.forEach((cancel) => cancel());
    cancellations.current = [];
  }

  async function fetchIcons(force = false) {
    cancelRequests();
    setCandidates([]);
    setError('');
    setHasFetched(false);
    const requestedWebsite = website.trim();
    const parsed = parsedWebsite;
    if (!parsed || !hasCompleteDomain) {
      setError(isEn ? 'Enter a complete, valid website address' : '请输入完整且有效的网站地址');
      return;
    }

    if (!force) {
      setBusy(true);
      const cacheRequest = requestId.current;
      const cached = await getCachedIcons(website).catch(() => []);
      if (cacheRequest !== requestId.current) return;
      if (cached.length) {
        setCandidates(cached);
        setBusy(false);
        setHasFetched(true);
        return;
      }
    }
    const cleanDomain = parsed.hostname.replace(/^www\./, '');
    const rootUrl = new URL(parsed.origin);
    rootUrl.hostname = cleanDomain;
    const sources: IconCandidate[] = [
      { url: `${parsed.origin}/favicon.ico`, label: isEn ? 'Website' : '网站图标', priority: 3 },
      { url: `${rootUrl.origin}/favicon.ico`, label: isEn ? 'Root domain' : '主域图标', priority: 3 },
      { url: `${parsed.origin}/apple-touch-icon.png`, label: 'Apple Touch', priority: 4 },
      { url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(cleanDomain)}&sz=128`, label: 'Google', provider: 'google', priority: 5 },
      { url: `https://icons.duckduckgo.com/ip3/${cleanDomain}.ico`, label: 'DuckDuckGo', provider: 'duckduckgo', priority: 6 },
      { url: `https://icon.horse/icon/${cleanDomain}/128?fallback=404`, label: 'Icon Horse', priority: 7 },
    ];
    const currentRequest = requestId.current;
    const requestedSources = new Map<string, IconCandidate>();
    const sortCandidates = (items: IconCandidate[]) => items.sort((a, b) => a.priority - b.priority || (b.size || 0) - (a.size || 0));
    setBusy(true);
    const loadIcon = (source: IconCandidate): Promise<void> => {
      const existing = requestedSources.get(source.url);
      if (existing) {
        if (source.priority < existing.priority || (source.priority === existing.priority && (source.size || 0) > (existing.size || 0))) {
          Object.assign(existing, source, { size: Math.max(existing.size || 0, source.size || 0) });
          setCandidates((prev) => sortCandidates(prev.map((item) => item.url === source.url ? { ...existing } : item)));
        }
        return Promise.resolve();
      }
      requestedSources.set(source.url, source);
      return new Promise<void>((resolve) => {
        const image = new Image();
        let done = false;
        const finish = (ok: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timeout);
          image.onload = null;
          image.onerror = null;
          if (ok && requestId.current === currentRequest) {
            source.size = Math.max(source.size || 0, Math.min(image.naturalWidth, image.naturalHeight));
            setCandidates((prev) => sortCandidates([...prev, { ...source }]));
          }
          resolve();
        };
        const timeout = setTimeout(() => finish(false), 10000);
        image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0);
        image.onerror = () => finish(false);
        cancellations.current.push(() => finish(false));
        void fetchIconData(source.url, source.provider, cleanDomain)
          .then((dataUrl) => {
            if (done || requestId.current !== currentRequest) return;
            if (!dataUrl) { finish(false); return; }
            source.imageUrl = dataUrl;
            image.src = dataUrl;
          }).catch((error) => {
            console.warn(`Icon fetch failed (${source.label}):`, error);
            finish(false);
          });
      });
    };
    const imageRequests = sources.map(loadIcon);
    type Metadata = { title: string | null; icons: { url: string; kind: string; size: number }[] };
    const metadataRequest = new Promise<Metadata | null>((resolve) => {
      let done = false;
      const finish = (metadata: Metadata | null) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        resolve(metadata);
      };
      const fail = (cause: unknown) => {
        if (done) return;
        if (requestId.current === currentRequest) console.warn('Website metadata fetch failed:', cause);
        finish(null);
      };
      const timeout = setTimeout(() => fail('request timed out'), 10000);
      cancellations.current.push(() => finish(null));
      void invoke<Metadata>('fetch_website_metadata', { url: parsed.href })
        .then(finish).catch(fail);
    }).then(async (metadata) => {
      if (!metadata || requestId.current !== currentRequest) return;
      if (metadata.title) onTitle?.(requestedWebsite, metadata.title);
      await Promise.all(metadata.icons.map((icon) => loadIcon({
        url: icon.url,
        label: icon.kind === 'favicon' ? (isEn ? 'Declared icon' : '网站声明') : (isEn ? 'Declared Apple' : 'Apple 声明'),
        priority: icon.kind === 'favicon' ? 1 : 2,
        size: icon.size,
      })));
    });
    await Promise.all([...imageRequests, metadataRequest]);
    if (requestId.current !== currentRequest) return;
    cancellations.current = [];
    setBusy(false);
    setHasFetched(true);
  }

  useEffect(() => {
    candidatesWebsite.current = website;
    cancelRequests();
    setCandidates([]);
    setError('');
    setBusy(false);
    setHasFetched(false);
    const currentRequest = requestId.current;
    if (hasCompleteDomain) {
      void getCachedIcons(website).then((cached) => {
        if (requestId.current !== currentRequest) return;
        setCandidates(cached);
        setHasFetched(cached.length > 0);
      }).catch((error) => console.warn('Local icon lookup failed:', error));
    }
    return cancelRequests;
  }, [website]);

  return (
    <div>
      <label htmlFor={inputId} className="text-xs text-[var(--moon-faint)] mb-1 block">
        {isEn ? 'Website' : '网站地址'}
      </label>
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          <Globe size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--moon-faint)]" />
          <input id={inputId} value={website}
            onChange={(event) => {
              cancelRequests();
              setCandidates([]);
              setError('');
              setBusy(false);
              setHasFetched(false);
              onWebsiteChange(event.target.value);
            }}
            placeholder="example.com 或 https://..." className="rune-input w-full pl-9 pr-3 py-2.5 text-sm" />
        </div>
        <button type="button" onClick={() => fetchIcons(hasFetched)} disabled={busy || !hasCompleteDomain}
          className="rune-btn px-3 py-2 text-xs whitespace-nowrap disabled:opacity-40">
          {busy ? (isEn ? 'Fetching...' : '获取中...') : (hasFetched ? (isEn ? 'Fetch again' : '重新获取') : (isEn ? 'Fetch icons' : '获取图标'))}
        </button>
      </div>

      <div role="status" aria-live="polite" className="mt-2 text-xs text-[var(--moon-dim)]">
        {error || (busy
          ? (isEn ? 'Fetching icons. Select any icon as it becomes available.' : '正在获取图标，已加载的图标可直接选择。')
          : candidates.length > 0
            ? (isEn ? 'Select an icon to apply it to this account.' : '点击下方图标应用到账号。')
            : hasFetched
              ? (isEn ? 'No website icon found. Select the generated initial icon or upload an image.' : '未获取到网站图标，可选择下方首字母图标或手动上传。')
              : '')}
      </div>
      {displayedCandidates.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={isEn ? 'Available website icons' : '可选网站图标'}>
          {displayedCandidates.map((candidate) => {
            const selected = selectedIcon === candidate.url;
            return (
              <button key={candidate.url} type="button" onClick={() => onSelect(candidate.url, candidate.imageUrl)}
                aria-label={`${isEn ? 'Select' : '选择'} ${candidate.label}`} aria-pressed={selected}
                className={`relative flex w-[84px] flex-col items-center gap-2 rounded-xl border p-2 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--mint)] ${selected
                  ? 'border-[var(--mint)] bg-[var(--mint-dim)] text-[var(--mint)]'
                  : 'border-[rgba(192,200,216,0.2)] text-[var(--moon-dim)] hover:border-[var(--mint)]'}`}>
                <img src={candidate.imageUrl || candidate.url} alt="" className="h-9 w-9 object-contain"
                  onError={() => setCandidates((prev) => prev.filter((item) => item.url !== candidate.url))} />
                <span className="w-full truncate text-[10px]">{candidate.label}</span>
                {selected && <Check size={12} className="absolute right-1 top-1" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
