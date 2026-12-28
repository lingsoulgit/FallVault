import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SourceTextModule } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const origin = 'https://account.example.org';
const manifest = JSON.parse(readFileSync('dist/manifest.json', 'utf8'));
const html = readFileSync('dist/index.html', 'utf8');
const entry = pathToFileURL('dist/' + html.match(/script [^>]*src="([^"]+)"/)[1]);
const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, x => String.fromCharCode(97 + parseInt(x, 16)));

test('manifest and native host agree on a single allowed extension', () => {
  const rust = readFileSync('../src-tauri/src/browser_bridge.rs', 'utf8');
  assert.ok(rust.includes('chrome-extension://' + id + '/'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, 'index.html');
  assert.deepEqual(manifest.permissions.sort(), ['activeTab', 'nativeMessaging', 'scripting', 'storage']);
  assert.ok(!manifest.host_permissions && !manifest.content_scripts);
});

const waitFor = async predicate => {
  for (let i = 0; i < 100; ++i) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('popup did not reach expected state');
};

// Run the built entry and its lazy imports in the same popup context.
async function startPopup(dom, beforeLoad) {
  const context = dom.getInternalVMContext();
  const evaluate = async url => {
    const mod = new SourceTextModule(readFileSync(url, 'utf8'), {
      context, identifier: url.href,
      initializeImportMeta: meta => { meta.url = url.href; },
      importModuleDynamically: specifier => evaluate(new URL(specifier, url)),
    });
    await mod.link(() => assert.fail('unexpected static import'));
    await mod.evaluate();
    return mod;
  };
  await evaluate(entry);
  beforeLoad?.();
  // JSDOM may already have fired its implicit load while linking the module.
  dom.window.dispatchEvent(new dom.window.Event('load'));
}

test('the popup has content before UI import and while both scan and desktop are pending', async () => {
  const dom = new JSDOM(html, { url: 'chrome-extension://' + id + '/', runScripts: 'outside-only' });
  const { window } = dom;
  const doc = window.document;
  const scan = Promise.withResolvers();
  const list = Promise.withResolvers();
  const calls = [];
  const local = storage();
  local.data.token = 'a'.repeat(32);
  window.chrome = {
    storage: { local, session: storage() },
    tabs: { query: async () => [{ id: 11, url: origin }] },
    scripting: { executeScript: () => { calls.push('scan'); return scan.promise; } },
    runtime: { sendNativeMessage: (_, msg) => { calls.push(msg.action); return list.promise; } },
  };
  try {
    await startPopup(dom, () => {
      assert.equal(doc.querySelector('header strong').textContent, 'FallVault');
      assert.ok(doc.querySelector('[role=status]'));
      assert.equal(doc.querySelector('button'), null);
      assert.deepEqual(calls, []);
    });
    await waitFor(() => calls.length === 2);
    assert.deepEqual(calls.sort(), ['list', 'scan']);
    assert.ok(doc.querySelector('[role=status]'));
    assert.ok(doc.querySelector('header button'));
    assert.equal(doc.querySelector('article'), null);
    scan.resolve([{ documentId: 'abc', frameId: 0, result: { login: 'password', otp: false } }]);
    list.resolve({ accounts: [{ id: 1, title: 'alice', hasPassword: true }], pairingId: '0123456789AB' });
    await waitFor(() => doc.querySelector('article button'));
    assert.equal(doc.querySelector('[role=status]'), null);
    assert.equal(doc.querySelector('[title="配对编号"]').textContent, '#0123456789AB');
    assert.equal(calls.length, 2);
  } finally {
    window.close();
  }
});

function storage() {
  const data = {};
  return {
    data, setAccessLevel: async () => {}, get: async key => ({ [key]: data[key] }),
    set: async obj => Object.assign(data, obj), remove: async key => delete data[key],
  };
}

function simulate(failure, initialUrl = origin + '/login', handleRequest) {
  const local = storage();
  const session = storage();
  const calls = [];
  let url = initialUrl;
  const token = 'a'.repeat(32);
  const open = async (markup, changeSite = false, allowError = false) => {
    const { window: site } = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
    site.HTMLInputElement.prototype.getBoundingClientRect = () => ({
      width: 120, height: 40, left: 10, top: 10, right: 130, bottom: 50,
    });
    const dom = new JSDOM(html, { url: 'chrome-extension://' + id + '/', runScripts: 'outside-only' });
    const { window } = dom;
    window.chrome = {
      storage: { local, session },
      tabs: { query: async () => [{ id: 11, url }] },
      runtime: {
        sendNativeMessage: async (host, message) => {
          assert.equal(host, 'com.fall.fallvault');
          if (message.action === 'probe' || message.action === 'ping') {
            calls.push(message.action);
            if (failure === 'offline') return { error: 'offline' };
            if (failure === 'host') throw Error('Host not found');
            if (message.action === 'probe') {
              assert.equal(message.token, undefined);
              return { connected: true, locked: false };
            }
            assert.equal(message.token, token);
            if (failure === 'unpaired') return { error: failure };
            return { connected: true, locked: false, pairingId: '0123456789AB' };
          }
          assert.equal(message.token, token);
          assert.equal(message.origin, origin);
          if (handleRequest) {
            calls.push(message.action);
            return handleRequest(message);
          }
          calls.push(message.action === 'list' ? 'list' : message.mode);
          if (message.action === 'list') return { accounts: ['alice', 'bob'].map((name, i) =>
            ({ id: i + 1, title: name, username: name, hasPassword: true, hasOtp: true })) };
          assert.equal(message.id, 2);
          if (failure) return { error: failure };
          if (changeSite) url = 'https://other.example.org';
          return { fields: message.mode === 'otp' ? { otp: '001234' } : { username: 'bob', password: 'dummy' } };
        },
      },
      scripting: {
        executeScript: async ({ target, func, args }) => {
          assert.equal(target.tabId, 11);
          if (args.length > 1) assert.deepEqual([...target.documentIds], ['abc']);
          else assert.deepEqual([...target.frameIds], [0]);
          const result = site.eval('(' + func.toString() + ')')(...args);
          return [{ frameId: 0, documentId: 'abc', result }];
        },
      },
    };
    await startPopup(dom);
    const doc = window.document;
    if (!local.data.token && failure !== 'offline' && failure !== 'host') {
      await waitFor(() => doc.querySelector('form input'));
      assert.match(doc.querySelector('form p').textContent, /左侧栏.*【浏览器插件】.*新增配对码/);
      assert.doesNotMatch(doc.querySelector('form p').textContent, /设置|HTTPS/);
      const input = doc.querySelector('form input');
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, token);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await waitFor(() => !doc.querySelector('form button').disabled);
      doc.querySelector('form button').click();
    }
    await waitFor(() => (handleRequest && doc.querySelector('.lookup')) ||
      doc.querySelectorAll('article button').length === 2 || doc.querySelector('[role=alert]'));
    if (!allowError) assert.equal(doc.querySelector('[role=alert]')?.textContent, undefined);
    return {
      doc, site, window,
      values: () => Array.from(site.document.querySelectorAll('input'), input => input.value),
      buttons: doc.querySelectorAll('article button'),
    };
  };
  return { open, local, session, calls };
}

