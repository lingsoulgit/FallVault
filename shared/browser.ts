export type FillMode = 'login' | 'username' | 'password' | 'otp';
export type BrowserClient = {
  browser: string;
};
export type VaultRequest =
  | { action: 'probe' }
  | { action: 'ping'; client?: BrowserClient }
  | { action: 'list'; origin: string; client?: BrowserClient }
  | { action: 'search'; origin: string; query: string; client?: BrowserClient }
  | { action: 'fill'; origin: string; id: number; mode: FillMode; approval?: string; client?: BrowserClient }
  | { action: 'associate'; origin: string; id: number; approval: string; client?: BrowserClient };

export interface Account {
  id: number;
  title: string;
  username: string;
  hasPassword: boolean;
  hasOtp: boolean;
  candidate?: { related?: string; rule?: string; primary: string | null; approval: string };
}

export type Fields = { username?: string; password?: string; otp?: string };
export type VaultReply =
  | { connected: true; locked: boolean; pairingId?: string }
  | { accounts: Account[]; pairingId?: string; more?: boolean }
  | { fields: Fields; association?: string }
  | { associated: true }
  | { error: string; pairingId?: string };

export function httpsOrigin(website: string): string | null {
  if (typeof website !== 'string') return null;
  const value = website.trim();
  if (!value || /[\\\s]/.test(value) || value.startsWith('/')) return null;
  try {
    const address = value.replace(/^https:\/\//i, '');
    const authority = address.split(/[/?#]/, 1)[0];
    if (!authority || /[@%*{}]/.test(authority) || authority.endsWith(':')) return null;
    const url = new URL('https://' + address);
    if (url.username || url.password || /[*{}]/.test(url.hostname) || url.hostname.length > 253 ||
        url.hostname.split('.').some(label => label.length > 63)) return null;
    return url.origin;
  } catch {
    return null;
  }
}
