import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, CheckCircle2, Globe2, KeyRound, Link2Off, RotateCw, Save, Search, ShieldCheck } from 'lucide-react';
import type { FillMode } from '../../shared/browser';
import type { SpaceAccount as Account, SpaceOption } from './spaces';
import { connect, probe, send } from './connection';
import { CredentialEditor, prepareDraft, type Editor } from './CredentialEditor';
import { assertCurrentPage, captureLogin, currentPage, currentTab, fill, type Page } from './vault';

const messages: Record<string, string> = {
  unsupported: '请在 HTTPS 登录页面打开插件',
  host: '请先打开 FallVault 桌面端，在左侧栏【浏览器插件】中点击“新增配对码”，然后刷新插件。',
  offline: '请先打开 FallVault 桌面端，然后刷新插件。',
  timeout: '桌面端暂未响应，请解锁后重试',
  locked: '请先解锁 FallVault',
  unpaired: '配对码无效或已撤销',
  mismatch: '账号或网站已变更，请刷新',
  missing: '账号缺少所需的登录信息',
  changed: '页面或输入框已变化，请刷新',
  large: '匹配结果过多',
  failed: '无法获取登录信息，请检查桌面端',
  incompatible: '请先更新 FallVault 桌面端，再保存账号',
  write: '无法保存，请检查桌面端后重试',
  editing: '该账号正在桌面端编辑，请关闭编辑窗口后重试',
};

function matchPriority({ candidate }: Account) {
  if (!candidate) return 0;
  if (candidate.related) return 1;
  return candidate.rule ? 2 : 3;
}

