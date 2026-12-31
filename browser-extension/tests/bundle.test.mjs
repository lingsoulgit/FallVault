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
      doc.querySelectorAll('.actions button').length === 2 || doc.querySelector('[role=alert]'));
    if (!allowError) assert.equal(doc.querySelector('[role=alert]')?.textContent, undefined);
    return {
      doc, site, window,
      values: () => Array.from(site.document.querySelectorAll('input'), input => input.value),
      buttons: doc.querySelectorAll('.actions button'),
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

function inputValue(page, input, text) {
  Object.getOwnPropertyDescriptor(page.window.HTMLInputElement.prototype, 'value').set.call(input, text);
  input.dispatchEvent(new page.window.Event('input', { bubbles: true }));
}

test('built popup reads a login on demand, allows editing and sends nothing sensitive on cancel', async () => {
  const writes = [];
  const { open, local, session, calls } = simulate(null, origin, msg => {
    if (msg.action === 'list') return { accounts: [] };
    if (msg.action === 'prepareSave') {
      assert.equal(msg.password, undefined);
      return { draft: { choices: [], approval: 'new' } };
    }
    writes.push(msg);
    return { saved: 'created', id: 8 };
  });
  const page = await open('<input autocomplete=username value=bob><input type=password value=sample>');
  const { doc, window } = page;
  assert.deepEqual(calls, ['probe', 'ping', 'list']);
  const edit = async () => {
    doc.querySelector('.save-account').click();
    await waitFor(() => doc.querySelector('.editor'));
  };
  await edit();
  assert.deepEqual([...doc.querySelectorAll('.editor label')].map(el => el.textContent.trim()), ['标题', '账号', '密码']);
  assert.equal(doc.querySelector('[aria-label="标题"]').value, 'account.example.org');
  assert.equal(doc.querySelector('[aria-label="账号"]').value, 'bob');
  assert.equal(doc.querySelector('#credential').type, 'password');
  assert.equal(doc.querySelector('#credential').value, 'sample');
  doc.querySelector('.editor .actions button').click();
  await waitFor(() => doc.querySelector('.save-account'));
  assert.equal(writes.length, 0);
  page.site.document.title = '  登录 | Example  ';
  await edit();
  const title = doc.querySelector('[aria-label="标题"]');
  assert.equal(title.value, '登录 | Example');
  inputValue(page, title, '我的工作账号');
  inputValue(page, doc.querySelector('#credential'), 'changed');
  await waitFor(() => doc.querySelector('#credential').value === 'changed');
  doc.querySelector('.editor .primary').click();
  await waitFor(() => doc.querySelector('.done') && calls.at(-1) === 'list');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].action, 'save');
  assert.equal(writes[0].password, 'changed');
  assert.equal(writes[0].id, undefined);
  assert.equal(writes[0].title, '我的工作账号');
  assert.deepEqual(Object.keys(local.data), ['token']);
  assert.deepEqual(Object.keys(session.data), []);
  assert.deepEqual(page.values(), ['bob', 'sample']);
  window.close();
});

test('password update on an account card accepts typed input without a web form', async () => {
  const account = { id: 2, username: 'bob', title: 'Work', website: origin };
  const writes = [];
  const { open } = simulate(null, origin, msg => {
    if (msg.action === 'list') return { accounts: [account] };
    if (msg.action === 'prepareSave') {
      assert.equal(msg.targetId, 2);
      return { draft: { choices: [account], approval: 'edit' } };
    }
    writes.push(msg);
    return { saved: 'updated', id: 2 };
  });
  const page = await open('<p>Welcome</p>');
  const { doc, window } = page;
  doc.querySelector('.edit-password').click();
  await waitFor(() => doc.querySelector('#credential'));
  assert.equal(doc.querySelector('[aria-label="标题"]'), null);
  assert.equal(doc.querySelector('.editor .target strong').textContent, 'Work');
  assert.equal(doc.querySelector('#credential').value, '');
  assert.equal(doc.querySelector('.editor .primary').disabled, true);
  inputValue(page, doc.querySelector('#credential'), 'replacement');
  await waitFor(() => !doc.querySelector('.editor .primary').disabled);
  doc.querySelector('.editor .primary').click();
  await waitFor(() => doc.querySelector('.done'));
  assert.equal(writes[0].id, 2);
  assert.equal(writes[0].targetId, 2);
  assert.equal(writes[0].password, 'replacement');
  assert.match(doc.querySelector('.done').textContent, /已更新密码/);
  window.close();
});

test('duplicate logins require selecting a record and a page change cancels the write', async () => {
  const choices = [1, 2].map(id => ({ id, username: 'bob', title: 'Work', website: origin }));
  const { open, calls } = simulate(null, origin, msg => {
    if (msg.action === 'list') return { accounts: choices };
    return { draft: { choices, approval: 'update' } };
  });
  const page = await open('<input name=username value=bob><input type=password autocomplete=new-password value=after>');
  const { doc, window } = page;
  doc.querySelector('.save-account').click();
  await waitFor(() => doc.querySelector('.editor select'));
  assert.equal(doc.querySelector('.editor .primary').disabled, true);
  const select = doc.querySelector('.editor select');
  select.value = '2';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => !doc.querySelector('.editor .primary').disabled);
  window.chrome.tabs.query = async () => [{ id: 11, url: 'https://other.example.org/' }];
  doc.querySelector('.editor .primary').click();
  await waitFor(() => doc.querySelector('[role=alert]'));
  assert.equal(doc.querySelector('#credential'), null);
  assert.equal(calls.at(-1), 'prepareSave');
  window.close();
});