test('built popup pairs, selects the second account and prioritises it on the OTP page', async () => {
  const { open, local, session, calls } = simulate();
  const login = await open('<input name=username><input type=password>');
  assert.deepEqual(login.values(), ['', '']);
  login.buttons[1].click();
  await waitFor(() => login.doc.querySelector('.done'));
  assert.deepEqual(login.values(), ['bob', 'dummy']);
  const otp = await open('<input autocomplete=one-time-code>');
  assert.equal(otp.doc.querySelector('article strong').textContent, 'bob');
  otp.buttons[0].click();
  await waitFor(() => otp.doc.querySelector('.done'));
  assert.deepEqual(otp.values(), ['001234']);
  assert.deepEqual(calls, ['probe', 'ping', 'list', 'login', 'list', 'otp']);
  assert.deepEqual(Object.keys(local.data), ['token']);
  assert.deepEqual(Object.keys(session.data.recent).sort(), ['id', 'origin', 'tabId', 'time']);
  login.window.close();
  otp.window.close();
});

test('the native connection can be paired before an HTTP page is rejected by the page layer', async () => {
  const { open, calls } = simulate(undefined, 'http://account.example.org/login');
  const page = await open('<input type=password>', false, true);
  assert.match(page.doc.body.textContent, /HTTPS/);
  assert.deepEqual(calls, ['probe', 'ping']);
  page.window.close();
});