function Popup() {
  const [page, setPage] = useState<Page>();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [spaces, setSpaces] = useState<SpaceOption[]>([]);
  const [spaceId, setSpaceId] = useState<number>();
  const [recent, setRecent] = useState<number>();
  const [error, setError] = useState('');
  const [paired, setPaired] = useState(false);
  const [pairingId, setPairingId] = useState<string>();
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(true);
  const [done, setDone] = useState('');
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [more, setMore] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [confirm, setConfirm] = useState<{ account: Account; mode: FillMode }>();

  function report(e: unknown) {
    setEditor(undefined);
    const code = e instanceof Error ? e.message : '';
    if (code === 'unpaired') {
      setPaired(false);
      setPairingId(undefined);
      void chrome.storage.local.remove('token');
    }
    setAccounts([]);
    setConfirm(undefined);
    setSpaces([]);
    setSpaceId(undefined);
    setError(messages[code] || messages.failed);
  }

  async function load(code?: string, notice = '', filter?: number) {
    setEditor(undefined);
    setBusy(true);
    setError('');
    setDone(notice);
    setSpaceId(filter);
    setAccounts([]);
    setConfirm(undefined);
    setQuery('');
    setSearching(false);
    setMore(false);
    setRecent(undefined);
    setPage(undefined);
    try {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const token = code || (await chrome.storage.local.get('token')).token;
      if (!token) {
        setPaired(false);
        setPairingId(undefined);
        await probe();
        return;
      }
      if (code) {
        const connection = await connect(token);
        await chrome.storage.local.set({ token });
        setInput('');
        setPaired(true);
        setPairingId(connection.pairingId);
      }
      const active = await currentTab();
      const [target, reply] = await Promise.all([
        currentPage(active),
        send(token, { action: 'list', origin: active.origin, ...(filter && { spaceId: filter }) }),
      ]);
      setPage(target);
      if ('connected' in reply) {
        setPaired(true);
        if (reply.pairingId) setPairingId(reply.pairingId);
        if (reply.locked) throw new Error('locked');
        throw new Error('failed');
      }
      if (!('accounts' in reply)) throw new Error('failed');
      setPaired(true);
      if (reply.pairingId) setPairingId(reply.pairingId);
      setSpaces(reply.spaces ?? []);
      const { recent: last } = await chrome.storage.session.get('recent');
      if (last && target.tabId === last.tabId && target.origin === last.origin &&
          Date.now() - last.time < 180000) {
        setRecent(last.id);
        reply.accounts.sort((a, b) => Number(b.id === last.id) - Number(a.id === last.id));
      }
      setAccounts(reply.accounts.sort((a, b) => matchPriority(a) - matchPriority(b)));
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function writeFailure(error: unknown) {
    const code = error instanceof Error ? error.message : '';
    report(new Error(code === 'invalid' ? 'incompatible' : code !== 'failed' && messages[code] ? code : 'write'));
  }

  async function edit(account?: Account) {
    if (busy || !page) return;
    setBusy(true);
    setDone('');
    try {
      const destination = account?.spaceId ?? spaceId ?? (spaces.length === 1 ? spaces[0].id : undefined);
      const draft = destination || account || !spaces.length
        ? await prepareDraft(page, destination, account) : undefined;
      if (!draft) await assertCurrentPage(page);
      const captured = account ? undefined : await captureLogin(page);
      setEditor({ draft, spaces: draft?.spaces ?? spaces, targetId: account?.id, captured });
    } catch (error) {
      writeFailure(error);
    } finally {
      setBusy(false);
    }
  }

  async function searchAccounts(filter?: number) {
    if (!page || busy || !query.trim()) return;
    setBusy(true);
    setDone('');
    setAccounts([]);
    setMore(false);
    setSpaceId(filter);
    try {
      await assertCurrentPage(page);
      const { token } = await chrome.storage.local.get('token');
      const reply = await send(token, { action: 'search', origin: page.origin, query: query.trim(),
        ...(filter && { spaceId: filter }) });
      if (!('accounts' in reply)) throw new Error('failed');
      setAccounts(reply.accounts.sort((a, b) => matchPriority(a) - matchPriority(b)));
      setSpaces(reply.spaces ?? []);
      setSearching(true);
      setMore(!!reply.more);
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }

  async function choose(account: Account, mode: FillMode, confirmed = false) {
    if (busy || !page) return;
    const candidate = account.candidate;
    if (candidate && !confirmed) {
      setConfirm({ account, mode });
      setDone('');
      return;
    }
    setBusy(true);
    setDone('');
    try {
      const { token } = await chrome.storage.local.get('token');
      const saved = await fill(page, token, account.id, mode, candidate?.approval, account.spaceId);
      const message = mode === 'otp' ? '已填写动态验证码' : '已填写登录信息';
      setDone(candidate ? (saved ? message + '，已关联当前网站' : message + '，关联未保存') : message);
      setRecent(account.id);
      if (candidate) {
        setConfirm(undefined);
        setAccounts(rows => saved
          ? rows.map(row => row.id === account.id ? { ...row, candidate: undefined } : row)
          : rows.filter(row => row.id !== account.id));
      }
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }

  // Identical cards in the same space need the same record number as the editor.
  const identity = (a: Account) => JSON.stringify([a.spaceId, a.title, a.username]);
  const identities = new Map<string, number>();
  for (const account of accounts) {
    const key = identity(account);
    identities.set(key, (identities.get(key) ?? 0) + 1);
  }
  const login = page?.form.login;
  const otp = page?.form.otp;
  return <main>
    <header>
      <img src="./32x32.png" width="26" height="26" alt="" />
      <strong>FallVault</strong>
      {paired && pairingId && <small title="配对编号">#{pairingId}</small>}
      <div className="tools">
        {paired && <button aria-label="断开配对" title="断开配对" disabled={busy} onClick={async () => {
          await chrome.storage.local.remove('token');
          await chrome.storage.session.remove('recent');
          void load();
        }}><Link2Off size={16} /></button>}
        <button title="刷新" aria-label="刷新" disabled={busy} onClick={() => void load()}><RotateCw size={16} /></button>
      </div>
    </header>
    {page && <div className="site"><Globe2 size={15} /><bdi>{page.origin.slice(8)}</bdi>
      {paired && !error && !confirm && !editor && <button className="save-account" disabled={busy} onClick={() => void edit()}>
        <Save size={14} />保存账号
      </button>}
    </div>}
    {error && <p role="alert">{error}</p>}
    {busy && !editor && !accounts.length && <p role="status">正在连接…</p>}
    {!busy && !paired && (!error || error === messages.unpaired) && <form onSubmit={e => { e.preventDefault(); void load(input.trim()); }}>
      <h1>连接桌面端</h1>
      <p>在 FallVault 桌面端的左侧栏打开【浏览器插件】，点击“新增配对码”，再将配对码粘贴到下方。</p>
      <input type="password" autoComplete="off" aria-label="配对码" placeholder="配对码"
        value={input} onChange={e => setInput(e.target.value)} />
      <button className="primary" disabled={!/^[0-9a-f]{32}$/.test(input.trim())}>配对 <ArrowRight size={15} /></button>
    </form>}
    {editor && page && <CredentialEditor page={page} editor={editor} busy={busy} setBusy={setBusy}
      cancel={() => setEditor(undefined)} fail={writeFailure} finish={(message, destination) => load(undefined, message, spaceId ? destination : undefined)} />}
    {!editor && <>
    {paired && page && !error && !confirm && spaces.length > 1 &&
      <select className="space-filter" aria-label="筛选空间" value={spaceId ?? ''} disabled={busy}
        onChange={event => {
          const next = Number(event.target.value) || undefined;
          if (searching && query.trim()) void searchAccounts(next);
          else void load(undefined, '', next);
        }}>
        <option value="">全部空间</option>
        {spaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select>}
    {paired && page && !error && !confirm && <form className="lookup" onSubmit={e => { e.preventDefault(); void searchAccounts(spaceId); }}>
      <input type="search" placeholder="搜索标题、用户名或网址" aria-label="搜索账号" autoComplete="off"
        maxLength={128} value={query} disabled={busy} onChange={e => setQuery(e.target.value)} />
      <button disabled={busy || !query.trim()} aria-label="搜索" title="搜索"><Search size={16} /></button>
      {searching && <button type="button" disabled={busy} onClick={() => void load(undefined, '', spaceId)}>返回</button>}
    </form>}
    {paired && page && !error && !busy && !accounts.length && !done && <p>{searching ? '未搜到账号' : '此网站没有匹配的账号'}</p>}
    {more && !confirm && <p>仅显示前 30 条，请缩小搜索范围。</p>}
    {confirm && page && <article className="confirmation" aria-label="确认填写">
      <strong>{confirm.mode === 'otp' ? '确认填写动态验证码？' : '确认填写登录信息？'}</strong>
      {confirm.account.spaceName && <div className="space-label"><bdi>{confirm.account.spaceName}</bdi></div>}
      <p><bdi>{confirm.account.title}</bdi> · <bdi>{confirm.account.username}</bdi></p>
      {confirm.account.candidate?.related
        ? <p>已保存网站 <bdi>{confirm.account.candidate.related}</bdi></p>
        : confirm.account.candidate?.primary && <p>原网站 <bdi>{confirm.account.candidate.primary}</bdi></p>}
      <p>请确认你信任当前网站<br /><bdi className="destination">{page.origin}</bdi></p>
      <button className="primary" disabled={busy} onClick={() => void choose(confirm.account, confirm.mode, true)}>确认填写并关联</button>
      <button disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
    </article>}
    {!!accounts.length && !login && !otp && !done && <p>没有找到可填写的登录框或验证码框</p>}
    {done && <div className="done" role="status"><CheckCircle2 size={16} />{done}</div>}
    {!confirm && <section>
      {accounts.map(a => <article key={a.id}>
        {a.spaceName && <div className="space-label"><bdi>{a.spaceName}</bdi></div>}
        <div className="identity">
          <strong><bdi>{a.title || a.username || '未命名账号'}</bdi></strong>
          {(identities.get(identity(a)) ?? 0) > 1 && <small>#{a.id}</small>}
          {a.id === recent && <small>刚刚使用</small>}
          <button className="edit-password" disabled={busy} onClick={() => void edit(a)}>更新密码</button>
        </div>
        {a.title && a.username && <bdi className="username">{a.username}</bdi>}
        {a.candidate && <div className="candidate">
          {a.candidate.related ? <>同主域名 · <bdi>{a.candidate.related.slice(8)}</bdi></>
            : a.candidate.rule ? <>规则推荐 · <bdi>{a.candidate.rule}</bdi></> : <>未关联 · <bdi>{a.candidate.primary || '无主网址'}</bdi></>}
        </div>}
        <div className="actions">
          {login && (login === 'username' ? a.username : a.hasPassword) &&
            <button className="primary" disabled={busy} onClick={() => void choose(a, login)}>
              <KeyRound size={15} />{login === 'username' ? '填写账号' : login === 'password' ? '填写密码' : '填写账号密码'}
            </button>}
          {otp && a.hasOtp && <button className={login ? 'secondary' : 'primary'} disabled={busy}
            onClick={() => void choose(a, 'otp')}><ShieldCheck size={15} />填写验证码</button>}
          {otp && !login && !a.hasOtp && <small>未配置验证器</small>}
        </div>
      </article>)}
    </section>}
    </>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Popup />);
