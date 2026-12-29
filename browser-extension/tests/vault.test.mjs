import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSite, readSites, matchSite } from '../../src/lib/browserSites.ts';
import { browserRequest, BrowserApprovals } from '../../src/lib/browserVault.ts';
import { httpsOrigin } from '../../shared/browser.ts';
import { generateTotp, setTotpOffset } from '../../src/lib/totp.ts';

const origin = 'https://account.example.org';
const seed = 'JBSWY3DPEHPK3PXP';
const list = { action: 'list', origin };
const fill = { action: 'fill', origin, id: 1, mode: 'login' };

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE entries(id INTEGER, title TEXT, website TEXT, username TEXT, password TEXT, totp_secret TEXT, deleted_at TEXT, is_favorite INTEGER, sort_order INTEGER)');
  const insert = db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)');
  insert.run(1, 'A', 'account.example.org/sign-in', 'alice', 'dummy', seed, null);
  insert.run(2, 'B', origin, 'bob', '', '', null);
  insert.run(3, 'C', origin, 'deleted', 'xxx', seed, 'deleted');
  insert.run(4, 'D', origin + '.example.com', 'other', 'xxx', seed, null);
  db.exec("ALTER TABLE entries ADD COLUMN browser_sites TEXT NOT NULL DEFAULT '[]'");
  const decrypted = [];
  return {
    decrypted, db, approvals: new BrowserApprovals(), pairing: 'profile-a',
    execute: async (sql, params) => ({ rowsAffected: db.prepare(sql).run(...params).changes }),
    associated() {},
    unlocked: () => true,
    select: async (sql, params) => db.prepare(sql).all(...params),
    decrypt: async value => { decrypted.push(value); return value; },
  };
}

test('website matching requires exact HTTPS scheme, host and port', () => {
  assert.equal(httpsOrigin('ACCOUNT.example.org:443/login'), origin);
  for (const url of ['http://account.example.org', origin + '.invalid', origin + ':444', 'https://x@account.example.org',
    'https://sub.account.example.org', 'file:///foo', '//account.example.org', 'javascript:alert(1)', null]) {
    assert.notEqual(httpsOrigin(url), origin);
  }
});

test('real SQL excludes deleted and other origins, list never decrypts passwords or seeds', async () => {
  const vault = fixture();
  assert.deepEqual(await browserRequest({ action: 'probe' }, vault), { connected: true, locked: false });
  assert.deepEqual(await browserRequest({ action: 'ping' }, vault), { connected: true, locked: false });
  const { accounts } = await browserRequest(list, vault);
  assert.deepEqual(accounts, [
    { id: 1, title: 'A', username: 'alice', hasPassword: true, hasOtp: true },
    { id: 2, title: 'B', username: 'bob', hasPassword: false, hasOtp: false },
  ]);
  assert.deepEqual(vault.decrypted, ['alice', 'bob']);
  for (const id of [3, 4, 88]) {
    assert.deepEqual(await browserRequest({ ...fill, id }, vault), { error: 'mismatch' });
  }
  vault.db.exec("UPDATE entries SET website='https://other.example' WHERE id=1");
  assert.deepEqual(await browserRequest(fill, vault), { error: 'mismatch' });
  assert.deepEqual(vault.decrypted, ['alice', 'bob']);
});

test('only selected fields are decrypted, TOTP honours the desktop offset', async () => {
  const vault = fixture();
  assert.deepEqual(await browserRequest(fill, vault), { fields: { username: 'alice', password: 'dummy' } });
  assert.deepEqual(await browserRequest({ ...fill, mode: 'username' }, vault), { fields: { username: 'alice' } });
  assert.deepEqual(await browserRequest({ ...fill, mode: 'password' }, vault), { fields: { password: 'dummy' } });
  assert.deepEqual(vault.decrypted, ['alice', 'dummy', 'alice', 'dummy']);
  setTotpOffset(65);
  const before = Math.floor(Date.now() / 1000);
  const result = await browserRequest({ ...fill, mode: 'otp' }, vault);
  const after = Math.floor(Date.now() / 1000);
  setTotpOffset(0);
  assert.ok([await generateTotp(seed, before + 65), await generateTotp(seed, after + 65)].includes(result.fields.otp));
  assert.deepEqual(Object.keys(result.fields), ['otp']);
});

