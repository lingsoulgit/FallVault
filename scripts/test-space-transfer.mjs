import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test, beforeEach } from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const spaces = [{ id: 1, name: '默认空间' }, { id: 8, name: 'Work' }];
const files = new Map();
let entries, folders, tags;
const db = {
  getSpaces: async () => spaces,
  getEntries: async (_, __, ___, id) => entries.filter((entry) => id == null || entry.space_id === id),
  getEntryById: async (id) => entries.find((entry) => entry.id === id),
  getFolders: async () => folders,
  getTags: async () => tags,
  getPasswordHistory: async () => [{ old_password: 'old' }],
  getAttachments: async () => [],
  createFolder: async (name, icon, parent_id, space_id) => {
    const id = folders.length + 1;
    folders.push({ id, name, icon, parent_id, space_id });
    return id;
  },
  createTag: async (name, color, space_id) => {
    const id = tags.length + 1;
    tags.push({ id, name, color, space_id });
    return id;
  },
  createEntry: async (entry, tagIds, order) => {
    const id = entries.length + 1;
    entries.push({ ...entry, id, tagIds, order });
    return id;
  },
  updateEntry: async (id, entry, tagIds) => {
    const prev = entries.find((e) => e.id === id);
    assert.equal(entry.space_id, prev.space_id);
    Object.assign(prev, entry, { tagIds: tagIds ?? prev.tagIds });
  },
};

const mocks = {
  './db': db, '@/lib/db': db,
  './crypto': { getMasterKey: () => true }, '@/lib/crypto': {}, '@/lib/rustFs': {},
  '@tauri-apps/plugin-dialog': { open: async () => 'browser.csv' },
  '@tauri-apps/plugin-fs': {
    writeFile: async (path, bytes) => files.set(path, bytes),
    readFile: async (path) => files.get(path),
    readTextFile: async (path) => new TextDecoder().decode(files.get(path)),
  },
};

function load(path) {
  const source = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', compiled)(exports, (name) => mocks[name] ?? require(name));
  return exports;
}

mocks['./spaces'] = mocks['@/lib/spaces'] = load('lib/spaces.ts');
mocks['./csvImport'] = load('lib/csvImport.ts');
const { exportToXlsx, exportToCsv, exportToJson, buildTxt } = load('lib/exportEntries.ts');
const { defaultImportTargets, parseImportFile, importEntries, countImportDuplicates } = load('lib/importEntries.ts');
const row = { title: 'Bank', username: 'Me', website: 'example.com', password: ' p,"x" ', notes: 'note' };
const put = (path, text) => files.set(path, new TextEncoder().encode(text));

beforeEach(() => {
  files.clear();
  entries = [];
  folders = [];
  tags = [];
});

for (const [extension, write] of Object.entries({
  json: exportToJson, csv: exportToCsv, xlsx: exportToXlsx,
  txt: async (rows, allFolders, allTags, path) => put(path, await buildTxt(rows, allFolders, allTags)),
})) {
  test(extension + ' preserves the source space, path, tags and current password', async () => {
    const path = 'test.' + extension;
    const sourceFolders = [
      { id: 10, name: 'Personal', space_id: 1 },
      { id: 11, name: 'One', space_id: 8 },
      { id: 12, name: 'Two', space_id: 8, parent_id: 11 },
      { id: 13, name: 'Three', space_id: 8, parent_id: 12 },
    ];
    await write([
      { ...row, id: 1, space_id: 8, folder_id: 13, tag_names: 'tag,other', totp_secret: 'SAMPLE' },
      { ...row, id: 2, space_id: 1, space_name: '默认空间', folder_id: 10, tag_names: 'tag' },
    ], sourceFolders, [], path);
    const parsed = await parseImportFile(path);
    assert.equal(parsed.length, 2);
    const work = parsed.find((entry) => entry.space === 'Work');
    assert.equal(work.folder, 'One / Two / Three');
    assert.equal(work.password, row.password);
    assert.equal(work.totp, 'SAMPLE');
    assert.equal(parsed.find((entry) => entry.space === '默认空间').folder, 'Personal');
    const result = await importEntries(parsed, 'all_skip');
    assert.deepEqual(result, { imported: 2, skipped: 0, duplicates: 0, errors: [] });
    const saved = entries.find((entry) => entry.space_id === 8);
    assert.equal(saved.order, 'end');
    assert.equal(saved.totp_secret, 'SAMPLE');
    assert.equal(saved.tagIds.length, 2);
    assert.equal(tags.filter((tag) => tag.name === 'tag').length, 2);
    for (const entry of entries) {
      for (const id of entry.tagIds) assert.equal(tags[id - 1].space_id, entry.space_id);
      assert.equal(folders[entry.folder_id - 1].space_id, entry.space_id);
    }
    assert.equal(mocks['./spaces'].folderPath(folders, saved.folder_id), work.folder);
  });
}

