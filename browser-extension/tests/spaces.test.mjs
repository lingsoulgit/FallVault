import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { BrowserApprovals } from '../../src/lib/browserVault.ts';
import { spaceRequest } from '../src/spaceBridge.ts';

const origin = 'https://account.example.org';
const list = { action: 'list', origin };
const prepare = { action: 'prepareSave', origin };
const save = { action: 'save', origin, username: 'alice', title: 'Login', password: 'replacement' };
const fill = { action: 'fill', origin, mode: 'login', id: 2 };
const schema = readFileSync(new URL('../../src/lib/db.ts', import.meta.url), 'utf8')
  .split('const INIT_SQL = `')[1].split('`;')[0];

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(schema);
  db.exec(`INSERT INTO spaces(name) VALUES ('Work'), ('Other');
    INSERT INTO entries(space_id,title,website,browser_sites,username,password) VALUES
      (1,'Login','${origin}','[]','alice','personal'),
      (2,'Login','https://other.example.org','["${origin}"]','alice','work'),
      (2,'Login','${origin}','[]','alice','second')`);
  const writes = [];
  const decrypted = [];
  const vault = {
    pairing: 'paired', approvals: new BrowserApprovals(), unlocked: () => true,
    salt: async () => 'active', encrypt: async value => 'encrypted:' + value,
    decrypt: async value => { decrypted.push(value); return value; },
    spaces: async () => db.prepare('SELECT * FROM spaces ORDER BY sort_order, id').all(),
    select: async (sql, params) => db.prepare(sql).all(...params),
    execute: async (sql, params) => ({ rowsAffected: db.prepare(sql).run(...params).changes }),
    associated() {},
    commit: async change => { writes.push(change); return change.id ?? 4; },
  };
  return { db, vault, writes, decrypted, request: req => spaceRequest(req, vault) };
}

test('all spaces retain distinct matches, and filtering precedes decryption and the search cap', async t => {
  const { request, db, decrypted } = fixture(t);
  const reply = await request(list);
  assert.deepEqual(reply.accounts.map(a => [a.id, a.spaceId, a.spaceName]),
    [[1, 1, '默认空间'], [2, 2, 'Work'], [3, 2, 'Work']]);
  assert.deepEqual(reply.spaces[2], { id: 3, name: 'Other' });
  assert.deepEqual(decrypted, ['alice', 'alice', 'alice']);
  assert.equal((await request({ ...list, spaceId: 3 })).accounts.length, 0);
  for (let i = 0; i < 31; i++) db.exec("INSERT INTO entries(title, username, is_favorite) VALUES ('Login','other',1)");
  decrypted.length = 0;
  const search = await request({ action: 'search', origin, query: 'login', spaceId: 2 });
  assert.deepEqual(search.accounts.map(a => a.id), [2, 3]);
  assert.deepEqual(decrypted, ['alice', 'alice']);
  assert.equal(search.more, undefined);
  assert.equal((await request({ ...fill, spaceId: 1 })).error, 'mismatch');
  assert.equal((await request({ ...fill, spaceId: 2 })).fields.password, 'work');
  assert.equal((await request(fill)).fields.password, 'work');
});

test('duplicate checks and one-use approvals are scoped even with no matches in either space', async t => {
  const { request, db, writes } = fixture(t);
  db.exec("INSERT INTO spaces(name) VALUES ('Empty')");
  const { draft } = await request({ ...prepare, spaceId: 3 });
  assert.deepEqual(draft.choices, []);
  const req = { ...save, approval: draft.approval };
  assert.equal((await request({ ...req, spaceId: 4 })).error, 'mismatch');
  assert.equal((await request({ ...req, spaceId: 3 })).saved, 'created');
  assert.equal((await request({ ...req, spaceId: 3 })).error, 'mismatch');
  assert.equal(writes[0].space_id, 3);
  assert.equal(writes[0].last_id, 0);
  const work = await request({ ...prepare, spaceId: 2 });
  assert.deepEqual(work.draft.choices.map(c => [c.id, c.spaceName]), [[2, 'Work'], [3, 'Work']]);
  assert.equal((await request({ ...save, spaceId: 2, approval: work.draft.approval })).error, 'mismatch');
  const fresh = await request({ ...prepare, spaceId: 2 });
  assert.equal((await request({ ...save, spaceId: 2, id: 3, approval: fresh.draft.approval })).saved, 'updated');
  assert.deepEqual(writes.map(c => [c.space_id, c.id]), [[3, undefined], [2, 3]]);
});

test('card updates, recommendations and associations stay on the selected row and space', async t => {
  const { request, writes, db } = fixture(t);
  const site = 'https://new.example.org';
  const account = (await request({ ...list, origin: site })).accounts.find(a => a.id === 2);
  const candidate = account.candidate.approval;
  const target = { origin: site, spaceId: 2, targetId: 2 };
  const { draft } = await request({ ...prepare, ...target, candidate });
  assert.equal(draft.choices[0].spaceName, 'Work');
  assert.equal((await request({ ...save, ...target, id: 2, approval: draft.approval })).saved, 'updated');
  assert.equal(writes[0].space_id, 2);
  const result = await request({ ...fill, origin: site, spaceId: 2, approval: candidate });
  const link = { action: 'associate', id: 2, origin: site, approval: result.association };
  assert.equal((await request({ ...link, spaceId: 1 })).error, 'mismatch');
  assert.equal((await request({ ...link, spaceId: 2 })).associated, true);
  const edit = await request({ ...prepare, targetId: 2, spaceId: 2 });
  db.exec('UPDATE entries SET space_id=1 WHERE id=2');
  assert.equal((await request({ ...save, spaceId: 2, targetId: 2, id: 2, approval: edit.draft.approval })).error, 'mismatch');
  assert.equal(writes.length, 1);
});

test('legacy creates use the default space, invalid or deleted spaces never fall back', async t => {
  const { request, vault, db, writes } = fixture(t);
  const { draft } = await request(prepare);
  assert.equal((await request({ ...save, username: 'new', approval: draft.approval })).saved, 'created');
  assert.equal(writes[0].space_id, 1);
  assert.equal(writes[0].last_id, 1);
  for (const spaceId of [null, 0, -1, 1.5, '1']) {
    assert.equal((await request({ ...prepare, spaceId })).error, 'invalid');
  }
  const fresh = await request({ ...prepare, spaceId: 3 });
  db.exec('DELETE FROM spaces WHERE id=3');
  assert.equal((await request({ ...save, spaceId: 3, approval: fresh.draft.approval })).error, 'mismatch');
  assert.equal(writes.length, 1);
  vault.unlocked = () => false;
  assert.deepEqual(await request(list), { error: 'locked' });
  assert.deepEqual(await request({ action: 'probe' }), { connected: true, locked: true });
});
