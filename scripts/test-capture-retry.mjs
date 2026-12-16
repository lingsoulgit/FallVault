import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

// Exercise the real button handlers with mocked hooks and native IPC, without opening windows.
const require = createRequire(import.meta.url);
const hooks = [];
const effects = [];
const listeners = new Set();
const calls = [];
const toasts = [];
const warnings = [];
const window = new EventTarget();
const document = new EventTarget();
let focused = true;
document.visibilityState = 'visible';
document.hasFocus = () => focused;
let cursor = 0;
let delayRelease = false;
let rejectNextPreparation = false;
const pendingReleases = [];
const invoke = async (command, args) => {
  calls.push({ command, args });
  if (command === 'prepare_screen_capture' && rejectNextPreparation) {
    rejectNextPreparation = false;
    throw new Error('synthetic preparation failure');
  }
  if (command === 'release_screen_capture' && delayRelease) {
    await new Promise((resolve) => { pendingReleases.push(resolve); });
  }
};
const react = {
  useState(initial) {
    const index = cursor++;
    if (!(index in hooks)) hooks[index] = initial;
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value; }];
  },
  useRef(initial) {
    const index = cursor++;
    return hooks[index] ??= { current: initial };
  },
  useEffect(effect) { effects.push(effect); },
};
const source = readFileSync(new URL('../src/components/TotpQrTools.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
vm.runInNewContext(compiled, {
  exports, crypto: { randomUUID }, console: { ...console, warn: (...args) => warnings.push(args) },
  setTimeout, clearTimeout, window, document,
  require(name) {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return require(name);
    if (name === '@tauri-apps/api/core') return { invoke };
    if (name === '@tauri-apps/api/event') return {
      listen: async (_event, callback, options) => {
        assert.equal(options?.target, 'main');
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    if (name.endsWith('/toastStore')) return { useToastStore: () => ({ addToast: (...args) => toasts.push(args) }) };
    return new Proxy({}, { get: (_target, key) => key === '__esModule' ? true : String(key) });
  },
});
const tree = exports.TotpQrTools({ isEn: false, shareValue: '', shareLabel: '', onDetected: () => true });
const cleanups = effects.map((effect) => effect()).filter(Boolean);
function findCapture(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.onClick?.name === 'handleScreenCapture') return node.props.onClick;
  const children = node.props?.children;
  for (const child of Array.isArray(children) ? children.flat(Infinity) : [children]) {
    const handler = findCapture(child);
    if (handler) return handler;
  }
  return null;
}
const click = findCapture(tree);
assert.ok(click, 'capture button must exist');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const opens = () => calls.filter(({ command }) => command === 'open_screen_capture');
const emit = (payload) => [...listeners].forEach((callback) => callback({ payload }));

await click();
const first = opens().at(-1).args;
const releasesBeforeCaptureBlur = calls.filter(({ command }) => command === 'release_screen_capture').length;
focused = false;
window.dispatchEvent(new Event('blur'));
assert.equal(calls.filter(({ command }) => command === 'release_screen_capture').length, releasesBeforeCaptureBlur,
  'the main window losing focus during capture must not destroy the capture window');
focused = true;
window.dispatchEvent(new Event('focus'));
emit({ sessionId: first.sessionId, outcome: 'ready' });
emit({ sessionId: first.sessionId, outcome: 'empty' });
await click();
const second = opens().at(-1).args;
assert.equal(second.ownerId, first.ownerId, 'successful completion should reuse the warm window');
assert.notEqual(second.sessionId, first.sessionId);
emit({ sessionId: second.sessionId, outcome: 'error', value: '淡出并抓取屏幕：模拟错误' });
await flush();
assert.ok(toasts.at(-1)[0].includes('模拟错误'), 'show the actual error reason');
await click();
const retry = opens().at(-1).args;
assert.notEqual(retry.ownerId, second.ownerId, 'failure must use a fresh native window label');
emit({ sessionId: second.sessionId, outcome: 'error', value: 'late old error' });
await click();
assert.equal(opens().length, 3, 'late old events must not clear the active retry');
emit({ sessionId: retry.sessionId, outcome: 'decoded', value: 'synthetic-test-key' });

focused = false;
window.dispatchEvent(new Event('blur'));
assert.ok(calls.some(({ command, args }) => command === 'release_screen_capture' && args.ownerId === retry.ownerId),
  'background idle must release the warm capture page and its readiness lock');
const preparesWhileBackground = calls.filter(({ command }) => command === 'prepare_screen_capture').length;
document.visibilityState = 'hidden';
document.dispatchEvent(new Event('visibilitychange'));
await flush();
assert.equal(calls.filter(({ command }) => command === 'prepare_screen_capture').length, preparesWhileBackground);
focused = true;
document.visibilityState = 'visible';
window.dispatchEvent(new Event('focus'));
await click();
const resumed = opens().at(-1).args;
assert.notEqual(resumed.ownerId, retry.ownerId, 'foreground restore must prepare a fresh, unfrozen window');
emit({ sessionId: resumed.sessionId, outcome: 'decoded', value: 'synthetic-test-key' });

focused = false;
window.dispatchEvent(new Event('blur'));
rejectNextPreparation = true;
focused = true;
window.dispatchEvent(new Event('focus'));
const failedOwner = calls.filter(({ command }) => command === 'prepare_screen_capture').at(-1).args.ownerId;
await flush();
assert.ok(warnings.some((args) => String(args[1]).includes('synthetic preparation failure')));
assert.ok(calls.some(({ command, args }) => command === 'release_screen_capture' && args.ownerId === failedOwner),
  'a rejected prewarm must clean up its native window even if preparation metadata is gone');
await click();
const afterPreparationFailure = opens().at(-1).args;
assert.notEqual(afterPreparationFailure.ownerId, failedOwner, 'a rejected prewarm must not leave the button using a stale label');
emit({ sessionId: afterPreparationFailure.sessionId, outcome: 'decoded', value: 'synthetic-test-key' });

// A renderer can stop responding even after it announced readiness.
await click();
const stalled = opens().at(-1).args;
const beforeRecovery = opens().length;
emit({ sessionId: stalled.sessionId, outcome: 'retry' });
await flush();
const recovered = opens().at(-1).args;
assert.equal(opens().length, beforeRecovery + 1);
assert.notEqual(recovered.ownerId, stalled.ownerId);
assert.notEqual(recovered.sessionId, stalled.sessionId);
emit({ sessionId: stalled.sessionId, outcome: 'retry' });
emit({ sessionId: recovered.sessionId, outcome: 'retry' });
await flush();
assert.equal(opens().length, beforeRecovery + 1, 'retry only once for each user click');
assert.equal(listeners.size, 0);
assert.match(toasts.at(-1)[0], /未响应/);

await click();
const lostFocus = opens().at(-1).args;
const beforeBlur = opens().length;
focused = false;
window.dispatchEvent(new Event('blur'));
emit({ sessionId: lostFocus.sessionId, outcome: 'retry' });
await flush();
assert.equal(opens().length, beforeBlur, 'never auto-start a new capture in the background');
focused = true;
window.dispatchEvent(new Event('focus'));

// Keep native releases pending through repeated foreground changes, then deliver them late.
delayRelease = true;
const rotatedOwners = new Set();
for (let index = 0; index < 160; index++) {
  focused = false;
  window.dispatchEvent(new Event('blur'));
  focused = true;
  window.dispatchEvent(new Event('focus'));
  await click();
  const current = opens().at(-1).args;
  assert.ok(!rotatedOwners.has(current.ownerId), 'foreground cycles must never recycle a label');
  rotatedOwners.add(current.ownerId);
  emit({ sessionId: first.sessionId, outcome: 'error', value: 'delayed old result' });
  const opensBeforeSecondClick = opens().length;
  await click();
  assert.equal(opens().length, opensBeforeSecondClick, 'an old result must not unlock the active capture');
  emit({ sessionId: current.sessionId, outcome: 'decoded', value: 'synthetic-test-key' });
}
delayRelease = false;
pendingReleases.splice(0).forEach((resolve) => resolve());
await flush();

await click();
const last = opens().at(-1).args;
delayRelease = true;
emit({ sessionId: last.sessionId, outcome: 'error', value: 'synthetic error' });
const preparedBeforeClose = calls.filter(({ command }) => command === 'prepare_screen_capture').length;
cleanups.forEach((cleanup) => cleanup());
delayRelease = false;
pendingReleases.forEach((resolve) => resolve());
await flush();
assert.equal(calls.filter(({ command }) => command === 'prepare_screen_capture').length, preparedBeforeClose,
  'closing the form must cancel queued window preparation');
assert.equal(listeners.size, 0);
console.log('Capture retry lifecycle checks passed');
