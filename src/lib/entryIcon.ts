import { convertFileSrc } from '@tauri-apps/api/core';

export const DOMAIN_INITIAL_ICON = 'domain-initial';
let iconDirectory = '';
const initials = new Map<string, string>();
const repairedFiles = new Map<string, number>();
export function getIconRevision(file = '') { return repairedFiles.get(file) || 0; }
export function markIconRepaired(file: string) {
  const revision = Math.max(Date.now(),getIconRevision(file)+1);
  repairedFiles.set(file,revision);return revision;
}
export function forgetIconRevision(file: string) { repairedFiles.delete(file); }
export function configureIconDirectory(directory: string) { iconDirectory = directory.replace(/[\\/]+$/, ''); }
export function isManagedIcon(icon: unknown): icon is string {
  return typeof icon === 'string' && /^icon_[a-f0-9]{64}\.(?:png|jpg|gif|ico|bmp|webp|avif|svg)$/.test(icon);
}
export function getWebsiteDomain(website: string): string {
  try {
    const value = website.trim();
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    const domain = url.hostname.replace(/^www\./, '');
    const labels = domain.split('.');
    return labels.length > 1 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
      && /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(labels[labels.length - 1]) ? domain : '';
  } catch { return ''; }
}

export function getDomainInitialIconUrl(website: string): string | null {
  try {
    const domain = getWebsiteDomain(website);
    if (!domain) return null;
    const initial = domain.charAt(0).toUpperCase();
    if (initials.has(initial)) return initials.get(initial)!;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#596580"/><text x="64" y="68" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif" font-size="72" font-weight="600" fill="white">${initial}</text></svg>`;
    const data = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    initials.set(initial, data);
    return data;
  } catch {
    return null;
  }
}

export function getEntryIconUrl(icon: string | null | undefined, website: string, file?: string | null, revision = 0): string | null {
  const local = file || '';
  if (local) {
    const path = isManagedIcon(local) && iconDirectory ? `${iconDirectory}\\${local}`
      : /^(?:[a-z]:[\\/]|\\\\|\/)/i.test(local) ? local : '';
    const version = Math.max(revision,getIconRevision(local));
    if (path) return convertFileSrc(path) + (version ? `?v=${version}` : '');
  }
  if (icon === DOMAIN_INITIAL_ICON) return getDomainInitialIconUrl(website);
  return null;
}
