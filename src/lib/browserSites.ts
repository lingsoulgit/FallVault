import { parse } from 'tldts';
import { httpsOrigin } from '../../shared/browser.ts';

export const maxSites = 100;

// Exact entries store only the HTTPS origin. Patterns use a single variable
// in the first DNS label and can only suggest an account, never authorize it.
export function normalizeSite(input: string): string | null {
  const value = input.trim().replace(/^https:\/\//i, '');
  if (!/[*{}]/.test(value.split(/[/?#]/, 1)[0])) return httpsOrigin(input);
  const parts = /^([a-z0-9-]*)(\*|\{数字\})([a-z0-9-]*)((?:\.[a-z0-9-]+)+)(:\d{1,5})?\/?$/i.exec(value);
  if (!parts) return null;
  const [, prefix, token, suffix, domain, port = ''] = parts;
  if (domain.split('.').length < 3 && !prefix && !suffix) return null;
  const sample = (prefix + 'x' + suffix + domain).toLowerCase();
  if (sample.length > 253 || !sample.split('.').every(validLabel) || !/[a-z]$/i.test(domain)) return null;
  const origin = httpsOrigin(sample + port);
  if (!origin || new URL(origin).hostname !== sample) return null;
  return (prefix + token + suffix + domain).toLowerCase() + (new URL(origin).port ? ':' + new URL(origin).port : '');
}

function validLabel(label: string) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label);
}

export function readSites(raw?: string): string[] {
  if (!raw) return [];
  const sites: unknown = JSON.parse(raw);
  if (!Array.isArray(sites) || sites.length > maxSites || !sites.every(site =>
    typeof site === 'string' && normalizeSite(site) === site)) throw new Error('Invalid browser sites');
  return sites;
}

// Use the private PSL section too, so tenants on shared hosting stay separate.
export function siteGroup(origin: string) {
  const { hostname, port } = new URL(origin);
  const { domain, isIcann, isPrivate } = parse(hostname, { allowPrivateDomains: true, extractHostname: false });
  return domain && (isIcann || isPrivate) ? domain + ':' + port : null;
}

export function matchSite(primary: string, sites: string[], origin: string, group = siteGroup(origin)) {
  const main = httpsOrigin(primary);
  if (main === origin || sites.includes(origin)) return 'exact';
  if (group) {
    const related = [main, ...sites].find(site => site?.startsWith('https://') && siteGroup(site) === group);
    if (related) return { related };
  }
  const host = origin.slice('https://'.length);
  const rule = sites.find(site => {
    const token = site.includes('*') ? '*' : '{数字}';
    if (!site.includes(token)) return false;
    const [start, end] = site.split(token);
    if (!host.startsWith(start) || !host.endsWith(end)) return false;
    const variable = host.slice(start.length, -end.length);
    return validLabel(host.split('.')[0]) &&
      (token === '*' ? /^[a-z0-9-]+$/ : /^[0-9]+$/).test(variable);
  });
  return rule ? { rule } : undefined;
}
