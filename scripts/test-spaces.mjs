// Run with Node 22.13+ against an in-memory SQLite database.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function load(file, mocks = {}) {
  const { outputText } = ts.transpileModule(source(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, id => mocks[id] ?? require(id));
  return exports;
}

const sqlite = new DatabaseSync(':memory:');
const database = {
  async execute(sql, params) {
    if (!params) return sqlite.exec(sql);
    const result = sqlite.prepare(sql).run(...params);
    return { lastInsertId: result.lastInsertRowid, rowsAffected: result.changes };
  },
  async select(sql, params = []) { return sqlite.prepare(sql).all(...params); },
};
const crypto = {
  getMasterKey: () => 'test', isLocked: () => false,
  encryptField: (_, value) => value, decryptField: (_, value) => value,
};
const db = load('src/lib/db.ts', {
  '@tauri-apps/plugin-sql': { default: { load: async () => database } },
  '@tauri-apps/api/core': { invoke: async command => {
    if (command === 'migrate_entry_icons') return {};
    assert.equal(command, 'migrate_spaces');
    sqlite.exec(source('src-tauri/src/spaces.sql'));
    return false;
  } },
  './crypto': crypto, './entryEncryption': load('src/lib/entryEncryption.ts'),
  './dbPath': { getDbPath: () => ':memory:' }, './vaultChange': { markVaultChanged() {} },
  './entryIcon': { getWebsiteDomain: () => '' },
  './iconStore': { prepareIconForSave: () => ({ icon: '', icon_file: '' }), finishIconSave() {} },
});
const tree = load('src/lib/spaces.ts');
await db.initDatabase();
const work = await db.createSpace('公司', 'Briefcase', '#887766');
await db.reorderSpaces([work, 1]);
assert.deepEqual((await db.getSpaces()).map(s => s.id), [work, 1]);
const root = await db.createFolder('工作', 'Folder', null, work);
const branch = await db.createFolder('项目', 'Folder', root, work);
const leaf = await db.createFolder('开发', 'Folder', branch, work);
const folders = await db.getFolders();
assert.equal(tree.folderPath(folders, leaf), '工作 / 项目 / 开发');
assert.deepEqual(tree.descendantIds(folders, root), [root, branch, leaf]);
assert.equal(tree.canMoveFolder(folders, root, leaf), false);
assert.equal(tree.canMoveFolder(folders, branch, 1), false);
assert.equal(tree.canMoveFolder(folders, leaf, root), true);
await assert.rejects(db.createFolder('第四层', 'Folder', leaf, work));
await assert.rejects(db.moveFolder(root, branch));
const tag = await db.createTag('常用', '#abcdef', work);
const extra = await db.createTag('开发者', '#123456', work);
const base = { title: 'GitHub', username: 'dev', website: '', notes: '', is_favorite: true };
const personal = await db.createEntry({ ...base, folder_id: 5 }, [1]);
const company = await db.createEntry({ ...base, folder_id: leaf, space_id: work }, [tag, extra]);
const ids = rows => rows.map(e => e.id);
assert.deepEqual(ids(await db.getEntries(root)), [company]);
assert.deepEqual(ids(await db.getEntries(undefined, 1)), [personal]);
assert.deepEqual(ids(await db.getEntries(undefined, undefined, '公司 GitHub')), [company]);
assert.deepEqual(ids(await db.getFavorites()), [company, personal]);
assert.deepEqual((await db.getEntries(undefined, tag))[0].tag_names.split(',').sort(), ['常用', '开发者']);
assert.equal((await db.getEntryCounts()).length, 2);
await db.moveEntryToTrash(company);
assert.equal((await db.getTrashedEntries())[0].space_id, work);
await assert.rejects(db.deleteSpace(work));
await db.restoreEntry(company);
const state = load('src/stores/appStore.ts', {
  '@/lib/db': db, '@/lib/crypto': crypto, '@/types': {},
  '@/lib/constants': { FAVORITES_VIEW_ID: -1, TRASH_VIEW_ID: -2 },
}).useAppStore;
const actions = state.getState();
await actions.refreshAll();
actions.setSelectedFolderId(root);
await actions.refreshAll();
assert.equal(state.getState().selectedSpaceId, work);
assert.deepEqual(ids(state.getState().entries), [company]);
actions.setSelectedTagId(1);
await actions.refreshAll();
assert.equal(state.getState().selectedSpaceId, 1);
actions.setSearchQuery('GitHub');
await actions.refreshAll();
assert.equal(state.getState().selectedSpaceId, null);
assert.deepEqual(ids(state.getState().entries), [company, personal]);
actions.setSelectedSpaceId(work);
await actions.refreshAll();
assert.deepEqual(ids(state.getState().entries), [company]);
actions.setSelectedFolderId(-1);
await actions.refreshAll();
assert.equal(state.getState().selectedSpaceId, null);
assert.deepEqual(ids(state.getState().favorites), [company, personal]);
await db.updateEntry(company, { ...await db.getEntryById(company), space_id: 1, folder_id: 5 }, [1]);
assert.deepEqual(await db.getEntryTags(company), [1]);
await db.deleteFolder(root);
await db.deleteTag(tag);
await db.deleteTag(extra);
await db.deleteSpace(work);
assert.deepEqual(ids(await db.getEntries(5)), [company, personal]);
assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
sqlite.close();
console.log('PASS: space filters, folder depth, tags, global search, favorites, trash and account edits');
