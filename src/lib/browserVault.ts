import { httpsOrigin, type VaultRequest, type VaultReply, type Fields } from '../../shared/browser.ts';
import { matchSite, readSites, maxSites, siteGroup } from './browserSites.ts';
import { generateTotp } from './totp.ts';

type Row = {
  id: number;
  title: string;
  username: string;
  website: string;
  browser_sites: string;
  has_password: number;
  has_otp: number;
  password?: string;
  totp_secret?: string;
};

// Only keep short-lived approval handles in the current unlock session.
// Bind them to the authenticated pairing and to the account shown in the popup.
export class BrowserApprovals {
  private pending = new Map<string, { scope: string; expires: number }>();

  issue(scope: string) {
    const now = Date.now();
    for (const [key, value] of this.pending) {
      if (value.expires <= now || this.pending.size >= 512) this.pending.delete(key);
    }
    const key = crypto.randomUUID();
    this.pending.set(key, { scope, expires: now + 120_000 });
    return key;
  }

  take(key: string, scope: string) {
    const value = this.pending.get(key);
    if (!value || value.scope !== scope || Date.now() >= value.expires) return false;
    return this.pending.delete(key);
  }
}

interface Vault {
  approvals: BrowserApprovals;
  pairing: string;
  execute: (sql: string, params: (string | number)[]) => Promise<{ rowsAffected: number }>;
  associated: (id: number, sites: string) => void;
  select: (sql: string, params: number[]) => Promise<Row[]>;
  decrypt: (value: string) => Promise<string>;
  unlocked: () => boolean;
}

export async function browserRequest(req: VaultRequest, vault: Vault): Promise<VaultReply> {
  if (req?.action === 'probe' || req?.action === 'ping') {
    return { connected: true, locked: !vault.unlocked() };
  }
  const locked = { error: 'locked' };
  if (!vault.unlocked()) return locked;
  if (!req || typeof req.origin !== 'string' || httpsOrigin(req.origin) !== req.origin) {
    return { error: 'invalid' };
  }
  const scope = (row: Row, purpose: 'fill' | 'associate') => JSON.stringify([
    vault.pairing, purpose, req.origin, row.id, row.title, row.website, row.browser_sites, row.username,
  ]);
  try {
    if (req.action === 'list' || req.action === 'search') {
      const search = req.action === 'search';
      const query = search && typeof req.query === 'string' ? req.query.trim().toLowerCase() : '';
      if (search && (!query || query.length > 128)) return { error: 'invalid' };
      const rows = await vault.select(
        `SELECT id, title, website, browser_sites, username, length(password)>0 AS has_password,
                length(totp_secret)>0 AS has_otp
         FROM entries WHERE deleted_at IS NULL
         ORDER BY is_favorite DESC, sort_order, id`, []
      );
      const group = siteGroup(req.origin);
      const accounts = [];
      let more = false;
      for (const row of rows) {
        if (!vault.unlocked()) return locked;
        let sites: string[];
        try { sites = readSites(row.browser_sites); } catch { sites = []; }
        const match = matchSite(row.website, sites, req.origin, group);
        if (!search && !match) continue;
        let username: string;
        try { username = row.username ? await vault.decrypt(row.username) : ''; }
        catch { if (search) continue; throw new Error('failed'); }
        if (!vault.unlocked()) return locked;
        if (search && ![row.title, username, row.website, ...sites].some(s => s?.toLowerCase().includes(query))) continue;
        if (search && accounts.length >= 30) { more = true; break; }
        const account = {
          id: row.id, title: row.title, username,
          hasPassword: !!row.has_password, hasOtp: !!row.has_otp,
        };
        if (match === 'exact') accounts.push(account);
        else if (vault.pairing) accounts.push({ ...account, candidate: {
          ...match, primary: httpsOrigin(row.website), approval: vault.approvals.issue(scope(row, 'fill')),
        } });
      }
      return vault.unlocked() ? { accounts, ...(more && { more }) } : locked;
    }
    if ((req.action !== 'fill' && req.action !== 'associate') || !Number.isSafeInteger(req.id) || req.id < 1 ||
        (req.action === 'fill' && !['login', 'password', 'username', 'otp'].includes(req.mode))) return { error: 'invalid' };

    const [row] = await vault.select(
      'SELECT id, title, website, browser_sites, username, password, totp_secret FROM entries WHERE id = ? AND deleted_at IS NULL', [req.id]
    );
    if (!row) return { error: 'mismatch' };
    if (!vault.unlocked()) return locked;
    if (req.action === 'associate') {
      if (!vault.pairing || !vault.approvals.take(req.approval, scope(row, 'associate'))) return { error: 'mismatch' };
      const sites = readSites(row.browser_sites);
      if (sites.length >= maxSites) return { error: 'limit' };
      const next = JSON.stringify([...new Set([...sites, req.origin])]);
      const result = await vault.execute(
        `UPDATE entries SET browser_sites = ? WHERE id = ? AND deleted_at IS NULL
          AND website IS ? AND browser_sites = ? AND username IS ? AND title = ?`,
        [next, row.id, row.website, row.browser_sites, row.username, row.title]
      );
      if (!result.rowsAffected) return { error: 'mismatch' };
      vault.associated(row.id, next);
      return { associated: true };
    }
    if (req.approval !== undefined) {
      if (!vault.pairing || !vault.approvals.take(req.approval, scope(row, 'fill'))) return { error: 'mismatch' };
    } else if (httpsOrigin(row.website) !== req.origin && !readSites(row.browser_sites).includes(req.origin)) {
      return { error: 'mismatch' };
    }
    const fields: Fields = {};
    if (req.mode === 'otp') {
      if (!row.totp_secret) return { error: 'missing' };
      fields.otp = await generateTotp(await vault.decrypt(row.totp_secret));
    } else {
      if (req.mode !== 'password' && row.username) fields.username = await vault.decrypt(row.username);
      if (!vault.unlocked()) return locked;
      if (req.mode !== 'username' && row.password) fields.password = await vault.decrypt(row.password);
    }
    if (!vault.unlocked()) return locked;
    if (!Object.keys(fields).length) return { error: 'missing' };
    if (req.approval) {
      return { fields, association: vault.approvals.issue(scope(row, 'associate')) };
    }
    return { fields };
  } catch {
    return vault.unlocked() ? { error: 'failed' } : locked;
  }
}
