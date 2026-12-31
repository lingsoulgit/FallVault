// Desktop adapter. Keep the popup independent of vault SQL and cryptography.
import { browserRequest, type CredentialChange } from '../../src/lib/browserVault.ts';
import type { SpaceOption, SpaceReply, SpaceRequest } from './spaces.ts';

type Vault = Parameters<typeof browserRequest>[1];
type Row = Awaited<ReturnType<Vault['select']>>[number] & { space_id: number };
type SpaceVault = Omit<Vault, 'select' | 'commit'> & {
  spaces: () => Promise<SpaceOption[]>;
  select: (sql: string, params: number[]) => Promise<Row[]>;
  commit: (change: CredentialChange & { space_id: number }, salt: string) => ReturnType<Vault['commit']>;
};

export async function spaceRequest(req: SpaceRequest, vault: SpaceVault): Promise<SpaceReply> {
  if (req?.action === 'ping' || req?.action === 'probe') {
    return { connected: true, locked: !vault.unlocked() };
  }
  if (!vault.unlocked()) return { error: 'locked' };
  if (!req || (req.spaceId !== undefined && (!Number.isSafeInteger(req.spaceId) || req.spaceId < 1))) {
    return { error: 'invalid' };
  }
  try {
    const spaces = (await vault.spaces()).map(({ id, name }) => ({ id, name }));
    if (!vault.unlocked()) return { error: 'locked' };
    const names = new Map(spaces.map(s => [s.id, s.name]));
    const { spaceId } = req;
    if (spaceId !== undefined && !names.has(spaceId)) return { error: 'mismatch' };

    const owners = new Map<number, number>();
    const label = <T extends { id: number }>(item: T) => {
      const owner = owners.get(item.id)!;
      return { ...item, spaceId: owner, spaceName: names.get(owner) };
    };
    // A generic save has no target ID to distinguish two empty spaces. Scope
    // its one-use approval too. Card edits reuse the original fill approval.
    const generic = (req.action === 'prepareSave' || req.action === 'save') && req.targetId === undefined;
    const reply = await browserRequest(req, {
      ...vault,
      pairing: generic && vault.pairing ? JSON.stringify([vault.pairing, spaceId]) : vault.pairing,
      select: async (sql, params) => {
        // browserRequest projects only the fields needed for this action. Keep
        // its ordering and apply the space filter before decryption and limits.
        const query = sql.replace(/^SELECT /, 'SELECT space_id, ');
        const rows = spaceId === undefined ? await vault.select(query, params) : await vault.select(
          'WITH entries AS (SELECT * FROM main.entries WHERE space_id = ?) ' + query, [spaceId, ...params]);
        for (const row of rows) {
          if (!names.has(row.space_id)) throw new Error('Unknown space');
          owners.set(row.id, row.space_id);
        }
        return rows;
      },
      execute: (sql, params) => {
        const owner = req.action === 'associate' && owners.get(req.id);
        if (!owner) return Promise.resolve({ rowsAffected: 0 });
        return vault.execute(sql + ' AND space_id = ?', [...params, owner]);
      },
      commit: (change, salt) => {
        if (change.kind === 'update') {
          const owner = owners.get(change.id);
          return owner ? vault.commit({ ...change, space_id: owner }, salt) : Promise.resolve(null);
        }
        // Old clients prepare across all spaces. Their new entries belong to
        // the permanent default, whose last ID may differ from the global one.
        const destination = spaceId ?? 1;
        let last_id = 0;
        for (const [id, owner] of owners) if (owner === destination && id > last_id) last_id = id;
        return vault.commit({ ...change, space_id: destination, last_id }, salt);
      },
    });
    if (!vault.unlocked()) return { error: 'locked' };
    if ('accounts' in reply) return { ...reply, spaces, accounts: reply.accounts.map(label) };
    if ('draft' in reply) {
      const choices = reply.draft.choices.map(label);
      return { draft: { ...reply.draft, choices, spaces, spaceId: spaceId ?? (generic ? 1 : choices[0]?.spaceId) } };
    }
    return reply;
  } catch {
    return { error: vault.unlocked() ? 'failed' : 'locked' };
  }
}