test('lock before or during a request, invalid inputs and decryption failures return no fields', async () => {
  const vault = fixture();
  for (const req of [null, { ...fill, origin: null }, { ...fill, mode: 'all' }, { ...fill, id: -1 },
    { ...list, origin: origin + '/path' }, { ...fill, action: 'save' }]) {
    assert.deepEqual(await browserRequest(req, vault), { error: 'invalid' });
  }
  vault.unlocked = () => false;
  assert.deepEqual(await browserRequest({ action: 'probe' }, vault), { connected: true, locked: true });
  assert.deepEqual(await browserRequest({ action: 'ping' }, vault), { connected: true, locked: true });
  assert.deepEqual(await browserRequest(list, vault), { error: 'locked' });
  assert.deepEqual(vault.decrypted, []);
  vault.unlocked = () => !vault.decrypted.length;
  assert.deepEqual(await browserRequest(fill, vault), { error: 'locked' });
  assert.deepEqual(vault.decrypted, ['alice']);
  vault.unlocked = () => true;
  vault.decrypt = async () => { throw Error('private'); };
  assert.deepEqual(await browserRequest(fill, vault), { error: 'failed' });
});

test('digit and wildcard suggestions respect DNS boundaries, scheme and port', () => {
  const rules = ['{数字}-sakuracat.com', 'sakuracat-cn{数字}.com', 'c{数字}-sakuracat.com',
    '*.example.org:8443', 'test-*.example.net'].map(normalizeSite);
  assert.ok(rules.every(Boolean));
  const match = host => matchSite('', rules, 'https://' + host);
  for (const host of ['114514-sakuracat.com', 'sakuracat-cn1.com', 'sakuracat-cn2.com',
    'c3-sakuracat.com', 'c4-sakuracat.com', 'c44-sakuracat.com', 'login.example.org:8443', 'test-1.example.net']) assert.ok(match(host), host);
  for (const host of ['c-sakuracat.com', 'fake-sakuracat.com', 'c3-sakuracat.com.evil.com',
    'c3-sakuracat.com:8443', 'test-.example.net', 'a.b.example.org:8443', 'a.example.org']) assert.equal(match(host), undefined, host);
  for (const rule of ['*', '*.com', '**.example.org', '*.*.com', 'http://foo.org', 'https://a@b.com',
    'file:///abc', 'https://https://example.org', 'https://%2A.example.org', 'https://*.example.org/path', 'foo{.*}.com', 'https://*.example.org:99999']) assert.equal(normalizeSite(rule), null, rule);
  assert.equal(normalizeSite('HTTPS://ACCOUNT.Example.org:443/login'), origin);
  assert.equal(httpsOrigin('https://*.example.org'), null);
  assert.equal(httpsOrigin('https://c{数字}-example.com'), null);
  assert.equal(httpsOrigin('https://' + 'a'.repeat(64) + '.example.org'), null);
  assert.throws(() => readSites('["*"]'));
});

