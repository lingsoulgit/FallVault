import { useEffect } from 'react';
import { Download, FolderOpen, Monitor, Puzzle, RefreshCw } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { components, isUpgrade, useUpdates } from '@/stores/updateStore';

const messages: Record<string, [string, string]> = {
  browser_recovery: ['插件恢复未完成，请关闭使用插件的浏览器后重启 FallVault', 'Close browsers using the extension and restart FallVault to retry recovery.'],
  release_mismatch: ['发布信息与安装包不一致，已停止更新', 'Release information does not match. Update stopped.'],
  incompatible: ['版本不兼容，请先检查另一组件的更新', 'Incompatible version. Check the other component first.'],
  update_busy: ['正在处理其他更新，请稍后重试', 'Another update is running. Try again later.'],
  network: ['无法连接 GitHub，请稍后重试', 'Cannot reach GitHub. Try again later.'],
  rate_limit: ['GitHub 请求次数已达上限，请稍后重试', 'GitHub rate limit reached. Try again later.'],
  unavailable: ['未找到更新包，请重新检查', 'Release unavailable. Check again.'],
  signature: ['更新签名验证失败，已停止安装', 'Signature verification failed. Installation stopped.'],
  invalid_package: ['更新包不完整或版本不符', 'Invalid or mismatched package.'],
  invalid_browser: ['插件目录中的文件与 FallVault 不符', 'Unexpected extension in the installation folder.'],
  foreign_files: ['插件目录含其他文件，请先移出后重试', 'Move unrelated files out of the extension folder first.'],
  not_newer: ['版本已变化，请重新检查', 'Installed version changed. Check again.'],
  build_directory: ['请在已安装的 FallVault 中更新', 'Use an installed copy of FallVault to update.'],
  write_failed: ['无法替换文件，请检查目录权限和文件占用', 'Check folder permissions and close programs using the files.'],
  rollback_failed: ['恢复旧版本失败，请保留安装目录并手动修复', 'Rollback failed. Preserve the installation folder for recovery.'],
  backup: ['更新前备份失败，已停止更新。请检查数据目录和剩余空间', 'Backup failed. Check the data folder and disk space.'],
  changed: ['备份期间数据已变化，请重新更新', 'Vault changed during backup. Try again.'],
  locked: ['保险库已锁定，更新已停止', 'Vault locked. Update stopped.'],
};

