import { useEffect, useRef, useState } from 'react';
import { Activity, CheckCircle2, Copy, Globe2, Monitor, Plus, RefreshCw, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import { startWindowDragFromBackdrop } from '@/lib/windowDrag';

interface PairingRecord {
  id: string;
  browser?: string;
  createdAt?: number;
  lastSeenAt?: number;
  status?: string;
}

interface PairingStatus {
  ids: string[];
  records: PairingRecord[];
  pending: boolean;
}

interface BrowserDiagnostics {
  hostRegistered: boolean;
  pairingCount: number;
  activeRequests: number;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  lastRequestAt?: number;
  lastError?: string;
}

function formatTime(seconds: number | undefined, isEn: boolean) {
  if (!seconds) return isEn ? 'Never connected' : '尚未连接';
  return new Date(seconds * 1000).toLocaleString(isEn ? 'en-US' : 'zh-CN', { hour12: false });
}

function Diagnostics({ isEn, onClose }: { isEn: boolean; onClose: () => void }) {
  const [data, setData] = useState<BrowserDiagnostics>();
  const [busy, setBusy] = useState(true);

  const refresh = async () => {
    setBusy(true);
    try {
      setData(await invoke<BrowserDiagnostics>('browser_diagnostics'));
    } catch {
      setData(undefined);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  return <div className="mt-4 rounded-xl border border-[var(--glass-border)] bg-black/10 p-4">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-2 text-sm font-semibold text-[var(--moon)]"><Activity size={16} style={{ color: 'var(--mint)' }} />{isEn ? 'Connection diagnostics' : '连接诊断'}</div>
      <div className="flex items-center gap-2">
        <button className="text-[var(--moon)] opacity-75 hover:opacity-100 hover:text-[var(--mint)]" disabled={busy} aria-label={isEn ? 'Refresh diagnostics' : '刷新诊断'} onClick={() => void refresh()}><RefreshCw size={15} className={busy ? 'animate-spin' : ''} /></button>
        <button className="text-xs text-[var(--moon)] opacity-75 hover:opacity-100 hover:text-[var(--mint)]" onClick={onClose}>{isEn ? 'Close' : '收起'}</button>
      </div>
    </div>
    {!data ? <p role="alert" className="mt-3 text-xs text-red-300">{isEn ? 'Unable to read connection status.' : '无法读取连接状态。'}</p> : <>
      <div className="mt-3 flex items-center gap-2 text-xs">
        {data.hostRegistered ? <CheckCircle2 size={14} className="text-[var(--mint)]" /> : <Monitor size={14} className="text-red-300" />}
        <span className="text-[var(--moon)] opacity-90">{data.hostRegistered ? (isEn ? 'Desktop connection is ready' : '桌面端连接已就绪') : (isEn ? 'Desktop connection is unavailable' : '桌面端连接不可用')}</span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-[color:color-mix(in_srgb,var(--moon)_76%,transparent)]">
        <span>{isEn ? 'Paired browsers' : '已配对浏览器'} <b className="text-[var(--moon)]">{data.pairingCount}</b></span>
        <span>{isEn ? 'Active requests' : '处理中请求'} <b className="text-[var(--moon)]">{data.activeRequests}</b></span>
        <span>{isEn ? 'Successful requests' : '成功请求'} <b className="text-[var(--mint)]">{data.successfulRequests}</b></span>
        <span>{isEn ? 'Failed requests' : '失败请求'} <b className={data.failedRequests ? 'text-red-300' : 'text-[var(--moon)]'}>{data.failedRequests}</b></span>
      </div>
      <p className="mt-3 text-xs text-[color:color-mix(in_srgb,var(--moon)_66%,transparent)]">{isEn ? 'Last request: ' : '最近请求：'}{formatTime(data.lastRequestAt, isEn)}{data.lastError && <span className="ml-2 text-red-300">{isEn ? `Last error: ${data.lastError}` : `最近错误：${data.lastError}`}</span>}</p>
    </>}
  </div>;
}

export function BrowserPairing() {
  const { settings, setIsBrowserPairingOpen } = useAppStore();
  const isEn = settings.language === 'en';
  const { addToast } = useToastStore();
  const [{ ids, records }, setStatus] = useState<PairingStatus>({ ids: [], records: [], pending: false });
  const pendingCode = useRef<string>();
  const request = useRef(0);
  const [code, setCode] = useState<string>();
  const [revoking, setRevoking] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  useEffect(() => {
    let active = true;
    const stop = listen('fallvault:pairings-changed', () => { if (active) void configure('status'); });
    void stop.then(() => { if (active) void configure('status'); }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      request.current++;
      void stop.then(unlisten => unlisten()).catch(() => {});
      const token = pendingCode.current;
      if (token) void invoke('browser_pairing', { action: 'cancel', token }).catch(() => {});
    };
  }, []);

  async function configure(action: 'status' | 'add' | 'disable' | 'revoke', id?: string) {
    const current = ++request.current;
    setBusy(true);
    setFailed(false);
    setRevoking(undefined);
    try {
      const token = action === 'add' ? crypto.randomUUID().replace(/-/g, '') : null;
      if (token) pendingCode.current = token;
      const next = await invoke<PairingStatus>('browser_pairing', { action, token, id });
      if (current !== request.current) return;
      if (!next.pending) pendingCode.current = undefined;
      setStatus({ ...next, records: next.records || [] });
      setCode(pendingCode.current);
    } catch {
      if (current !== request.current) return;
      setFailed(true);
      setCode(undefined);
    } finally {
      if (current === request.current) setBusy(false);
    }
  }

  async function copyCode(token: string) {
    try {
      await writeText(token);
      addToast(isEn ? 'Pairing code copied' : '配对码已复制', 'success');
    } catch {
      addToast(isEn ? 'Select the code and copy it manually.' : '请选中配对码手动复制。', 'error');
    }
  }

  return <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onMouseDown={startWindowDragFromBackdrop} />
    <div role="dialog" aria-modal="true" aria-labelledby="browser-title" className="relative z-10 w-full max-w-lg max-h-[88vh] overflow-y-auto p-6" style={{ background: 'linear-gradient(#00000073, #00000073), var(--glass-bg)', border: '1px solid var(--glass-border)', borderRadius: '18px', backdropFilter: 'blur(var(--glass-blur)) saturate(var(--glass-saturate))', boxShadow: '0 0 60px rgba(0,0,0,0.4), 0 0 0 1px rgba(210,210,220,0.05)' }}>
      <div className="flex items-center justify-between mb-5">
        <div className="flex items-center gap-3"><Globe2 size={20} style={{ color: 'var(--mint)' }} /><div><h2 id="browser-title" className="text-lg font-bold text-[var(--moon)]">{isEn ? 'Browser extension' : '浏览器插件'}</h2>{!failed && <p className="text-xs text-[var(--moon)] opacity-[0.66] mt-0.5" role="status">{busy ? (isEn ? 'Loading…' : '加载中…') : (isEn ? 'Paired · ' : '已配对 · ') + ids.length}</p>}</div></div>
        <button onClick={() => setIsBrowserPairingOpen(false)} aria-label={isEn ? 'Close' : '关闭'} className="text-[var(--moon)] opacity-70 hover:opacity-100 hover:text-[var(--mint)] transition p-1 rounded-lg hover:bg-[rgba(192,200,216,0.08)]"><X size={22} /></button>
      </div>
      {failed ? <div role="alert" className="flex items-center justify-between text-sm text-red-300">{isEn ? 'Could not load pairing codes.' : '无法更新配对码。'}<button className="rune-btn px-3 py-2" onClick={() => configure('status')}>{isEn ? 'Retry' : '重试'}</button></div> : <>
        <div className="flex items-center justify-between gap-3"><button disabled={busy} onClick={() => configure('add')} className="rune-btn rune-btn-primary flex items-center gap-2 text-sm px-4 py-2 disabled:opacity-50"><Plus size={16} />{code ? (isEn ? 'Replace code' : '重新生成') : (isEn ? 'New pairing code' : '新增配对码')}</button><div className="flex items-center gap-3"><button onClick={() => setShowDiagnostics(value => !value)} className="text-sm text-[var(--moon)] opacity-80 hover:opacity-100 hover:text-[var(--mint)]">{isEn ? 'Connection diagnostics' : '连接诊断'}</button>{ids.length > 0 && <button disabled={busy} onClick={() => setRevoking('all')} className="text-sm text-[var(--moon)] opacity-75 hover:opacity-100 hover:text-red-300">{isEn ? 'Revoke all' : '撤销全部配对'}</button>}</div></div>
        {showDiagnostics && <Diagnostics isEn={isEn} onClose={() => setShowDiagnostics(false)} />}
        {revoking ? <div className="mt-4 rounded-xl bg-red-400/10 p-3 text-sm text-[var(--moon)]"><p>{revoking === 'all' ? (isEn ? 'Revoke all codes? All browsers will need to pair again.' : '撤销全部配对后，所有浏览器都需要重新配对。') : (isEn ? 'This browser will need to pair again. ' : '此浏览器需要重新配对。') + '#' + revoking}</p><div className="mt-3 flex justify-end gap-3"><button onClick={() => setRevoking(undefined)}>{isEn ? 'Cancel' : '取消'}</button><button className="rune-btn px-3 py-2 text-red-300" onClick={() => revoking === 'all' ? configure('disable') : configure('revoke', revoking)}>{isEn ? 'Confirm revocation' : '确认撤销'}</button></div></div> : code && <div className="mt-4"><div className="flex items-center gap-2"><input readOnly value={code} onFocus={e => e.target.select()} aria-label={isEn ? 'Pairing code' : '配对码'} className="rune-input flex-1 min-w-0 px-3 py-3 font-mono text-sm !bg-none !bg-black/25 text-[var(--moon)]" /><button className="rune-btn p-3" aria-label={isEn ? 'Copy code' : '复制配对码'} onClick={() => copyCode(code)}><Copy size={16} /></button></div><p className="mt-2 text-xs text-[var(--moon)] opacity-75">{isEn ? 'Enter this code in the extension. Closing this window or generating another code cancels this one.' : '请在浏览器插件中输入此码。关闭窗口或重新生成后，未使用的配对码将失效。'}</p></div>}
        {records.length > 0 && <ul className="mt-4 max-h-72 overflow-y-auto divide-y divide-[var(--glass-border)]">{records.slice().reverse().map(record => <li key={record.id} className="py-3 text-sm"><div className="flex items-center gap-2"><Monitor size={15} className="text-[var(--mint)]" /><code className="text-[var(--moon)] opacity-95">#{record.id}</code><span className="text-[var(--moon)] opacity-80">{record.browser || (isEn ? 'Browser' : '浏览器')}</span><button className="ml-auto text-[var(--moon)] opacity-75 hover:opacity-100 hover:text-red-300" disabled={busy || !!revoking} aria-label={(isEn ? 'Revoke ' : '撤销 ') + record.id} onClick={() => setRevoking(record.id)}>{isEn ? 'Revoke' : '撤销'}</button></div><div className="ml-6 mt-1 text-xs text-[var(--moon)] opacity-[0.66]">{isEn ? 'Last connected: ' : '最近连接：'}{formatTime(record.lastSeenAt, isEn)}</div></li>)}</ul>}
      </>}
    </div>
  </div>;
}
