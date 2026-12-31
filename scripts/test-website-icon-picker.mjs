import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const compile = (source) => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
const entryIcons = {};
vm.runInNewContext(compile(readFileSync(new URL('../src/lib/entryIcon.ts', import.meta.url), 'utf8')), {
  exports: entryIcons, URL, require: () => ({ convertFileSrc: (path) => `asset://${path}` }),
});
const { DOMAIN_INITIAL_ICON, getEntryIconUrl, getWebsiteDomain, configureIconDirectory } = entryIcons;
configureIconDirectory('C:\\vault\\media\\icons');
const managed = `icon_${'a'.repeat(64)}.png`;
assert.equal(getEntryIconUrl('https://example.com/icon.png', 'example.com'), null, 'display must never return an HTTP URL');
assert.equal(getEntryIconUrl('https://icons.example/source', 'example.com', managed), `asset://C:\\vault\\media\\icons\\${managed}`);
assert.equal(getEntryIconUrl('Lock', 'example.com'), null);
assert.equal(getWebsiteDomain('HTTPS://WWW.Example.com/login'), 'example.com');
assert.equal(getWebsiteDomain('https://app.example.com'), 'app.example.com');
assert.equal(getWebsiteDomain('https://abcdefa'), '');
assert.match(decodeURIComponent(getEntryIconUrl(DOMAIN_INITIAL_ICON, 'navicat.com')), />N<\/text>/);
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const code = compile(readFileSync(new URL('../src/components/WebsiteIconPicker.tsx', import.meta.url), 'utf8'));
function mount(overrides = {}) {
  const hooks = [], images = [], timers = new Map(), selections = [], downloads = [], metadata = [];
  let cursor = 0, dirty = false, effects = [], nextTimer = 0;
  let props = { website: 'https://www.navicat.com', selectedIcon: 'Lock',
    onWebsiteChange: (website) => { props.website = website; },
    onSelect: (url, data) => { selections.push({ url, data }); props.selectedIcon = url; }, ...overrides };
  const react = {
    useId: () => 'website-input',
    useState(initial) { const slot = hooks[cursor++] ??= { value: initial }; return [slot.value, (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
    }]; },
    useLayoutEffect(effect, deps) { return react.useEffect(effect, deps); },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useEffect(effect, deps) { const slot = hooks[cursor++] ??= {}; if (!slot.deps || deps.some((dep, i) => !Object.is(dep, slot.deps[i]))) {
      slot.deps = deps; effects.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
    } },
  };
  class FakeImage { naturalWidth = 128; naturalHeight = 128; constructor() { images.push(this); }
    complete(ok = true) { if (this.src) { if (ok) this.onload?.(); else this.onerror?.(); } } }
  const exports = {};
  vm.runInNewContext(code, { exports, URL, Map, Image: FakeImage, console,
    setTimeout: (callback) => { const id = ++nextTimer; timers.set(id, callback); return id; }, clearTimeout: (id) => timers.delete(id),
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return require(name);
      if (name === '@/lib/entryIcon') return entryIcons;
      if (name === '@/lib/iconStore') return {
        getCachedIcons: async () => overrides.cached || [],
        fetchIconData: async (url, provider) => { downloads.push({ url, provider }); return overrides.fetch ? overrides.fetch(url) : `data:image/png;base64,${Buffer.from(url).toString('base64')}`; },
      };
      if (name === '@tauri-apps/api/core') return { invoke: async (command, args) => { metadata.push(args); assert.equal(command, 'fetch_website_metadata'); return overrides.metadata ? overrides.metadata(args) : { title: 'Page title', icons: [] }; } };
      if (name === 'lucide-react') return { Check: 'check', Globe: 'globe' };
      throw new Error(name);
    },
  });
  function render() { let tree; do { dirty = false; cursor = 0; effects = []; tree = exports.WebsiteIconPicker(props); effects.forEach((effect) => effect()); } while (dirty); return tree; }
  function nodes(predicate, node = render()) { if (!node || typeof node !== 'object') return []; return [...(predicate(node) ? [node] : []), ...[node.props?.children].flat(Infinity).flatMap((child) => nodes(predicate, child ?? null))]; }
  return { images, downloads, metadata, selections,
    choices: () => nodes((node) => node.type === 'button' && 'aria-pressed' in node.props),
    fetch: () => nodes((node) => node.type === 'button' && !('aria-pressed' in node.props))[0].props.onClick(),
    status: () => nodes((node) => node.props?.role === 'status')[0]?.props.children,
    disabled: () => nodes((node) => node.type === 'button' && !('aria-pressed' in node.props))[0].props.disabled,
    input: (website) => nodes((node) => node.type === 'input')[0].props.onChange({ target: { value: website } }),
    timeout: () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    unmount: () => hooks.forEach((slot) => slot?.cleanup?.()),
  };
}
const picker = mount();
assert.equal(picker.choices().length, 1, 'initial icon can be selected without any network request');
await flush();
assert.equal(picker.downloads.length, 0, 'typing and mounting must never auto-fetch');
assert.equal(picker.metadata.length, 0);
const request = picker.fetch(); await flush();
assert.equal(picker.downloads.length, 6, 'manual fetch starts every unique source concurrently');
assert.ok(picker.images.every((image) => image.src.startsWith('data:')), 'all previews must use downloaded memory bytes');
picker.images[0].complete(); await flush();
assert.equal(picker.choices().length, 2, 'fast source displays before slower sources');
assert.equal(picker.selections.length, 0, 'loading must not select an icon');
picker.choices()[0].props.onClick();
assert.ok(picker.selections[0].url.startsWith('https://'));
assert.ok(picker.selections[0].data.startsWith('data:'));
picker.images.forEach((image) => image.complete()); await request;
assert.equal(picker.choices().length, 7);
const cached = mount({ cached: [{ url: managed, imageUrl: 'data:image/png;base64,aA==', label: '本地缓存', priority: 0 }] });
cached.choices(); await flush();
assert.equal(cached.choices().length, 2);
assert.equal(cached.downloads.length, 0); assert.equal(cached.metadata.length, 0);
cached.choices()[0].props.onClick(); assert.equal(cached.selections[0].url, managed);
const refresh = cached.fetch(); await flush();
assert.equal(cached.downloads.length, 6, 'explicit fetch again can refresh cached candidates');
cached.timeout(); await refresh;
for (const website of ['https://abcdefa', 'https://example.', 'https://example.c', 'ftp://example.com']) {
  const invalid = mount({ website }); assert.ok(invalid.disabled()); await invalid.fetch();
  assert.equal(invalid.downloads.length, 0); assert.equal(invalid.metadata.length, 0);
}
let completeMetadata;
const titles = [];
const discover = mount({ metadata: () => new Promise((resolve) => { completeMetadata = resolve; }), onTitle: (...args) => titles.push(args) });
const discovering = discover.fetch(); await flush(); discover.images[5].complete(); await flush();
assert.equal(discover.choices()[0].props['aria-label'], '选择 Icon Horse');
completeMetadata({ title: 'Declared title', icons: [{ url: 'https://cdn.example.com/icon.svg', kind: 'favicon', size: 4294967295 }, { url: 'https://www.navicat.com/favicon.ico', kind: 'favicon', size: 32 }] });
await flush(); assert.equal(discover.images.length, 7, 'HTML-declared duplicates must reuse the same request');
discover.images.forEach((image) => image.complete()); await discovering;
assert.equal(discover.choices()[0].props['aria-label'], '选择 网站声明');
assert.equal(titles[0][1], 'Declared title');
let oldMetadata;
const stale = mount({ metadata: () => new Promise((resolve) => { oldMetadata = resolve; }) });
const oldRequest = stale.fetch(); await flush(); stale.input('new-example.com');
oldMetadata({ title: 'Old', icons: [{ url: 'https://old.example/icon.png', kind: 'favicon', size: 128 }] });
await oldRequest; assert.equal(stale.images.length, 6); assert.equal(stale.choices().length, 1);