test('offline and unregistered desktops prompt before showing the pairing form', async () => {
  for (const failure of ['host', 'offline']) {
    const { open, calls } = simulate(failure);
    const page = await open('<input type=password>', false, true);
    assert.match(page.doc.querySelector('[role=alert]').textContent, /请先打开 FallVault 桌面端/);
    assert.equal(page.doc.querySelector('form'), null);
    assert.deepEqual(calls, ['probe']);
    page.window.close();
  }
});

test('the popup shows the pairing ID and disconnect returns to the sidebar instructions', async () => {
  const { open, local } = simulate();
  const { doc, window } = await open('<input type=password>');
  assert.equal(doc.querySelector('[title="配对编号"]').textContent, '#0123456789AB');
  doc.querySelector('[aria-label="断开配对"]').click();
  await waitFor(() => doc.querySelector('input[aria-label="配对码"]'));
  assert.equal(local.data.token, undefined);
  assert.equal(doc.querySelector('[title="配对编号"]'), null);
  window.close();
});

test('a revoked pairing cannot reach the account list', async () => {
  const { open, calls } = simulate('unpaired');
  const page = await open('<input type=password>', false, true);
  assert.match(page.doc.querySelector('[role=alert]').textContent, /撤销/);
  assert.ok(page.doc.querySelector('form input'));
  assert.deepEqual(calls, ['probe', 'ping']);
  page.window.close();
});

test('a lock after listing clears matches and prevents filling', async () => {
  const { open } = simulate('locked');
  const page = await open('<input type=password>');
  page.buttons[1].click();
  await waitFor(() => page.doc.querySelector('[role=alert]'));
  assert.match(page.doc.body.textContent, /请先解锁/);
  assert.equal(page.doc.querySelectorAll('article').length, 0);
  assert.deepEqual(page.values(), ['']);
  page.window.close();
});

test('rule recommendation requires confirmation, cancel does nothing and successful fill associates', async () => {
  const { open, calls } = simulate(null, origin, req => {
    if (req.action === 'list') return { accounts: [{ id: 2, username: 'bob', hasPassword: true,
      candidate: { rule: '*.example.org', primary: 'https://old.example.org', approval: 'one' } }] };
    if (req.action === 'associate') {
      assert.equal(req.approval, 'association');
      return { associated: true };
    }
    assert.equal(req.approval, 'one');
    return { fields: { password: 'dummy' }, association: 'association' };
  });
  const page = await open('<input type=password>');
  const { doc } = page;
  assert.match(doc.body.textContent, /规则推荐/);
  page.buttons[0].click();
  await waitFor(() => doc.querySelector('.confirmation'));
  assert.equal(doc.querySelector('.destination').textContent, origin);
  doc.querySelector('.confirmation button:last-child').click();
  await waitFor(() => doc.querySelector('.actions button'));
  assert.deepEqual(page.values(), ['']);
  assert.deepEqual(calls, ['probe', 'ping', 'list']);
  doc.querySelector('.actions button').click();
  await waitFor(() => doc.querySelector('.confirmation'));
  doc.querySelector('.confirmation .primary').click();
  await waitFor(() => doc.querySelector('.done'));
  assert.deepEqual(page.values(), ['dummy']);
  assert.deepEqual(calls, ['probe', 'ping', 'list', 'fill', 'associate']);
  assert.equal(doc.querySelector('.candidate'), null);
  page.window.close();
});