export function VersionUpdates({ en }: { en: boolean }) {
  const { automatic, installed, catalog, phase, updating, checkedAt, error, failedComponent, browserResult, local, check, install, toggle } = useUpdates();
  useEffect(() => { void local(); }, [local]);
  const feedback = {
    download: en ? 'Downloading and verifying…' : '下载并验证中…',
    backup: en ? 'Backing up vault…' : '备份保险库中…',
    install: en ? 'Installing…' : '安装中…',
    check: '',
  };
  const problem = error || installed?.browserError;
  const required = problem?.match(/^requires:(\d+\.\d+\.\d+)$/)?.[1];
  const rateReset = problem?.match(/^rate_limit:(\d+)$/)?.[1];
  const rateResetAt = rateReset
    ? new Date(Number(rateReset) * 1000).toLocaleString(en ? 'en-US' : 'zh-CN')
    : undefined;
  const peer = error?.startsWith('requires:') && failedComponent === 'browser'
    ? (en ? 'Desktop' : '桌面端') : (en ? 'Browser extension' : '浏览器插件');
  return <section className="space-y-3 text-sm text-[var(--moon)]">
    <div className="flex items-center justify-between gap-3">
      <label className="flex items-center gap-2 cursor-pointer">
        <input type="checkbox" className="accent-[var(--mint)]" checked={automatic} onChange={toggle} />
        {en ? 'Check on startup' : '启动时检查更新'}
      </label>
      <button type="button" className="rune-btn flex items-center gap-2 px-3 py-2 disabled:opacity-60"
        disabled={!!phase} onClick={() => void check(false, en, true)}>
        <RefreshCw size={14} className={phase === 'check' ? 'animate-spin' : ''} />
        {en ? 'Check now' : '检查更新'}
      </button>
    </div>
    {components.map(component => {
      const desktop = component === 'desktop';
      const Icon = desktop ? Monitor : Puzzle;
      const current = installed?.[component];
      const next = catalog?.[component];
      const blocked = next?.blocked && (desktop || !installed?.browserError);
      const canInstall = !blocked && installed && (desktop || !installed.browserError) && isUpgrade(current ?? null, next?.version);
      return <article key={component} className="rounded-xl border border-[var(--glass-border)] bg-white/[0.04] p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex gap-3 items-center">
            <Icon size={20} className="text-[var(--mint)]" />
            <div>
              <h3 className="font-semibold">{desktop ? (en ? 'Desktop' : '桌面端') : (en ? 'Browser extension' : '浏览器插件')}</h3>
              <div className="text-xs mt-1 opacity-80">
                {current ? 'v' + current : !installed || installed.browserError ? '—' : en ? 'Not installed' : '未安装'}
                {canInstall && <span className="text-[var(--mint)]"> → v{next?.version}</span>}
              </div>
            </div>
          </div>
          {canInstall ? <button className="rune-btn rune-btn-primary flex gap-1.5 items-center py-2 px-3 text-xs disabled:opacity-70"
            type="button" disabled={!!phase} onClick={() => void install(component)}>
            <Download size={14} />
            {phase && updating === component ? feedback[phase] : desktop ? (en ? 'Update & restart' : '更新并重启')
              : current ? (en ? 'Update' : '立即更新') : (en ? 'Install' : '安装插件')}
          </button> : blocked ? <span className="text-xs opacity-80">{en ? 'Waiting for compatible version' : '等待兼容版本'}</span> : catalog && (desktop || !installed?.browserError) && <span className="text-xs opacity-75">
            {next ? (en ? 'Up to date' : '已是最新版本') : (en ? 'No release yet' : '暂无发布版本')}
          </span>}
        </div>
        {canInstall && next && next.latest !== next.version && <p className="mt-2 text-xs opacity-80">
          {en ? `Install v${next.version} first, then check again for v${next.latest}.` : `先升级至 v${next.version}，再检查更新以继续升级至 v${next.latest}。`}
        </p>}
        {blocked && next && <p className="mt-2 text-xs opacity-80">
          {en ? `v${next.version} requires ${desktop ? 'extension' : 'desktop'} v${next.minimum} or later.`
              : `v${next.version} 需要${desktop ? '浏览器插件' : '桌面端'} v${next.minimum} 或更高版本。`}
        </p>}
        {next?.notes && <details className="mt-3 border-t border-[var(--glass-border)] pt-2 text-xs">
          <summary className="cursor-pointer opacity-80 hover:opacity-100">{en ? 'Release notes' : '更新日志'} · v{next.version}</summary>
          <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words leading-5">{next.notes}</p>
        </details>}
        {desktop && canInstall && <p className="mt-2 text-xs opacity-75">{en ? 'Your vault will be backed up first.' : '更新前将自动备份保险库。'}</p>}
        {!desktop && current && <div className="mt-3 flex items-center justify-between gap-2 text-xs">
          <button type="button" title={installed?.directory} onClick={() => void invoke('open_folder', { path: installed?.directory })}
            className="flex items-center gap-1.5 opacity-80 hover:opacity-100 hover:text-[var(--mint)]">
            <FolderOpen size={14} />{en ? 'Open folder' : '打开插件目录'}
          </button>
          {browserResult && <span className="text-[var(--mint)]" role="status">{browserResult === 'installed'
            ? (en ? 'Load this folder in your browser' : '请在浏览器中加载此目录')
            : (en ? 'Reload in each browser' : '请在各浏览器中重新加载插件')}</span>}
        </div>}
      </article>;
    })}
    {problem && <p role="alert" className="text-xs leading-5 text-red-300">{required
      ? (en ? `Update ${peer} to v${required} or later first.` : `请先将${peer}更新至 v${required} 或更高版本`)
      : rateResetAt
        ? (en ? `GitHub rate limit reached. Try again after ${rateResetAt}.`
          : `GitHub 请求次数已达上限，预计 ${rateResetAt} 后恢复。`)
        : messages[problem]?.[en ? 1 : 0] ||
        (en ? 'Could not complete update. Try again.' : '更新检查或安装未完成，请重试')}</p>}
    {checkedAt && <div className="text-xs opacity-70">{en ? 'Last checked' : '上次检查'} · {new Date(checkedAt).toLocaleString(en ? 'en-US' : 'zh-CN')}</div>}
  </section>;
}