const failedMetadata = mount({ metadata: async () => { throw '读取网页失败: InvalidCertificate(UnknownIssuer)'; } });
const failedRequest = failedMetadata.fetch(); await flush();
failedMetadata.images.forEach((image) => image.complete()); await failedRequest;
assert.match(failedMetadata.status(), /点击下方图标/);
assert.doesNotMatch(failedMetadata.status(), /失败|证书|超时/, 'a failed optional source must not disturb successful candidates');
assert.equal(failedMetadata.choices().length, 7, 'metadata failure must not hide successful third-party icons');
failedMetadata.input('new.example'); assert.equal(failedMetadata.status(), '');
const timedMetadata = mount({ metadata: () => new Promise(() => {}) });
const timedRequest = timedMetadata.fetch(); await flush(); timedMetadata.timeout(); await timedRequest;
assert.match(timedMetadata.status(), /未获取到网站图标/);
assert.doesNotMatch(timedMetadata.status(), /超时/, 'technical failure details stay in the log');
const allFailed = mount({ metadata: async () => { throw 'UnknownIssuer'; } });
const allFailedRequest = allFailed.fetch(); await flush();
assert.match(allFailed.status(), /正在获取图标/, 'do not report failure while other sources are still loading');
allFailed.images.forEach((image) => image.complete(false)); await allFailedRequest;
assert.equal(allFailed.choices().length,1);
assert.match(allFailed.status(), /未获取到网站图标/);
assert.doesNotMatch(allFailed.status(), /证书|UnknownIssuer/);