test('related sites sort after exact sites and before rules, and associate automatically after filling', async () => {
  const { open, calls } = simulate(null, origin, req => {
    if (req.action === 'list') return { accounts: [
      { id: 3, username: 'wildcard', hasPassword: true, candidate: { rule: '*.example.org', approval: 'rule' } },
      { id: 2, username: 'sibling', hasPassword: true, candidate: { related: 'https://login.example.org', approval: 'once' } },
      { id: 1, username: 'exact', hasPassword: true },
    ] };
    assert.equal(req.id, 2);
    if (req.action === 'fill') {
      assert.equal(req.approval, 'once');
      return { fields: { password: 'dummy' }, association: 'save' };
    }
    assert.equal(req.action, 'associate');
    assert.equal(req.approval, 'save');
    assert.deepEqual(page.values(), ['dummy']);
    return { associated: true };
  });
  const page = await open('<input type=password>');
  const { doc } = page;
  assert.deepEqual([...doc.querySelectorAll('article strong')].map(el => el.textContent), ['exact', 'sibling', 'wildcard']);
  assert.match(doc.body.textContent, /同主域名/);
  page.buttons[1].click();
  await waitFor(() => doc.querySelector('.confirmation'));
  assert.match(doc.querySelector('.confirmation').textContent, /login\.example\.org/);
  assert.equal(doc.querySelector('.destination').textContent, origin);
  assert.deepEqual(calls, ['probe', 'ping', 'list']);
  doc.querySelector('.confirmation .primary').click();
  await waitFor(() => doc.querySelector('.done'));
  assert.match(doc.querySelector('.done').textContent, /已关联/);
  assert.deepEqual(calls, ['probe', 'ping', 'list', 'fill', 'associate']);
  page.window.close();
});

test('manual search only sends on submit, associates after successful injection only', async () => {
  for (const changed of [false, true]) {
    const { open, calls } = simulate(null, origin, req => {
      if (req.action === 'list') return { accounts: [] };
      if (req.action === 'search') {
        assert.equal(req.query, 'bob');
        return { accounts: [{ id: 2, username: 'bob', hasPassword: true, candidate: { approval: 'once' } }] };
      }
      if (req.action === 'fill') {
        assert.equal(req.approval, 'once');
        if (changed) page.site.document.querySelector('input').remove();
        return { fields: { password: 'dummy' }, association: 'link' };
      }
      assert.equal(req.action, 'associate');
      assert.equal(req.approval, 'link');
      assert.deepEqual(page.values(), ['dummy']);
      return { associated: true };
    });
    const page = await open('<input type=password>');
    const { doc, window } = page;
    const input = doc.querySelector('.lookup input');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'bob');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await waitFor(() => !doc.querySelector('.lookup button').disabled);
    assert.equal(calls.at(-1), 'list');
    doc.querySelector('.lookup button').click();
    await waitFor(() => doc.querySelector('.actions button'));
    doc.querySelector('.actions button').click();
    await waitFor(() => doc.querySelector('.confirmation'));
    assert.equal(calls.at(-1), 'search');
    doc.querySelector('.confirmation .primary').click();
    if (changed) {
      await waitFor(() => doc.querySelector('[role=alert]'));
      assert.equal(calls.at(-1), 'fill');
    } else {
      await waitFor(() => doc.querySelector('.done'));
      assert.match(doc.querySelector('.done').textContent, /已关联/);
      assert.equal(calls.at(-1), 'associate');
      assert.equal(doc.querySelector('.candidate'), null);
    }
    window.close();
  }
});

test('built popup aborts when active site changes while waiting for the desktop', async () => {
  const { open } = simulate();
  const page = await open('<input type=password>', true);
  page.buttons[1].click();
  await waitFor(() => page.doc.querySelector('[role=alert]'));
  assert.deepEqual(page.values(), ['']);
  page.window.close();
});