test('legacy flat and wrapped files use the chosen space or the default', async () => {
  put('old.csv', '标题,分类,标签,账号/用户名,密码,网站地址,密码历史\r\nBank,Flat,tag,Me,current,example.com,old');
  put('plain.txt', 'Bank,Me,current,example.com,note');
  put('wrapped.json', JSON.stringify({ entries: [{ ...row, folder: 'Flat' }] }));
  put('plain.json', JSON.stringify([row]));
  put('old.txt', '════\n          FallVault 账号信息导出\n【1】Bank\n  分类：Flat\n  密码：current');
  for (const name of files.keys()) {
    const parsed = await parseImportFile(name);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, 'Bank');
    assert.equal(parsed[0].password, name.endsWith('json') ? row.password : 'current');
    assert.equal(defaultImportTargets(parsed, spaces, 8).get(''), 8);
    assert.equal(defaultImportTargets(parsed, spaces, null).get(''), 1);
    await importEntries(parsed, 'all_both', 8);
  }
  assert.ok(entries.every((entry) => entry.space_id === 8));
  assert.equal(folders.length, 1);
  assert.equal(folders[0].name, 'Flat');
  await importEntries([row], 'all_skip');
  assert.equal(entries.at(-1).space_id, 1);
});

test('remapping checks existing and in-file duplicates in the destination only', async () => {
  const incoming = [{ ...row, space: 'Work' }, { ...row, space: 'Other' }];
  const mapping = defaultImportTargets(incoming, spaces, 1);
  assert.equal(mapping.get('Work'), 8);
  assert.equal(mapping.get('Other'), 0);
  await assert.rejects(importEntries(incoming, 'all_skip', mapping), /Unknown import space/);
  assert.equal(entries.length, 0);
  await importEntries([row], 'all_skip', 1);
  mapping.set('Other', 8);
  assert.equal(await countImportDuplicates(incoming, mapping), 1);
  assert.equal((await importEntries(incoming, 'all_skip', mapping)).skipped, 1);
  assert.equal(await countImportDuplicates(incoming, mapping), 2);
  await importEntries([{ ...row, username: 'me', password: 'new' }], 'all_replace', 8);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].password, row.password);
  assert.equal(entries[1].password, 'new');
});

test('folder identity includes space and parent, over-depth paths create nothing', async () => {
  const first = { ...row, folder: 'A/B/C', tags: 't,t' };
  await importEntries([first], 'all_both', 1);
  await importEntries([first, first, { ...first, folder: 'X/B/C' }], 'all_both', 8);
  assert.deepEqual(entries.map((entry) => entry.folder_id), [3, 6, 6, 9]);
  assert.deepEqual(entries.map((entry) => entry.tagIds), [[1], [2], [2], [2]]);
  const invalid = await importEntries([{ ...row, folder: 'D/E/F/G', tags: 'new' }], 'all_both', 8);
  assert.equal(invalid.errors.length, 1);
  assert.equal(folders.length, 9);
  assert.equal(entries.length, 4);
  assert.equal(tags.length, 2);
});