test('space filter and editor keep duplicate accounts distinct when changing destination', async () => {
  const spaces = [{ id: 1, name: '默认空间' }, { id: 2, name: 'Work' }, { id: 3, name: 'Empty' }];
  const accounts = [1, 2, 2].map((spaceId, index) => ({
    id: index + 1, title: 'Login', username: 'bob', website: origin, hasPassword: true,
    spaceId, spaceName: spaces[spaceId - 1].name,
  }));
  const writes = [];
  const { open } = simulate(null, origin, msg => {
    const matches = accounts.filter(a => !msg.spaceId || a.spaceId === msg.spaceId);
    if (msg.action === 'list' || msg.action === 'search') return { spaces, accounts: matches };
    if (msg.action === 'prepareSave') {
      assert.ok(msg.spaceId);
      return { draft: { choices: matches, spaces, spaceId: msg.spaceId, approval: 'space-' + msg.spaceId } };
    }
    writes.push(msg);
    return { saved: 'created', id: 4 };
  });
  const page = await open('<input name=username value=bob><input type=password value=sample>');
  const { doc, window } = page;
  const choose = (label, value) => {
    const select = doc.querySelector(`[aria-label="${label}"]`);
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  try {
    assert.deepEqual([...doc.querySelectorAll('.space-label')].map(el => el.textContent), ['默认空间', 'Work', 'Work']);
    choose('筛选空间', '2');
    await waitFor(() => doc.querySelectorAll('article').length === 2);
    assert.deepEqual([...doc.querySelectorAll('.identity small')].map(el => el.textContent), ['#2', '#3']);
    choose('筛选空间', '');
    await waitFor(() => doc.querySelectorAll('article').length === 3);
    doc.querySelector('.save-account').click();
    await waitFor(() => doc.querySelector('.editor'));
    assert.equal(doc.querySelector('.editor .primary').disabled, true);
    choose('保存到', '2');
    await waitFor(() => doc.querySelector('[aria-label="要更新的账号"]'));
    assert.equal(doc.querySelector('.editor .primary').disabled, true);
    choose('要更新的账号', '3');
    await waitFor(() => !doc.querySelector('.editor .primary').disabled);
    choose('保存到', '3');
    await waitFor(() => doc.querySelector('[aria-label="标题"]'));
    assert.equal(doc.querySelector('[aria-label="要更新的账号"]'), null);
    doc.querySelector('.editor .primary').click();
    await waitFor(() => doc.querySelector('.done'));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].spaceId, 3);
    assert.equal(writes[0].approval, 'space-3');
    assert.equal(writes[0].id, undefined);
    assert.equal(writes[0].username, 'bob');
  } finally {
    window.close();
  }
});

test('built popup and desktop agree on exact aliases, reselecting duplicates and unchanged passwords', async () => {
  const { browserRequest, BrowserApprovals } = await import('../../src/lib/browserVault.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE entries(id INTEGER PRIMARY KEY, title TEXT, website TEXT, browser_sites TEXT, username TEXT,
          password TEXT, totp_secret TEXT, deleted_at TEXT, is_favorite INTEGER, sort_order INTEGER);
          INSERT INTO entries VALUES(1,'Work','https://other.example.org','["${origin}"]','bob','initial','',NULL,0,0);
          INSERT INTO entries VALUES(2,'Test','${origin}','[]','bob','current','',NULL,0,0)`);
  const vault = {
    approvals: new BrowserApprovals(), pairing: 'test', unlocked: () => true, salt: async () => 'salt',
    decrypt: async value => value, encrypt: async value => value,
    select: async (sql, args) => db.prepare(sql).all(...args),
    commit: async () => assert.fail('unchanged password should skip writing'),
  };
  const { open, calls } = simulate(null, origin, msg => browserRequest(JSON.parse(JSON.stringify(msg)), vault));
  const page = await open('<input name=username value=bob><input type=password autocomplete=new-password value=current>');
  const { doc, window } = page;
  try {
    doc.querySelector('.save-account').click();
    await waitFor(() => doc.querySelector('.editor select'));
    const select = doc.querySelector('.editor select');
    assert.equal(select.options.length, 3);
    select.value = '2';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => !doc.querySelector('.editor .primary').disabled);
    doc.querySelector('.editor .primary').click();
    await waitFor(() => doc.querySelector('.done') && calls.at(-1) === 'list');
    assert.match(doc.querySelector('.done').textContent, /无需更新/);
    assert.deepEqual(calls.slice(-3), ['prepareSave', 'save', 'list']);
  } finally {
    window.close();
    db.close();
  }
});