test('related HTTPS sites share a registrable domain, not a public or private suffix or a port', () => {
  const related = (a, b) => matchSite(a, [], 'https://' + b);
  assert.deepEqual(related('https://manage.aiglobalpay.com/', 'test-gl.aiglobalpay.com'),
    { related: 'https://manage.aiglobalpay.com' });
  assert.deepEqual(related('example.com.cn', 'a.b.example.com.cn'), { related: 'https://example.com.cn' });
  assert.deepEqual(related('a.tenant.github.io:8443', 'b.tenant.github.io:8443'),
    { related: 'https://a.tenant.github.io:8443' });
  for (const [saved, target] of [
    ['manage.aiglobalpay.com', 'test-gl.aiglobalpay.com.evil.org'],
    ['aiglobalpay.com', 'fake-aiglobalpay.com'],
    ['one.com.cn', 'two.com.cn'], ['co.uk', 'two.co.uk'], ['one.github.io', 'two.github.io'],
    ['foo.s3.amazonaws.com', 'bar.s3.amazonaws.com'], ['a.example.net', 'b.example.net:8443'],
    ['http://a.example.net', 'b.example.net'], ['a.company.internal', 'b.company.internal'],
    ['127.0.0.1', '127.0.0.2'], ['localhost', 'a.localhost'],
  ]) assert.equal(related(saved, target), undefined, target);
  const sites = ['https://a.example.org', '*.example.org'];
  assert.equal(matchSite('other.net', sites, sites[0]), 'exact');
  assert.deepEqual(matchSite('other.net', sites, 'https://b.example.org'), { related: sites[0] });
});

test('a sibling website needs confirmation and a successful fill acknowledgement before exact matching', async () => {
  const vault = fixture();
  vault.db.prepare('UPDATE entries SET website=? WHERE id=1').run('https://manage.aiglobalpay.com/');
  const target = 'https://test-gl.aiglobalpay.com';
  const atTarget = { ...list, origin: target };
  const { accounts } = await browserRequest(atTarget, vault);
  assert.equal(accounts.length, 1);
  const { candidate } = accounts[0];
  assert.equal(candidate.related, 'https://manage.aiglobalpay.com');
  assert.deepEqual(vault.decrypted, ['alice']);
  const request = { ...fill, origin: target };
  assert.equal((await browserRequest(request, vault)).error, 'mismatch');
  assert.equal((await browserRequest({ ...request, approval: candidate.approval, origin: 'https://another.aiglobalpay.com' }, vault)).error, 'mismatch');
  const reply = await browserRequest({ ...request, approval: candidate.approval }, vault);
  assert.equal(reply.fields.username, 'alice');
  assert.ok(reply.association);
  const row = () => vault.db.prepare('SELECT website,browser_sites FROM entries WHERE id=1').get();
  assert.equal(row().browser_sites, '[]');
  const ack = { action: 'associate', origin: target, id: 1, approval: reply.association };
  assert.equal((await browserRequest(ack, vault)).associated, true);
  assert.equal((await browserRequest(ack, vault)).error, 'mismatch');
  assert.deepEqual(JSON.parse(row().browser_sites), [target]);
  assert.equal(row().website, 'https://manage.aiglobalpay.com/');
  assert.equal((await browserRequest(atTarget, vault)).accounts[0].candidate, undefined);
  assert.equal((await browserRequest(request, vault)).fields.username, 'alice');
  assert.equal((await browserRequest({ ...request, origin: 'https://other.aiglobalpay.com' }, vault)).error, 'mismatch');
});

test('exact aliases work directly, rules need a one-time approval for this pairing and origin', async () => {
  const vault = fixture();
  const sites = ['https://login.example.net', 'c{数字}-example.com'];
  vault.db.prepare('UPDATE entries SET browser_sites=? WHERE id=1').run(JSON.stringify(sites));
  const alias = { ...fill, origin: sites[0] };
  assert.equal((await browserRequest(alias, vault)).fields.username, 'alice');
  const target = 'https://c36-example.com';
  const { accounts } = await browserRequest({ ...list, origin: target }, vault);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].candidate.rule, sites[1]);
  const request = { ...fill, origin: target, approval: accounts[0].candidate.approval };
  for (const bad of [{ approval: undefined }, { approval: 'fake' }, { id: 2 }, { origin: 'https://c5-example.com' }]) {
    assert.equal((await browserRequest({ ...request, ...bad }, vault)).error, 'mismatch');
  }
  assert.equal((await browserRequest(request, { ...vault, pairing: 'profile-b' })).error, 'mismatch');
  assert.equal((await browserRequest(request, vault)).fields.username, 'alice');
  assert.equal((await browserRequest(request, vault)).error, 'mismatch');
  assert.equal(vault.db.prepare('SELECT browser_sites FROM entries WHERE id=1').get().browser_sites, JSON.stringify(sites));
});

