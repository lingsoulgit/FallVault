// Exercise the actual update store and backup rotation without opening a user's vault.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import * as zustand from 'zustand';

function load(file, mocks) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const exports = {};
  new Function('require', 'exports', 'localStorage', 'sessionStorage', outputText)(name => {
    assert.ok(name in mocks, name);
    return mocks[name];
  }, exports, storage, storage);
  return exports;
}

function setup() {
  const ctx = { key: {}, marker: 1, calls: [], messages: [], installed: { desktop: '1.1.9', browser: '0.1.0' } };
  const store = load('stores/updateStore.ts', {
    zustand,
    '@tauri-apps/api/core': { invoke: async (cmd, args) => {
      ctx.calls.push(cmd);
      if (cmd === 'installed_versions') return { ...ctx.installed };
      if (cmd === 'check_updates' && ctx.bridge) return ctx.installed.browser === '0.1.0'
        ? { browser:{version:'0.1.1',latest:'0.2.0'},desktop:{version:'1.2.0',latest:'1.2.0',blocked:true} }
        : { browser:{version:'0.2.0',latest:'0.2.0',blocked:true},desktop:{version:'1.2.0',latest:'1.2.0',blocked:false} };
      if (cmd === 'check_updates') return { desktop: { version: '1.1.10' }, browser: { version: '0.2.0' } };
      if (cmd === 'prepare_update') {
        if (ctx.required) throw 'requires:1.2.0';
        if (ctx.invalid) throw 'signature';
        if (ctx.lock) ctx.key = null;
      }
      if (cmd === 'install_update') ctx.installed[args.component] = args.version;
    } },
    '@/lib/crypto': { getMasterKey: () => ctx.key },
    '@/lib/db': { checkpointDatabase: async () => ctx.calls.push('checkpoint') },
    '@/lib/vaultChange': { getVaultChangeMarker: () => ctx.marker },
    '@/lib/backupManager': { createBackup: async purpose => {
      ctx.calls.push('backup:' + purpose);
      if (ctx.changed) ctx.marker++;
      return ctx.fail ? null : 'backup.fvault';
    } },
    './toastStore': { useToastStore: { getState: () => ({ addToast: text => ctx.messages.push(text) }) } },
  });
  return { ctx, state: store.useUpdates.getState, ...store };
}

test('startup checks once and only notifies, manual check still works when disabled', async () => {
  const { ctx, state, checkAfterUnlock, isUpgrade } = setup();
  assert.ok(isUpgrade('1.1.9', '1.1.10'));
  assert.ok(!isUpgrade('1.1.10', '1.1.9'));
  checkAfterUnlock(false);
  checkAfterUnlock(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ctx.calls, ['installed_versions', 'check_updates']);
  assert.equal(ctx.messages.length, 1);
  assert.equal(state().phase, undefined);
  const other = setup();
  other.state().toggle();
  other.checkAfterUnlock(false);
  assert.deepEqual(other.ctx.calls, []);
  await other.state().check();
  assert.equal(other.state().catalog.browser.version, '0.2.0');
});

test('desktop verifies and backs up before installing, rejecting concurrent clicks', async () => {
  const { ctx, state } = setup();
  await state().check();
  await Promise.all([state().install('desktop'), state().install('browser')]);
  assert.deepEqual(ctx.calls.slice(2), ['prepare_update', 'backup:update', 'checkpoint', 'install_update']);
  assert.deepEqual(ctx.installed, { desktop: '1.1.10', browser: '0.1.0' });
});

for (const [flag, reason] of [['lock', 'locked'], ['invalid', 'signature'], ['fail', 'backup'], ['changed', 'changed']]) {
  test('stop desktop install on ' + reason, async () => {
    const { ctx, state } = setup();
    ctx[flag] = true;
    await state().check();
    await state().install('desktop');
    assert.equal(state().error, reason);
    assert.ok(!ctx.calls.includes('install_update'));
    assert.equal(ctx.calls.at(-1), 'discard_update');
    assert.equal(state().phase, undefined);
  });
}

test('a bridge step refreshes the plan but never auto-installs the second component', async () => {
  const { ctx, state } = setup();
  ctx.bridge = true;
  await state().check();
  await state().install('desktop');
  assert.ok(!ctx.calls.includes('prepare_update'));
  await state().install('browser');
  assert.equal(ctx.installed.browser, '0.1.1');
  assert.equal(state().catalog.desktop.blocked, false);
  assert.equal(state().catalog.browser.blocked, true);
  assert.equal(ctx.calls.filter(c => c === 'install_update').length, 1);
});

test('a minimum version refusal identifies the component and prevents installation', async () => {
  for (const component of ['desktop', 'browser']) {
    const { ctx, state } = setup();
    ctx.required = true;
    await state().check();
    await state().install(component);
    assert.equal(state().failedComponent, component);
    assert.equal(state().error, 'requires:1.2.0');
    assert.deepEqual(ctx.calls.slice(2), ['prepare_update','discard_update']);
  }
});

test('extension can install or update independently, never installs twice', async () => {
  for (const previous of [null, '0.1.0']) {
    const { ctx, state } = setup();
    ctx.installed.browser = previous;
    await state().check();
    await state().install('browser');
    await state().install('browser');
    assert.equal(state().browserResult, previous ? 'updated' : 'installed');
    assert.deepEqual(ctx.calls.slice(2), ['prepare_update', 'install_update', 'installed_versions']);
    assert.deepEqual(ctx.installed, { desktop: '1.1.9', browser: '0.2.0' });
  }
});

test('pre-update backups work in default folder and survive automatic backup rotation', async () => {
  const settings = { dataDir: '', autoBackupMax: 1 };
  const files = new Set(['FallVault_自动备份_20200101-010000.fvault']);
  const manager = load('lib/backupManager.ts', {
    '@tauri-apps/api/path': { join: async (...args) => args.join('/') },
    '@/lib/crypto': { getMasterPassword: () => 'fixture' },
    '@/lib/vaultBackup': { buildBackupContent: async () => ({ content: 'fixture' }) },
    '@/stores/appStore': { useAppStore: { getState: () => ({ settings }) } },
    '@/lib/vaultChange': {},
    '@tauri-apps/api/core': { invoke: async (cmd, args) => {
      if (cmd === 'get_exe_dir') return 'test';
      if (cmd === 'list_dir_names') return [...files];
      if (cmd === 'write_text_file') files.add(args.path.split('/').at(-1));
      if (cmd === 'remove_file') files.delete(args.path.split('/').at(-1));
    } },
  });
  assert.equal(await manager.createBackup(), null);
  const point = await manager.createBackup('update');
  assert.match(point, /更新前备份/);
  settings.dataDir = 'test\\data';
  assert.ok(await manager.createBackup());
  assert.equal(files.size, 2);
  assert.ok(files.has(point.split('/').at(-1)));
  assert.ok(!files.has('FallVault_自动备份_20200101-010000.fvault'));
});
