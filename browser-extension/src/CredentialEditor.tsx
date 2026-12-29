import { useState } from 'react';
import { Eye, EyeOff, Save } from 'lucide-react';
import type { SaveDraft } from '../../shared/browser';
import type { Captured } from './content/form';
import { assertCurrentPage, type Page } from './vault';
import { send } from './connection';

export type Editor = { draft: SaveDraft; targetId?: number; captured?: Captured };

export function CredentialEditor({ editor, page, busy, setBusy, cancel, finish, fail }: {
  editor: Editor; page: Page; busy: boolean; setBusy: (busy: boolean) => void;
  cancel: () => void; finish: (message: string) => Promise<void>; fail: (error: unknown) => void;
}) {
  const { draft: { choices, approval }, captured, targetId } = editor;
  const [username, setUsername] = useState(captured?.username ?? '');
  const [password, setPassword] = useState(captured?.password ?? '');
  const [title, setTitle] = useState(() => captured?.title || new URL(page.origin).hostname);
  const [visible, setVisible] = useState(false);
  const [selection, setSelection] = useState('');
  const name = username.trim();
  const matches = name ? choices.filter(c => c.username.trim() === name) : choices;
  const choose = !targetId && (matches.length > 1 || (!name && matches.length > 0));
  const selected = targetId ? choices[0] : choose ? matches.find(c => String(c.id) === selection) : matches[0];
  const update = !!selected || choose;
  const tooLong = password.length > 1024 || (!update && (name.length > 256 || title.trim().length > 256));
  const ready = !busy && !!password && !tooLong && (update ? !!selected : !!name && !!title.trim());

  async function commit() {
    if (!ready) return;
    setBusy(true);
    try {
      const { token } = await chrome.storage.local.get('token');
      await assertCurrentPage(page);
      const reply = await send(token, {
        action: 'save', origin: page.origin, approval, targetId, id: selected?.id,
        username: selected?.username ?? name, title: selected ? '' : title.trim(), password,
      });
      if (!('saved' in reply)) throw new Error('failed');
      await finish({ created: '已保存账号', updated: '已更新密码', unchanged: '账号和密码已保存，无需更新' }[reply.saved]);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  return <article className="editor" aria-label={update ? '更新密码' : '新增账号'}>
    <h1>{update ? '更新密码' : '新增账号'}</h1>
    {captured?.changing && !captured.password && <p>请核对并手动输入新密码。</p>}
    {!update && <label>标题
      <input aria-label="标题" autoComplete="off" disabled={busy} value={title} onChange={e => setTitle(e.target.value)} />
    </label>}
    {!targetId && <label>账号
      <input aria-label="账号" autoComplete="off" placeholder="输入用户名或邮箱" disabled={busy}
        value={username} onChange={e => { setUsername(e.target.value); setSelection(''); }} />
    </label>}
    {choose && <label>要更新的账号
      <select aria-label="要更新的账号" disabled={busy} value={selection} onChange={e => setSelection(e.target.value)}>
        <option value="">请选择账号</option>
        {matches.map(c => <option key={c.id} value={c.id}>{c.title} · {c.username} · #{c.id}</option>)}
      </select>
    </label>}
    {selected && <div className="target">
      <strong><bdi>{selected.title}</bdi></strong> · <bdi>{selected.username || '无用户名'}</bdi>
      {selected.website !== page.origin && <div className="candidate">原网站 <bdi>{selected.website || '无主网址'}</bdi></div>}
    </div>}
    <label htmlFor="credential">{update || captured?.changing ? '新密码' : '密码'}</label>
    <div className="secret">
      <input id="credential" type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false}
        disabled={busy} placeholder={update ? '请输入新密码' : '请输入密码'} value={password}
        onChange={e => setPassword(e.target.value)} />
      <button aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(v => !v)}>
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
    {tooLong && <p role="alert">账号和标题最多 256 个字符，密码最多 1024 个字符。</p>}
    <div className="actions">
      <button disabled={busy} onClick={cancel}>取消</button>
      <button className="primary" disabled={!ready} onClick={() => void commit()}>
        <Save size={15} />{update ? '更新密码' : '保存账号'}
      </button>
    </div>
  </article>;
}