test('manual search skips trash and secrets, association requires a separate approval after fill', async () => {
  const vault = fixture();
  const target = 'https://new.example.net:8443';
  const search = { action: 'search', origin: target, query: 'ALICE' };
  assert.equal((await browserRequest({ ...search, query: ' ' }, vault)).error, 'invalid');
  assert.equal((await browserRequest({ ...search, query: 'dummy' }, vault)).accounts.length, 0);
  assert.equal((await browserRequest({ ...search, query: 'deleted' }, vault)).accounts.length, 0);
  const { accounts } = await browserRequest(search, vault);
  assert.equal(accounts.length, 1);
  assert.ok(!vault.decrypted.some(s => ['deleted', seed, 'dummy'].includes(s)));
  const approval = accounts[0].candidate.approval;
  const link = { action: 'associate', id: 1, origin: target, approval };
  assert.equal((await browserRequest(link, vault)).error, 'mismatch');
  const result = await browserRequest({ ...fill, origin: target, approval }, vault);
  assert.ok(result.association);
  assert.equal((await browserRequest({ ...list, origin: target }, vault)).accounts.length, 0);
  link.approval = result.association;
  assert.equal((await browserRequest({ ...link, id: 2 }, vault)).error, 'mismatch');
  assert.equal((await browserRequest(link, vault)).associated, true);
  assert.equal((await browserRequest(link, vault)).error, 'mismatch');
  assert.equal((await browserRequest({ ...fill, origin: target }, vault)).fields.username, 'alice');
  assert.equal((await browserRequest({ ...fill, origin: 'https://new.example.net' }, vault)).error, 'mismatch');
  assert.equal((await browserRequest(fill, vault)).fields.username, 'alice');
});

test('expired, locked or stale recommendations cannot release credentials', async () => {
  const vault = fixture();
  const target = 'https://new.example.org';
  const search = { action: 'search', origin: target, query: 'ALICE' };
  const approval = (await browserRequest(search, vault)).accounts[0].candidate.approval;
  const req = { ...fill, origin: target, approval };
  assert.equal((await browserRequest(req, { ...vault, unlocked: () => false })).error, 'locked');
  const original = Date.now;
  try {
    Date.now = () => original() + 121000;
    assert.equal((await browserRequest(req, vault)).error, 'mismatch');
  } finally { Date.now = original; }
  req.approval = (await browserRequest(search, vault)).accounts[0].candidate.approval;
  vault.db.exec("UPDATE entries SET website='different.org' WHERE id=1");
  assert.equal((await browserRequest(req, vault)).error, 'mismatch');
  assert.ok(!vault.decrypted.includes('dummy'));
});

function writer() {
  const vault = fixture();
  vault.writes = [];
  vault.salt = async () => 'current';
  vault.encrypt = async value => 'cipher:' + value;
  vault.commit = async (change, salt) => {
    assert.equal(salt, 'current');
    vault.writes.push(change);
    return change.kind === 'create' ? 5 : change.id;
  };
  return vault;
}
const prepare = { action: 'prepareSave', origin };
const save = { action: 'save', origin, username: 'alice', title: 'Example', password: 'new value' };

