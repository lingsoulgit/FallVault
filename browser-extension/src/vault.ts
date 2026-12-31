import { httpsOrigin, type Fields, type FillMode } from '../../shared/browser.ts';
import { pageForm } from './content/form.ts';
import { send } from './connection.ts';

export type ActiveTab = { tabId: number; origin: string };

export async function currentTab(): Promise<ActiveTab> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = tab?.url?.startsWith('https://') && httpsOrigin(tab.url);
  if (!origin || !tab.id) throw new Error('unsupported');
  return { tabId: tab.id, origin };
}

export async function currentPage(active?: ActiveTab) {
  const current = active || await currentTab();
  const { tabId, origin } = current;
  const [page] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, func: pageForm, args: [origin],
  });
  if (!page?.documentId || !page.result || page.frameId !== 0) throw new Error('unsupported');
  return { tabId, origin, documentId: page.documentId, form: page.result };
}

export type Page = Awaited<ReturnType<typeof currentPage>>;

export { send as request };

export async function assertCurrentPage(page: Page) {
  const active = await currentTab();
  if (active.tabId !== page.tabId || active.origin !== page.origin ||
      (await currentPage(active)).documentId !== page.documentId) throw new Error('changed');
}

export async function captureLogin(page: Page) {
  const { tabId, documentId, origin } = page;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, func: pageForm, args: [origin, 'capture'],
  }).catch(() => { throw new Error('changed'); });
  if (injection?.frameId !== 0 || injection.documentId !== documentId || !injection.result?.captured) {
    throw new Error('changed');
  }
  return injection.result.captured;
}

export async function fill(page: Page, token: string, id: number, mode: FillMode,
  approval?: string, spaceId?: number) {
  const { tabId, documentId, origin } = page;
  if (approval) await assertCurrentPage(page);
  const reply = await send(token, { action: 'fill', origin, id, mode, ...(spaceId && { spaceId }), ...(approval && { approval }) });
  if (!('fields' in reply)) throw new Error('failed');
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current?.id !== tabId || !current.url || httpsOrigin(current.url) !== origin) throw new Error('changed');
  const fields: Fields = reply.fields;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, func: pageForm, args: [origin, mode, fields],
  }).catch(() => { throw new Error('changed'); });
  if (!injection?.result?.filled) throw new Error('changed');
  if (mode !== 'otp') {
    await chrome.storage.session.set({ recent: { origin, tabId, id, time: Date.now() } }).catch(() => {});
  }
  if (approval) {
    if (!reply.association) return false;
    try {
      const result = await send(token, { action: 'associate', id, origin, ...(spaceId && { spaceId }), approval: reply.association });
      return 'associated' in result && result.associated;
    } catch {
      return false;
    }
  }
  return true;
}
