import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const transpile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const readiness = {};
vm.runInNewContext(transpile('../src/lib/captureReadiness.ts'), { exports: readiness, AbortController });
const compiled = transpile('../src/components/ScreenCaptureOverlay.tsx');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

async function checkStartup(locks) {
  const effects = [];
  const listeners = new Map();
  const calls = [];
  const errors = [];
  const warnings = [];
  let session = null;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    navigator: { locks },
    window: { location: { search: '?ownerId=overlay-owner' } },
    URLSearchParams,
    console: { error: (...args) => errors.push(args), warn: (...args) => warnings.push(args) },
    require(name) {
      if (name === 'react') return {
        useState: () => [session, (value) => { session = typeof value === 'function' ? value(session) : value; }],
        useEffect: (effect) => effects.push(effect),
      };
      if (name === '@tauri-apps/api/core') return { invoke: async (command, args) => calls.push({ command, args }) };
      if (name === '@tauri-apps/api/event') return {
        listen: async (event, callback, options) => {
          assert.equal(options?.target, 'screen-capture-overlay-owner', 'only listen on the owning window');
          listeners.set(event, callback);
          return () => listeners.delete(event);
        },
      };
      if (name.endsWith('/captureReadiness')) return readiness;
      return {};
    },
  });
  assert.equal(exports.ScreenCaptureOverlay(), null);
  const cleanup = effects[0]();
  await flush();
  assert.equal(errors.length, 0);
  assert.equal(calls.length, 1, 'a pending or failed Web Lock must not stall native readiness');
  assert.equal(calls[0].command, 'screen_capture_loaded');
  assert.equal(calls[0].args.ownerId, 'overlay-owner');
  assert.equal(listeners.size, 2, 'both listeners must exist before announcing readiness');

  const start = listeners.get('fallvault:screen-capture-start');
  const clear = listeners.get('fallvault:screen-capture-clear');
  start({ payload: 'first' });
  assert.equal(session, 'first');
  clear({ payload: 'first' });
  assert.equal(session, null);
  start({ payload: 'second' });
  clear({ payload: 'first' });
  assert.equal(session, 'second', 'late cleanup must not clear the next capture');

  cleanup();
  start({ payload: 'disposed' });
  await flush();
  assert.equal(session, 'second');
  assert.equal(listeners.size, 0, 'closing must remove the event subscriptions');
  return warnings;
}

let aborted = false;
await checkStartup({
  request(_name, { signal }) {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    });
  },
});
assert.equal(aborted, true, 'closing must cancel a pending lock request');
const warnings = await checkStartup({ request: () => Promise.reject(new Error('lock service unavailable')) });
assert.equal(warnings.length, 1, 'lock failure is reported without blocking screenshot startup');
await checkStartup(undefined);
console.log('Capture overlay startup checks passed');

// Drive the real session effect through delayed native responses and bitmap decoding.
const sessionSource = ts.transpileModule(
  `${readFileSync(new URL('../src/components/ScreenCaptureOverlay.tsx', import.meta.url), 'utf8')}\nexport { CaptureSession };`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
).outputText;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
async function checkSession(cancelAt) {
  const calls = [];
  const effects = [];
  const errors = [];
  const infoGate = deferred();
  const pixelsGate = deferred();
  const bitmapGate = deferred();
  const window = new EventTarget();
  window.location = { search: '?ownerId=owner' };
  const pixels = new Uint8Array(70);
  const header = new DataView(pixels.buffer);
  pixels[0] = 66; pixels[1] = 77;
  header.setInt32(18, 2, true); header.setInt32(22, -2, true);
  const info = { width: 2, height: 2, isEn: false };
  const bitmap = { close: () => calls.push('bitmap.close') };
  const canvas = { width: 1, height: 1, getContext: () => ({
    clearRect() {}, drawImage: () => calls.push('draw'),
  }) };
  const exports = {};
  const jsx = (type, props) => {
    if (type === 'canvas') props.ref.current = canvas;
    return { type, props };
  };
  vm.runInNewContext(sessionSource, {
    exports, window, URLSearchParams, ArrayBuffer, Uint8Array, DataView, Blob,
    console: { error: (...args) => errors.push(args) },
    createImageBitmap: () => {
      calls.push('decode');
      return cancelAt === 'decode' ? bitmapGate.promise : Promise.resolve(bitmap);
    },
    require(name) {
      if (name === 'react') return {
        useState: (value) => [value, () => {}],
        useRef: (value) => ({ current: value }),
        useEffect: (effect) => effects.push(effect),
      };
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === '@tauri-apps/api/core') return {
        invoke: async (command) => {
          calls.push(command);
          if (command === 'get_screen_capture_info') return cancelAt === 'info' ? infoGate.promise : info;
          if (command === 'capture_screen_region') return ['pixels', 'dispose'].includes(cancelAt) ? pixelsGate.promise : pixels;
        },
      };
      return {};
    },
  });
  exports.CaptureSession({ sessionId: 'session' });
  const cleanups = effects.map((effect) => effect()).filter(Boolean);
  await flush();
  if (cancelAt === 'dispose') cleanups.forEach((cleanup) => cleanup());
  else if (cancelAt) {
    const escape = new Event('keydown', { cancelable: true });
    Object.defineProperty(escape, 'key', { value: 'Escape' });
    window.dispatchEvent(escape);
    await flush();
  }
  infoGate.resolve(info); pixelsGate.resolve(pixels); bitmapGate.resolve(bitmap);
  await flush();
  assert.equal(errors.length, 0);
  if (cancelAt) {
    assert.ok(!calls.includes('show_screen_capture'), 'late data must not show a cancelled/disposed session');
    if (cancelAt === 'info') assert.ok(!calls.includes('capture_screen_region'), 'cancel before info prevents capture');
    if (['pixels', 'dispose'].includes(cancelAt)) assert.ok(!calls.includes('decode'), 'cancel before pixels prevents decoding');
    if (cancelAt === 'decode') assert.equal(calls.filter((call) => call === 'bitmap.close').length, 1);
    if (cancelAt !== 'info') assert.ok(pixels.every((byte) => byte === 0), 'late pixels must be zeroed');
  } else {
    assert.ok(calls.indexOf('draw') < calls.indexOf('show_screen_capture'));
    assert.equal(calls.filter((call) => call === 'bitmap.close').length, 1);
    assert.ok(pixels.every((byte) => byte === 0));
  }
  if (cancelAt !== 'dispose') cleanups.forEach((cleanup) => cleanup());
}
for (const stage of ['info', 'pixels', 'decode', 'dispose', null]) await checkSession(stage);
console.log('Capture session cancellation checks passed');