test('manual save offers only exact sites, creates encrypted fields and never echoes a password', async () => {
  const v = writer();
  const { draft } = await browserRequest(prepare, v);
  assert.deepEqual(draft.choices.map(c => c.id), [1, 2]);
  assert.deepEqual(v.decrypted, ['alice', 'bob']);
  assert.doesNotMatch(JSON.stringify(draft), /dummy|totp|password/);
  assert.equal(v.writes.length, 0);
  const req = { ...save, username: 'carol', approval: draft.approval };
  assert.deepEqual(await browserRequest(req, v), { saved: 'created', id: 5 });
  assert.deepEqual(v.writes, [{ kind: 'create', username: 'cipher:carol', title: 'Example',
    website: origin, password: 'cipher:new value', last_id: 4 }]);
  assert.deepEqual(await browserRequest(req, v), { error: 'mismatch' });
  assert.equal(v.writes.length, 1);
});

test('manual updates require the selected identity, preserve history, and skip identical passwords', async () => {
  const v = writer();
  const attempt = async fields => {
    const { draft } = await browserRequest(prepare, v);
    return browserRequest({ ...save, ...fields, approval: draft.approval }, v);
  };
  assert.deepEqual(await attempt({}), { error: 'mismatch' });
  assert.deepEqual(await attempt({ id: 2 }), { error: 'mismatch' });
  assert.deepEqual(await attempt({ id: 1, password: 'dummy' }), { saved: 'unchanged', id: 1 });
  assert.equal(v.writes.length, 0);
  assert.deepEqual(await attempt({ id: 1 }), { saved: 'updated', id: 1 });
  assert.equal(v.writes[0].history, 'cipher:dummy');
  assert.equal(v.writes[0].password, 'cipher:new value');
  assert.equal(v.writes[0].totp_secret, undefined);
  assert.deepEqual(await attempt({ id: 2, username: 'bob' }), { saved: 'updated', id: 2 });
  assert.equal(v.writes[1].history, null);
});

test('a manual save cannot cross profiles, origins, sessions or a concurrent password edit', async () => {
  const v = writer();
  const { draft } = await browserRequest(prepare, v);
  const req = { ...save, id: 1, approval: draft.approval };
  for (const overrides of [{ pairing: 'other' }, { approvals: new BrowserApprovals() }, { salt: async () => 'next' }]) {
    assert.deepEqual(await browserRequest(req, { ...v, ...overrides }), { error: 'mismatch' });
  }
  assert.deepEqual(await browserRequest({ ...req, origin: 'https://another.example.org' }, v), { error: 'mismatch' });
  assert.deepEqual(await browserRequest({ ...req, origin: 'http://example.org' }, v), { error: 'invalid' });
  assert.deepEqual(await browserRequest({ ...req, password: '' }, v), { error: 'invalid' });
  v.db.exec("UPDATE entries SET password='other' WHERE id=1");
  assert.deepEqual(await browserRequest(req, v), { error: 'mismatch' });
  const fresh = await browserRequest(prepare, v);
  v.encrypt = async () => { v.unlocked = () => false; return 'cipher'; };
  assert.deepEqual(await browserRequest({ ...req, approval: fresh.draft.approval }, v), { error: 'locked' });
  assert.equal(v.writes.length, 0);
});

test('direct card update binds to a selected search result without associating its website', async () => {
  const v = writer();
  const direct = { ...prepare, targetId: 4 };
  assert.deepEqual(await browserRequest(direct, v), { error: 'mismatch' });
  const { accounts } = await browserRequest({ action: 'search', origin, query: 'other' }, v);
  const { draft } = await browserRequest({ ...direct, candidate: accounts[0].candidate.approval }, v);
  assert.equal(draft.choices[0].website, origin + '.example.com');
  const req = { ...save, targetId: 4, username: 'other', approval: draft.approval };
  assert.deepEqual(await browserRequest({ ...req, id: 1 }, v), { error: 'invalid' });
  assert.deepEqual(await browserRequest({ ...req, id: 4 }, v), { saved: 'updated', id: 4 });
  assert.equal(v.writes[0].website, origin + '.example.com');
  assert.equal(v.writes[0].browser_sites, '[]');
});
