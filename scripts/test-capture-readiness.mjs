import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/captureReadiness.ts', import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports, AbortController });
const { keepCaptureWindowReady } = exports;
const active = new Set();
let requests = 0;
let scheduled;
const locks = {
  request(name, { signal }, callback) {
    requests++;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        if (!active.has(name)) reject(new Error('aborted'));
      }, { once: true });
      scheduled = async () => {
        if (signal.aborted) return;
        active.add(name);
        try { await callback(); resolve(); }
        finally { active.delete(name); }
      };
    });
  },
};
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

const first = keepCaptureWindowReady(locks, 'one');
let ready = false;
void first.ready.then(() => { ready = true; });
await flush();
assert.equal(ready, false, 'must not announce readiness before acquiring the lock');
const lifetime = scheduled();
await first.ready;
assert.ok(active.has('fallvault-capture-one'));
await flush();
assert.equal(requests, 1, 'readiness requires one held lock, without polling');
first.release();
first.release();
await lifetime;
assert.equal(active.size, 0, 'closing must release the held lock');

const cancelled = keepCaptureWindowReady(locks, 'cancelled');
cancelled.release();
await cancelled.ready;
await scheduled();
assert.equal(active.size, 0, 'closing before acquisition must not leave a late lock');

const failure = new Error('lock service unavailable');
const rejected = keepCaptureWindowReady({ request: () => Promise.reject(failure) }, 'failure');
await assert.rejects(rejected.ready, (error) => error === failure);
rejected.release();
await keepCaptureWindowReady(undefined, 'unsupported').ready;
console.log('Capture readiness lifecycle checks passed');
