import { useState } from 'react';
import { Eye, EyeOff, Save } from 'lucide-react';
import type { SpaceAccount, SpaceDraft, SpaceOption } from './spaces';
import type { Captured } from './content/form';
import { assertCurrentPage, type Page } from './vault';
import { send } from './connection';

export type Editor = { spaces: SpaceOption[]; draft?: SpaceDraft; targetId?: number; captured?: Captured };

export async function prepareDraft(page: Page, spaceId?: number, account?: SpaceAccount) {
  const { token } = await chrome.storage.local.get('token');
  await assertCurrentPage(page);
  const reply = await send(token, { action: 'prepareSave', origin: page.origin,
    ...(spaceId && { spaceId }), targetId: account?.id, candidate: account?.candidate?.approval });
  if (!('draft' in reply)) throw new Error('incompatible');
  const target = reply.draft.choices[0];
  if ((spaceId && reply.draft.spaceId !== spaceId) ||
      (account && (target?.id !== account.id || target.username !== account.username ||
        target.title !== account.title || target.spaceId !== account.spaceId))) throw new Error('mismatch');
  await assertCurrentPage(page);
  return reply.draft;
}

export function CredentialEditor({ editor, page, busy, setBusy, cancel, finish, fail }: {
  editor: Editor; page: Page; busy: boolean; setBusy: (busy: boolean) => void;
  cancel: () => void; finish: (message: string, destination?: number) => Promise<void>; fail: (error: unknown) => void;
}) {
  const { captured, targetId, spaces } = editor;
  const [draft, setDraft] = useState(editor.draft);
  const choices = draft?.choices ?? [];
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
  const ready = !!draft && !busy && !!password && !tooLong && (update ? !!selected : !!name && !!title.trim());

  async function changeSpace(spaceId: number) {
    setBusy(true);
    setSelection('');
    try {
      setDraft(await prepareDraft(page, spaceId));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!ready || !draft) return;
    setBusy(true);
    try {
      const { token } = await chrome.storage.local.get('token');
      await assertCurrentPage(page);
      const reply = await send(token, {
        action: 'save', origin: page.origin, approval: draft.approval, targetId, id: selected?.id,
        ...(draft.spaceId && { spaceId: draft.spaceId }),
        username: selected?.username ?? name, title: selected ? '' : title.trim(), password,
      });
      if (!('saved' in reply)) throw new Error('failed');
      await finish({ created: '已保存账号', updated: '已更新密码', unchanged: '账号和密码已保存，无需更新' }[reply.saved], draft.spaceId);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }

  const heading = !draft ? '保存账号' : update ? '更新密码' : '新增账号';
  return <article className="editor" aria-label={heading}>
    <h1>{heading}</h1>
    {!targetId && spaces.length > 1 && <label>保存到
      <select aria-label="保存到" value={draft?.spaceId ?? ''} disabled={busy}
        onChange={event => void changeSpace(Number(event.target.value))}>
        <option disabled value="">请选择空间</option>
        {spaces.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
      </select>
    </label>}
    {draft && <>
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
      {targetId && selected.spaceName && <div className="space-label"><bdi>{selected.spaceName}</bdi></div>}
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
    </>}
    <div className="actions">
      <button disabled={busy} onClick={cancel}>取消</button>
      <button className="primary" disabled={!ready} onClick={() => void commit()}>
        <Save size={15} />{update ? '更新密码' : '保存账号'}
      </button>
    </div>
  </article>;
}
