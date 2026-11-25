import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const entry = (id, is_favorite = false, sort_order = id) => ({
  id, is_favorite, sort_order, title: `Entry ${id}`, username: '', password: '', website: '',
  notes: '', icon: '', folder_id: null, created_at: '', updated_at: '',
});
const first = entry(1);
const other = entry(2, true);
let rows = [first, other];
let failWrite = false;
let releaseWrite;
let calls = [];
const db = {
  async toggleFavorite(id) {
    calls.push(['toggleFavorite', id]);
    if (failWrite) throw new Error('write failed');
    if (releaseWrite) await new Promise((resolve) => { releaseWrite = resolve; });
    rows = rows.map((row) => row.id === id ? { ...row, is_favorite: !row.is_favorite } : row);
  },
  async getFavorites() {
    calls.push(['getFavorites']);
    return rows.filter((row) => row.is_favorite).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  },
};
const compiled = ts.transpileModule(readFileSync(new URL('../src/stores/appStore.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
vm.runInNewContext(compiled, {
  exports, console, localStorage: { getItem: () => null },
  require(name) {
    if (name === 'zustand') return require(name);
    if (name === '@/lib/db') return db;
    if (name === '@/types') return { THEMES: [], applyTheme() {} };
    if (name === '@/lib/constants') return { DEFAULT_BG_TOKEN: '', FAVORITES_VIEW_ID: -1, TRASH_VIEW_ID: -2 };
    throw new Error(`Unexpected dependency: ${name}`);
  },
});
const store = exports.useAppStore;
const { toggleEntryFavorite } = store.getState();
const folders = [{ id: 1 }];
const tags = [{ id: 2 }];
const trashEntries = [entry(3)];
store.setState({ entries: [first, other], favorites: [other], folders, tags, trashEntries,
  selectedFolderId: -1, selectedEntryId: 1, isDetailOpen: true });
const loading = [];
const unsubscribe = store.subscribe((state) => loading.push(state.isLoading));

assert.equal(await toggleEntryFavorite(1), true);
assert.deepEqual(store.getState().entries.map((row) => !!row.is_favorite), [true, true]);
assert.deepEqual(Array.from(store.getState().favorites, (row) => row.id), [1, 2]);
assert.equal(store.getState().entries[1], other, 'unrelated entry objects must be preserved');
assert.equal(store.getState().folders, folders);
assert.equal(store.getState().tags, tags);
assert.equal(store.getState().trashEntries, trashEntries);
assert.equal(store.getState().selectedEntryId, 1);
assert.equal(store.getState().isDetailOpen, true);

assert.equal(await toggleEntryFavorite(1), false);
assert.equal(store.getState().entries[0].is_favorite, false);
assert.deepEqual(Array.from(store.getState().favorites, (row) => row.id), [2]);
assert.ok(loading.every((value) => value === false), 'favorite actions must never set list loading');
assert.ok(calls.every(([name]) => name === 'toggleFavorite' || name === 'getFavorites'));

const beforeFailure = store.getState();
failWrite = true;
await assert.rejects(toggleEntryFavorite(1), /write failed/);
assert.equal(store.getState(), beforeFailure, 'failed saves must not alter state');
failWrite = false;
assert.equal(await toggleEntryFavorite(1), true, 'a failed action must allow retry');

releaseWrite = true;
const pending = toggleEntryFavorite(1);
for (let i = 0; i < 8; i++) await Promise.resolve();
const writesBefore = calls.filter(([name]) => name === 'toggleFavorite').length;
assert.equal(await toggleEntryFavorite(1), undefined, 'ignore duplicate clicks while saving');
assert.equal(calls.filter(([name]) => name === 'toggleFavorite').length, writesBefore);
store.setState({ entries: [], favorites: [] });
releaseWrite();
releaseWrite = null;
assert.equal(await pending, undefined);
assert.equal(store.getState().entries.length, 0);
assert.equal(store.getState().favorites.length, 0, 'late completion must not repopulate a cleared vault');
unsubscribe();

// Both real click handlers must use the store action, show errors, and never call refreshAll.
for (const component of ['EntryCard', 'EntryDetail']) {
  const source = readFileSync(new URL(`../src/components/${component}.tsx`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(`${component}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleToggleFavorite') handler = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(handler);
  const js = ts.transpileModule(`globalThis.click = ${handler.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const toasts = [];
  let result = true;
  let shouldFail = false;
  const context = {
    entry: first, isEn: false, addToast: (...args) => toasts.push(args),
    toggleEntryFavorite: async (id) => { assert.equal(id, first.id); if (shouldFail) throw new Error('failed'); return result; },
    refreshAll: () => assert.fail('must not refresh all'),
  };
  vm.runInNewContext(js, context);
  const click = () => context.click({ stopPropagation() {} });
  await click();
  assert.deepEqual(toasts.pop(), ['已添加到收藏夹', 'success']);
  result = false;
  await click();
  assert.deepEqual(toasts.pop(), ['已取消收藏', 'success']);
  result = undefined;
  await click();
  assert.equal(toasts.length, 0);
  shouldFail = true;
  await click();
  assert.equal(toasts.pop()[1], 'error');
}
console.log('PASS: favorites update, ordering, no loading, failed-save retry, duplicate clicks, cleared vault, and both handlers');