test('literal slash and backslash in folder names survive a round trip', async () => {
  const source = [
    { id: 1, name: 'A / B', space_id: 8 },
    { id: 2, name: 'C\\D', parent_id: 1, space_id: 8 },
    { id: 3, name: 'E/F', parent_id: 2, space_id: 8 },
  ];
  await exportToCsv([{ ...row, id: 1, space_id: 8, folder_id: 3 }], source, [], 'folders.csv');
  const parsed = await parseImportFile('folders.csv');
  const result = await importEntries(parsed, 'all_skip');
  assert.equal(result.imported, 1);
  assert.deepEqual(folders.map((folder) => folder.name), source.map((folder) => folder.name));
});

test('replace refuses ambiguous matches and reuses a newly created entry within a batch', async () => {
  const changed = { ...row, password: 'second' };
  await importEntries([row, changed], 'all_replace', 8);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].password, 'second');
  await importEntries([row], 'all_both', 8);
  const result = await importEntries([{ ...row, password: 'third' }], 'all_replace', 8);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(entries.map((entry) => entry.password), ['second', row.password]);
});

test('browser CSV preserves quoted values and appends to the chosen space', async () => {
  put('browser.csv', '\uFEFFname,url,username,password,note\r\nBank,example.com,Me," a,b ","one\r\ntwo"\r\nSkip,example.com,Me,,');
  const result = await mocks['./csvImport'].importBrowserCsv(8);
  assert.deepEqual(result, { imported: 1, skipped: 1 });
  assert.equal(entries[0].space_id, 8);
  assert.equal(entries[0].order, 'end');
  assert.equal(entries[0].password, ' a,b ');
  assert.equal(entries[0].notes, 'one\r\ntwo');
});

test('TOTP export and import have independent space selections', async () => {
  entries.push({ ...row, space_id: 1, totp_secret: 'AAA' }, { ...row, space_id: 8, totp_secret: 'BBB' });
  const state = [];
  let index = 0;
  mocks.react = {
    useState(initial) {
      const key = index++;
      if (!(key in state)) state[key] = initial;
      return [state[key], (value) => { state[key] = value; }];
    },
  };
  mocks['@/stores/appStore'] = { useAppStore: () => ({
    spaces, selectedSpaceId: 8, settings: { language: 'en' }, refreshAll() {},
  }) };
  mocks['@/stores/toastStore'] = { useToastStore: () => ({ addToast() {} }) };
  mocks['@/lib/totp'] = { buildOtpAuthUri: (secret) => 'otpauth://' + secret };
  mocks['@/lib/windowDrag'] = {};
  mocks['@tauri-apps/plugin-dialog'].save = async () => 'totp.txt';
  const { TotpMigrationModal } = load('components/TotpMigrationModal.tsx');
  function props(type, label) {
    index = 0;
    function visit(node) {
      if (Array.isArray(node)) return node.map(visit).find(Boolean);
      if (!node?.props) return;
      if (node.type === type && (!label || node.props['aria-label'] === label || node.props.children.includes?.(label))) {
        return node.props;
      }
      return visit(node.props.children);
    }
    return visit(TotpMigrationModal());
  }
  await props('button', 'Save .txt').onClick();
  assert.equal(new TextDecoder().decode(files.get('totp.txt')), 'otpauth://BBB');
  props('select', 'Export from').onChange({ target: { value: '' } });
  await props('button', 'Save .txt').onClick();
  assert.equal(new TextDecoder().decode(files.get('totp.txt')), 'otpauth://AAA\notpauth://BBB');
  assert.equal(props('select', 'Import into').value, 8);
  props('select', 'Import into').onChange({ target: { value: '1' } });
  props('textarea').onChange({ target: { value: 'CCC' } });
  await props('button', 'Import').onClick();
  assert.equal(entries.at(-1).space_id, 1);
  assert.equal(entries.at(-1).totp_secret, 'CCC');
});
