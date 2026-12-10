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
        listen: async (event, callback) => {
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
