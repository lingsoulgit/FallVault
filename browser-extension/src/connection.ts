import type { SpaceReply as VaultReply, SpaceRequest as VaultRequest } from './spaces.ts';

const HOST = 'com.fall.fallvault';
type AuthenticatedRequest = Exclude<VaultRequest, { action: 'probe' }>;

function browserClient() {
  const ua = navigator.userAgent;
  if (/Edg\//i.test(ua)) return { browser: 'Edge' };
  if (/OPR\//i.test(ua)) return { browser: 'Opera' };
  if (/Chrome\//i.test(ua)) return { browser: 'Chrome' };
  return { browser: 'Chromium' };
}

async function nativeMessage(request: { action: 'probe' } | (AuthenticatedRequest & { token: string })): Promise<VaultReply> {
  const reply: VaultReply = await chrome.runtime.sendNativeMessage(HOST, request)
    .catch(() => { throw new Error('host'); });
  if (!reply) throw new Error('offline');
  if (request.action === 'list' && 'error' in reply && reply.error === 'locked') {
    return { connected: true, locked: true, pairingId: reply.pairingId };
  }
  if ('error' in reply) throw new Error(reply.error);
  return reply;
}

export async function probe(): Promise<{ locked: boolean }> {
  const reply = await nativeMessage({ action: 'probe' });
  if (!('connected' in reply) || !reply.connected) throw new Error('offline');
  return { locked: reply.locked };
}

export async function connect(token: string) {
  const reply = await send(token, { action: 'ping' });
  if (!('connected' in reply) || !reply.connected) throw new Error('failed');
  return reply;
}

export async function send(token: string, req: AuthenticatedRequest): Promise<VaultReply> {
  if (!/^[0-9a-f]{32}$/i.test(token)) throw new Error('unpaired');
  return nativeMessage({ ...req, client: browserClient(), token });
}
