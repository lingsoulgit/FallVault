// Real WebCrypto + filesystem round trips; only Tauri's IPC/SQL boundary is
// replaced. Native transaction behavior is tested in backup_snapshot.rs.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, webcrypto, createHash } from 'node:crypto';
import { build } from 'esbuild';

globalThis.crypto ??= webcrypto;
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'fallvault-backup-test-'));
const copy = value => JSON.parse(JSON.stringify(value));
const empty = () => Object.fromEntries(['folders', 'tags', 'entries', 'entry_tags', 'attachments', 'password_history', 'app_metadata', 'fly_meta'].map(k => [k, []]));
const test = globalThis.__backupTest = {
  tables: empty(), commits: 0, changes: 0,
  settings: { dataDir: `${temporary}/source`, language: 'zh', theme: 'sakura', glassOpacity: 0.6,
    githubAutoBackup: { enabled: true, intervalMin: 360, maxBackups: 10, repo: 'private/repo', tokenLabel: 'secret-label' },
    background: { type: 'image', source: `${temporary}/wallpaper.png`, opacity: 0.9, blur: 0, darkOverlay: 0.5 },
    customBackgrounds: [], clipboardClearSeconds: 15 },
  async invoke(command, args) {
    if (command === 'read_backup_snapshot') return copy(test.tables);
    if (command === 'commit_backup_restore') {
      assert.deepEqual(args.before, test.tables);
      const secrets = test.tables.fly_meta.filter(r => r.key.startsWith('master_'));
      test.tables = copy(args.data);
      test.tables.fly_meta.push(...secrets);
      test.commits++;
      return;
    }
    if (command === 'create_dir_all') return fs.mkdir(args.path, { recursive: true });
    if (command === 'read_file_bytes') return [...await fs.readFile(args.path)];
    if (command === 'write_file_bytes') return fs.writeFile(args.path, new Uint8Array(args.data));
    if (command === 'read_text_file') return fs.readFile(args.path, 'utf8');
    if (command === 'write_text_file') return fs.writeFile(args.path, args.contents);
    if (command === 'copy_file') return fs.copyFile(args.src, args.dst);
    if (command === 'remove_file') return fs.rm(args.path);
    if (command === 'release_icon_lease') return;
    throw new Error(`Unexpected IPC ${command}`);
  },
};
test.storeIcon = async (bytes) => {
  const icon = `icon_${createHash('sha256').update(bytes).digest('hex')}.png`;
  const directory = `${test.settings.dataDir}/media/icons`;
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(`${directory}/${icon}`, bytes);
  return { icon: '', icon_file: icon, lease: 1 };
};
globalThis.localStorage = {
  data: new Map(), setItem(k, v) { this.data.set(k, v); },
  getItem(k) { return this.data.get(k) ?? null; }, removeItem(k) { this.data.delete(k); },
};

