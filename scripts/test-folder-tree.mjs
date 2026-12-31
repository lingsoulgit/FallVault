// Render the account picker and the folder move dialog in memory using the extension's jsdom.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const { JSDOM } = createRequire(new URL('../browser-extension/package.json', import.meta.url))('jsdom');
const { window } = new JSDOM('<main></main>');
const { document } = window;
Object.assign(globalThis, { window, document, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
window.HTMLElement.prototype.scrollIntoView = () => {};
const { act, createElement, useState } = require('react');
const { createRoot } = require('react-dom/client');

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/components/EntryLocation'; export * from './src/components/SidebarDialog';",
    resolveDir: process.cwd(),
  },
  write: false, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
  external: ['@/stores/appStore', '@/lib/db'],
});
const module = { exports: {} };
const folder = (id, name, parent_id = null, space_id = 1) => ({ id, name, parent_id, space_id, icon: 'Folder' });
const state = {
  settings: { language: 'zh' }, tags: [],
  spaces: [{ id: 1, name: '公司' }, { id: 2, name: '个人' }],
  folders: [folder(8, 'Z'), folder(5, 'B', 8), folder(9, 'A'), folder(3, '开发', 5),
    folder(2, 'A', 8), folder(6, '个人目录', null, 2)],
};
new Function('module', 'require', outputFiles[0].text)(module,
  id => id === '@/stores/appStore' ? { useAppStore: () => state } : id === '@/lib/db' ? {} : require(id));

let current;
function Form() {
  const [value, onChange] = useState({ spaceId: 1, folderId: 3, tagIds: [7] });
  current = value;
  return createElement(module.exports.EntryLocation, { value, onChange });
}
const root = createRoot(document.querySelector('main'));
await act(async () => root.render(createElement(Form)));
const trigger = () => document.querySelector('[role=combobox]');
const rows = () => Array.from(document.querySelectorAll('[role=treeitem]'));
const click = element => act(async () => { element.click(); });
const key = (key, target = trigger()) => act(async () => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});

assert.equal(trigger().textContent, 'Z / B / 开发');
trigger().getBoundingClientRect = () => ({ top: 600, bottom: 640, width: 260, left: 90 });
await click(trigger());
assert.equal(document.querySelector('[role=tree]').style.bottom, '174px');
assert.deepEqual(rows().map(row => row.textContent), ['未分类', 'Z', 'B', '开发', 'A', 'A']);
assert.deepEqual(rows().map(row => row.getAttribute('aria-level')), ['1', '1', '2', '3', '2', '1']);
assert.equal(rows()[3].getAttribute('aria-selected'), 'true');
await click(rows()[1].querySelector('button'));
assert.deepEqual(rows().map(row => row.textContent), ['未分类', 'Z', 'A']);
assert.equal(current.folderId, 3);
await key('ArrowRight');
await key('ArrowRight');
await key('Enter');
assert.equal(current.folderId, 5);
assert.deepEqual(current.tagIds, [7]);
assert.equal(rows().length, 0);
await click(trigger());
await click(rows()[4]);
assert.equal(current.folderId, 2);
assert.equal(trigger().textContent, 'Z / A');
await click(trigger());
await key('ArrowLeft');
await key('Escape');
assert.equal(rows().length, 0);
assert.equal(current.folderId, 2);
await click(trigger());
await click(rows()[0]);
assert.equal(current.folderId, null);
await act(async () => {
  const select = document.querySelector('select');
  select.value = '2';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
});
await click(trigger());
assert.deepEqual(rows().map(row => row.textContent), ['未分类', '个人目录']);
await act(async () => { document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); });
assert.equal(rows().length, 0);
// Moving a folder only writes when the user explicitly confirms a valid destination.
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
const moves = [];
let closed = 0;
let saved = 0;
const openMove = async id => {
  const item = state.folders.find(f => f.id === id);
  await act(async () => root.render(null));
  await act(async () => root.render(createElement(module.exports.SidebarDialog, {
    folders: state.folders,
    dialog: { kind: 'move', item, space: { ...state.spaces[0], icon: 'Layers', color: '#7DD3C0' } },
    onClose: () => closed++, onSaved: async () => saved++,
    onMove: async (source, parent) => moves.push([source.id, parent]),
  })));
};
const confirm = () => document.querySelector('button[type=submit]');
const names = () => rows().map(row => row.getAttribute('aria-label'));
await openMove(3);
assert.deepEqual(names(), ['空间根目录', 'Z', 'B', 'A', 'A']);
assert.deepEqual(rows().map(row => row.getAttribute('aria-level')), ['1', '1', '2', '2', '1']);
assert.equal(rows()[2].getAttribute('aria-selected'), 'true');
assert.equal(confirm().disabled, true);
await click(rows()[1].querySelector('button'));
assert.deepEqual(names(), ['空间根目录', 'Z', 'A']);
assert.equal(confirm().disabled, true);
await click(rows()[1].querySelector('button'));
await click(rows()[3]);
assert.equal(rows()[3].getAttribute('aria-selected'), 'true');
assert.equal(confirm().parentElement.textContent, '取消确认移动');
assert.equal(confirm().disabled, false);
await click(rows()[2]);
assert.equal(confirm().disabled, true);
await click(rows()[0]);
await click([...document.querySelectorAll('button')].find(button => button.textContent === '取消'));
assert.equal(closed, 1);
await openMove(3);
await click(rows()[3]);
await click(document.querySelector('[aria-label="关闭"]'));
assert.equal(closed, 2);
await openMove(3);
await click(rows()[3]);
const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
await act(async () => {
  // jsdom does not synthesize the dialog cancel event when Escape is pressed.
  if (document.querySelector('[role=tree]').dispatchEvent(escape)) {
    document.querySelector('dialog').dispatchEvent(new window.Event('cancel', { cancelable: true }));
  }
});
assert.equal(closed, 3);
assert.deepEqual(moves, []);

await openMove(5);
assert.deepEqual(names(), ['空间根目录', 'Z', 'A']); // Subtree height rules out level two parents.
const tree = document.querySelector('[role=tree]');
await key('End', tree);
await key('Enter', tree);
assert.equal(rows()[2].getAttribute('aria-selected'), 'true');
assert.deepEqual(moves, []);
await click(confirm());
assert.deepEqual(moves, [[5, 9]]);
assert.equal(saved, 1);
await click(confirm());
assert.equal(moves.length, 1);

await openMove(8);
assert.deepEqual(names(), ['空间根目录']);
assert.equal(confirm().disabled, true);
await openMove(2);
await click(rows()[0]);
await click(confirm());
assert.deepEqual(moves, [[5, 9], [2, null]]);
assert.equal(saved, 2);
await openMove(3);
await click(rows()[3]); // Z / A, not the top-level A.
await click(confirm());
assert.deepEqual(moves.at(-1), [3, 2]);
assert.equal(saved, 3);
await act(async () => root.unmount());
window.close();
console.log('PASS: three-level folder picker, sibling order, collapse, keyboard, duplicate names, spaces, dismissal and confirmed folder moves');