const candidateSnapshots = [];
const observed = mount({ onCandidatesChange: (website,images) => candidateSnapshots.push({website,images}) });
observed.choices(); await flush();
const observedRequest = observed.fetch(); await flush(); observed.choices();
assert.equal(candidateSnapshots.at(-1).images.length,0,'downloaded but undecoded images are not eligible');
observed.images[0].complete(); observed.choices();
const firstSnapshot = [...candidateSnapshots.at(-1).images];
assert.equal(firstSnapshot.length,1);
observed.images.slice(1).forEach((image)=>image.complete()); await observedRequest; observed.choices();
assert.equal(candidateSnapshots.at(-1).images.length,6);
assert.equal(firstSnapshot.length,1,'late completions do not mutate an existing snapshot');
observed.input('https://new.example'); observed.choices();
assert.equal(candidateSnapshots.at(-1).website,'https://new.example');
assert.equal(candidateSnapshots.at(-1).images.length,0);

// Exercise the actual domain-change handler without writing files or touching a database.
const modal = ts.createSourceFile('EntryModal.tsx', readFileSync(new URL('../src/components/EntryModal.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const handlers = {};
function visit(node) { if (ts.isVariableDeclaration(node) && ['handleWebsiteChange', 'handleSelectWebsiteIcon', 'handleWebsiteTitle', 'handleSave'].includes(node.name.getText(modal))) handlers[node.name.getText(modal)] = node.initializer.getText(modal); ts.forEachChild(node, visit); }
visit(modal);
let form = { website: 'https://www.example.com', icon: managed, title: '' };
const context = { exports: {}, loadedIconCandidates: { current: {website: 'https://www.example.com',images:['data:image/png;base64,aA==']} }, getWebsiteDomain, DOMAIN_INITIAL_ICON, customIcon: managed, form, iconDomain: { current: 'example.com' }, isEditing: false,
  setCustomIcon: (icon) => { context.customIcon = icon; }, setIconPreview: (data) => { context.preview = data; },
  setForm: (update) => { form = update(form); context.form = form; },
};
vm.runInNewContext(compile(Object.entries(handlers).map(([name, fn]) => `exports.${name} = ${fn};`).join('\n')), context);
context.exports.handleWebsiteChange('http://example.com/login'); assert.equal(context.customIcon, managed, 'protocol and path changes keep the icon');
context.exports.handleWebsiteChange('https://other.example.com'); assert.equal(context.customIcon, null); assert.equal(form.icon, '');
context.customIcon = DOMAIN_INITIAL_ICON; context.iconDomain.current = 'example.com';
context.exports.handleWebsiteChange('https://new-example.com'); assert.equal(context.customIcon, DOMAIN_INITIAL_ICON);
context.exports.handleWebsiteTitle('https://new-example.com', 'Title'); assert.equal(form.title, 'Title');
context.exports.handleWebsiteTitle('https://new-example.com', 'Other'); assert.equal(form.title, 'Title');
context.exports.handleWebsiteTitle('https://old.example.com', 'Stale'); assert.equal(form.title, 'Title');

// Cards and details must honor the saved icon choice, including the no-selection default.
function renderEntry(componentName, icon, file) {
  const entry = {
    id: 1, title: 'Example', website: 'https://www.navicat.com', icon, icon_file:file,
    username: '', password: '', notes: '', totp_secret: '', customFields: [],
    folder_name: '', tag_names: '', tag_colors: '', is_favorite: false,
  };
  const state = { entries: [entry], selectedEntryId: 1, isDetailOpen: true, settings: { language: 'zh' } };
  const exports = {};
  const source = readFileSync(new URL(`../src/components/${componentName}.tsx`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    exports, URL,
    require(name) {
      if (name === 'react') return { useState: (initial) => [initial, () => {}], useEffect() {} };
      if (name === 'react/jsx-runtime') return require(name);
      if (name === '@/lib/entryIcon') return entryIcons;
      if (name === '@/stores/appStore') return { useAppStore: (selector) => selector ? selector(state) : state };
      if (name === '@/stores/toastStore') return { useToastStore: () => ({ addToast() {} }) };
      return new Proxy({}, { get: (_target, key) => key === '__esModule' ? true : String(key) });
    },
  });
  const tree = exports[componentName]({ entry });
  const images = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'img') images.push(node.props.src);
    [node.props?.children].flat(Infinity).forEach(walk);
  }
  walk(tree);
  return images;
}
for (const componentName of ['EntryCard', 'EntryDetail']) {
  for (const icon of ['', 'Lock']) {
    assert.equal(renderEntry(componentName, icon).length, 0, `${componentName} must not fetch an unsolicited favicon when no icon was selected`);
  }
  const selectedUrl = 'https://icon.horse/icon/navicat.com/128?fallback=404';
  assert.deepEqual(renderEntry(componentName, selectedUrl), [], 'legacy URL references must not issue display requests');
  const initialImages = renderEntry(componentName, DOMAIN_INITIAL_ICON);
  assert.equal(initialImages.length, 1);
  assert.match(decodeURIComponent(initialImages[0]), />N<\/text>/);
  assert.deepEqual(renderEntry(componentName, '', 'C:\\vault\\media\\icons\\uploaded.png'), ['asset://C:\\vault\\media\\icons\\uploaded.png']);
}

const saveCalls = [];
let completeSave;
const loadedSnapshot = { current: { website: 'https://www.navicat.com', images: ['data:image/png;base64,already-loaded'] } };
const saveContext = { exports: {}, getWebsiteDomain, DOMAIN_INITIAL_ICON, isEditing:false, isEn:false,editingEntry:null,
  tagsReady: true, siteText: '', httpsOrigin: value => new URL(value).origin, maxSites: 1,
  form:{space_id: 2, title:'Navicat',website:'https://www.navicat.com'}, customIcon:'https://icons.duckduckgo.com/ip3/navicat.com.ico',
  iconDomain:{current:'navicat.com'},iconPreview:{icon:'https://icons.duckduckgo.com/ip3/navicat.com.ico',url:'data:image/x-icon;base64,selected'},
  loadedIconCandidates: loadedSnapshot,customFields:[],selectedTags:[],attachments:[],
  createEntry(...args) { saveCalls.push(args);return new Promise((resolve)=>{completeSave=resolve;}); },
  updateEntry(){throw new Error('unexpected update');},addToast(){},refreshAll:async()=>{},setIsEntryModalOpen(){},setEditingEntry(){},setNewEntryPrefill(){},
};
vm.runInNewContext(compile('export const handleSave = '+handlers.handleSave),saveContext);
const saving = saveContext.exports.handleSave();
assert.equal(saveCalls.length,1,'saving must not wait for pending picker requests');
assert.equal(saveCalls[0][0].space_id, 2);
assert.deepEqual([...saveCalls[0][4]],['data:image/png;base64,already-loaded']);
loadedSnapshot.current.images.push('data:image/png;base64,completed-later');
assert.equal(saveCalls[0][4].length,1,'the modal passes a frozen candidate snapshot');
completeSave(123);await saving;
console.log('PASS icon picker: explicit network fetch, cache-only display, incremental loading, HTML priority, domain reset, initials and legacy local uploads');