const mocks = {
  core: 'export const invoke=(...args)=>globalThis.__backupTest.invoke(...args); export const convertFileSrc=p=>p;',
  icons: `export const prepareIconBytes=bytes=>globalThis.__backupTest.storeIcon(bytes);
    export const collectUnusedIcons=async()=>{}; export const initializeIconStore=async()=>{};`,
  store: `export const useAppStore={getState:()=>({settings:globalThis.__backupTest.settings,
    updateSettings:s=>{globalThis.__backupTest.settings={...globalThis.__backupTest.settings,...s};}})};`,
  manager: `export const getDataDir=async()=>globalThis.__backupTest.settings.dataDir;
    export const getBackupDir=async()=>globalThis.__backupTest.settings.dataDir+'/backups';`,
  dbpath: "export const getDbPath=async()=>'sqlite:test';",
  changes: 'export const markVaultChanged=()=>{globalThis.__backupTest.changes++};',
  sql: `export default {load:async()=>({
    select:async(sql,args=[])=>{
      if(sql.includes('restore_settings_pending')) return globalThis.__backupTest.tables.app_metadata.filter(r=>r.key==='restore_settings_pending');
      return globalThis.__backupTest.tables.fly_meta.filter(r=>r.key===args[0]).map(r=>({value:r.value}));
    },
    execute:async(sql,args=[])=>{
      if(sql.includes('DELETE FROM app_metadata')) {globalThis.__backupTest.tables.app_metadata=globalThis.__backupTest.tables.app_metadata.filter(r=>r.key!=='restore_settings_pending');return;}
      if(sql.trimStart().startsWith('CREATE TABLE')) return;
      if(sql.includes('INSERT INTO fly_meta')) {
        const rows=globalThis.__backupTest.tables.fly_meta; const row=rows.find(r=>r.key===args[0]);
        if(row)row.value=args[1]; else rows.push({key:args[0],value:args[1]});return;
      }
      throw new Error('Unexpected SQL '+sql);
    }
  })};`,
};
try {
  const bundled = await build({
    stdin: { contents: `export * from './src/lib/backupObjects'; export * from './src/lib/snapshotBackup'; export * from './src/lib/crypto';`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, platform: 'node', format: 'esm', write: false,
    plugins: [{ name: 'tauri-boundary', setup(plugin) {
      plugin.onResolve({ filter: /.*/ }, args => {
        let name;
        if (args.path === '@tauri-apps/api/core') name = 'core';
        if (args.path === '@tauri-apps/plugin-sql') name = 'sql';
        if (args.path.endsWith('/appStore')) name = 'store';
        if (args.path.endsWith('/backupManager')) name = 'manager';
        if (args.path.endsWith('/dbPath')) name = 'dbpath';
        if (args.path.endsWith('/vaultChange')) name = 'changes';
        if (args.path.endsWith('/iconStore')) name = 'icons';
        if (name) return { path: name, namespace: 'mock' };
      });
      plugin.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: mocks[args.path], loader: 'js' }));
    } }],
  });
  const api = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text + '\n//# sourceURL=fallvault-backup-test-bundle.mjs').toString('base64')}`);
  const sourcePassword = 'source-master-password';
  await api.setupMasterPassword(sourcePassword);
  const sourceSalt = test.tables.fly_meta.find(r => r.key === 'master_salt').value;
  const plain = randomBytes(10 * 1024 * 1024 + 31); // several objects, >1 MB
  await fs.mkdir(test.settings.dataDir, { recursive: true });
  const attachment = `${test.settings.dataDir}/attachment.fa`;
  await fs.writeFile(attachment, (await api.encryptAttachment(plain)).encrypted);
  const duplicate = `${test.settings.dataDir}/duplicate.fa`;
  await fs.writeFile(duplicate, (await api.encryptAttachment(plain)).encrypted); // different source IV
  const wallpaper = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from('wallpaper-content')]);
  await fs.writeFile(test.settings.background.source, wallpaper);
  test.tables.folders = [
    { id: 7, name: 'child', icon: 'Folder', parent_id: 20, sort_order: 1, created_at: 'f1' },
    { id: 20, name: 'parent', icon: 'Inbox', parent_id: null, sort_order: 0, created_at: 'f2' },
  ];
  test.tables.tags = [{ id: 19, name: '重要', color: '#F59E0B', sort_order: 5, created_at: 'tag-time' }];
  const key = api.getMasterKey();
  test.tables.entries = [{ id: 42, title: 'trashed-account', username: await api.encryptField(key, 'my-user'),
    password: await api.encryptField(key, 'my-password'), notes: await api.encryptField(key, 'my-notes'),
    totp_secret: await api.encryptField(key, 'JBSWY3DPEHPK3PXP'), custom_fields: await api.encryptField(key, '[{"key":"test","value":"custom"}]'),
    website: 'https://example.com', domain:'example.com',icon:'https://icons.example/original.png',icon_file:test.settings.background.source, folder_id: 7, is_favorite: 1,
    sort_order: 2, deleted_at: '2026-11-25', created_at: 'e1', updated_at: 'e2' }];
  test.tables.entry_tags = [{ entry_id: 42, tag_id: 19 }];
  test.tables.attachments = [attachment, duplicate].map((file_path, i) => ({ id: i + 1, entry_id: 42,
    file_name: `original-${i}.pdf`, file_path, file_size: plain.length, created_at: 'attachment-time' }));
  test.tables.password_history = [{ id: 5, entry_id: 42, old_password: await api.encryptField(key, 'old-password'), changed_at: 'history-time' }];
  test.tables.app_metadata = [{ key: 'default_folders_seeded', value: '1' }];
  const objectsRoot = `${temporary}/portable`;
  const first = await api.buildSnapshot('backup-password', objectsRoot);
  const manifest = await api.openSnapshot(first.content, 'backup-password');
  assert.ok(first.content.length < 20000, 'account snapshot must not embed attachment bytes');
  assert.equal(manifest.objects.length, 4, 'two identical 10 MiB files share three chunks plus one wallpaper chunk');
  assert.equal(manifest.tables.fly_meta.length, 0, 'master salt and verifier never travel');
  assert.equal(manifest.settings.githubAutoBackup.tokenLabel, '');
  const second = await api.buildSnapshot('different-backup-password', objectsRoot);
  assert.deepEqual(JSON.parse(first.content).objects, JSON.parse(second.content).objects, 'unchanged attachments reused across passwords/snapshots');
  await assert.rejects(api.openSnapshot(first.content, 'wrong-password'));
  const tampered = JSON.parse(first.content); tampered.objects.pop();
  await assert.rejects(api.openSnapshot(JSON.stringify(tampered), 'backup-password'));
  await assert.rejects(api.buildSnapshot('pw', objectsRoot, false));
  console.log('PASS: split snapshots, 4 MiB chunks, dedup, encrypted indexes, passwords and manifest tampering');

  // Simulate a fresh computer: even the SAME password derives a different key.
  test.tables = empty();
  test.settings = { ...test.settings, dataDir: `${temporary}/target`, theme: 'default',
    githubAutoBackup: { ...test.settings.githubAutoBackup, repo: 'new/device', tokenLabel: 'local-token' } };
  await api.setupMasterPassword(sourcePassword);
  assert.notEqual(test.tables.fly_meta.find(r => r.key === 'master_salt').value, sourceSalt);
  const unchanged = copy(test.tables);
  const ref = manifest.files[0].content.chunks[0];
  const objectFile = api.objectPath(objectsRoot, ref.id);
  const originalObject = await fs.readFile(objectFile);
  await fs.rm(objectFile);
  await assert.rejects(api.restoreSnapshot('backup-password', first.content, objectsRoot), /缺少备份附件/);
  assert.equal(test.commits, 0); assert.deepEqual(test.tables, unchanged);
  await fs.writeFile(objectFile, Buffer.from('corrupt'));
  await assert.rejects(api.restoreSnapshot('backup-password', first.content, objectsRoot), /损坏/);
  assert.equal(test.commits, 0); assert.deepEqual(test.tables, unchanged);
  await fs.writeFile(objectFile, originalObject);
  const result = await api.restoreSnapshot('backup-password', first.content, objectsRoot);
  assert.equal(result.fullSnapshot, true); assert.equal(test.commits, 1);
  assert.deepEqual(test.tables.folders, manifest.tables.folders);
  assert.deepEqual(test.tables.tags, manifest.tables.tags);
  assert.deepEqual(test.tables.entry_tags, manifest.tables.entry_tags);
  assert.equal(test.tables.entries[0].deleted_at, '2026-11-25');
  assert.equal(test.tables.entries[0].sort_order, 2);
  assert.equal(test.tables.entries[0].icon,'https://icons.example/original.png');
  assert.equal(test.tables.entries[0].domain,'example.com');
  assert.equal(await api.decryptField(api.getMasterKey(), test.tables.entries[0].password), 'my-password');
  assert.equal(await api.decryptField(api.getMasterKey(), test.tables.password_history[0].old_password), 'old-password');
  for (const att of test.tables.attachments) {
    assert.deepEqual(Buffer.from(await api.decryptAttachment(await fs.readFile(att.file_path))), plain);
    assert.equal(att.file_size, plain.length); assert.equal(att.created_at, 'attachment-time');
  }
  assert.deepEqual(await fs.readFile(test.settings.background.source), wallpaper);
  assert.match(test.tables.entries[0].icon_file, /^icon_[a-f0-9]{64}\.png$/);
  assert.deepEqual(await fs.readFile(`${test.settings.dataDir}/media/icons/${test.tables.entries[0].icon_file}`), wallpaper, 'restored icon bytes must be locally available');
  assert.equal(test.settings.theme, 'sakura');
  assert.equal(test.settings.dataDir, `${temporary}/target`);
  assert.equal(test.settings.githubAutoBackup.tokenLabel, 'local-token');
  assert.equal(test.settings.githubAutoBackup.enabled, false);
  console.log('PASS: missing/corrupt objects do not commit; cross-machine key conversion, trash, nested folders, order, history, media and settings');

  const third = await api.buildSnapshot('third-password', `${test.settings.dataDir}/backups`);
  assert.deepEqual(JSON.parse(third.content).objects, manifest.objects, 'restored objects are reused on the new computer');
  const thirdManifest = await api.openSnapshot(third.content, 'third-password');
  const savedIcon = test.tables.entries[0].icon_file;
  assert.ok(thirdManifest.files.some(file => file.source === savedIcon), 'relative hash references must be included in snapshots');
  const thirdRoot = `${test.settings.dataDir}/backups`;
  test.settings = { ...test.settings, dataDir: `${temporary}/third-device` };
  await api.restoreSnapshot('third-password', third.content, thirdRoot);
  assert.equal(test.tables.entries[0].icon_file, savedIcon, 'content hashes remain stable across computers');
  assert.deepEqual(await fs.readFile(`${test.settings.dataDir}/media/icons/${savedIcon}`), wallpaper);
  const legacy = copy(thirdManifest);
  legacy.version='2';
  for (const entry of legacy.tables.entries) {entry.icon=entry.icon_file;delete entry.icon_file;delete entry.domain;}
  const legacyContent=await api.sealSnapshot(legacy,'legacy-password',legacy.objects);
  await api.restoreSnapshot('legacy-password',legacyContent,thirdRoot);
  assert.equal(test.tables.entries[0].icon_file,savedIcon,'old snapshots move their original local icon into icon_file');
  assert.equal(test.tables.entries[0].domain,'example.com');
  assert.equal(test.tables.entries[0].deleted_at,'2026-11-25');
  const intactIconPath = `${test.settings.dataDir}/media/icons/${test.tables.entries[0].icon_file}`;
  const intactIconBytes = await fs.readFile(intactIconPath);
  await fs.writeFile(intactIconPath, Buffer.from('corrupt icon'));
  await assert.rejects(api.buildSnapshot('icon-corrupt', `${test.settings.dataDir}/backups`), /图标内容校验失败/);
  await fs.writeFile(intactIconPath, intactIconBytes);
  // Missing source attachments must fail instead of silently omitting them.
  await fs.rm(test.tables.attachments[0].file_path);
  await assert.rejects(api.buildSnapshot('pw', objectsRoot), /未跳过该文件/);
  console.log('PASS: post-restore dedup and fail-closed backup when source files are missing');
} catch (error) {
  console.error(error.stack?.replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/g, '[test bundle]') || error);
  process.exitCode = 1;
} finally {
  delete globalThis.__backupTest;
  // Only the explicitly created, resolved temporary fixture directory is removed.
  assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(temporary, { recursive: true, force: true });
}
