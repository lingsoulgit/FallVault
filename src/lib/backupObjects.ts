// Portable encrypted objects. Only random ciphertext hashes are visible remotely;
// content hashes and object keys live inside the password-encrypted snapshot.
import { readFileBytes, writeFileBytes, mkdirAll } from './rustFs';

export const OBJECT_CHUNK_SIZE = 4 * 1024 * 1024;
export interface ObjectRef {
  id: string;
  key: string;
  iv: string;
  hash: string;
  size: number;
}
export interface FileRef { size: number; chunks: ObjectRef[] }
export const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
};
export const fromBase64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const source = (bytes: Uint8Array) => bytes as unknown as BufferSource;
export async function digest(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', source(bytes))),
    b => b.toString(16).padStart(2, '0')).join('');
}
export function objectPath(root: string, id: string): string {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('备份附件索引无效');
  return `${root}/objects/${id.slice(0, 2)}/${id}.fobj`;
}
export async function readObject(root: string, ref: ObjectRef): Promise<Uint8Array> {
  if (!Number.isInteger(ref.size) || ref.size <= 0 || ref.size > OBJECT_CHUNK_SIZE) throw new Error('附件分块大小无效');
  let encrypted: Uint8Array;
  try { encrypted = await readFileBytes(objectPath(root, ref.id)); }
  catch { throw new Error(`缺少备份附件 ${ref.id}，请同时保留并下载 objects 文件夹`); }
  if (await digest(encrypted) !== ref.id) throw new Error(`备份附件损坏：${ref.id}`);
  const key = await crypto.subtle.importKey('raw', source(fromBase64(ref.key)), 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: source(fromBase64(ref.iv)) }, key, source(encrypted)));
  if (plain.length !== ref.size || await digest(plain) !== ref.hash) throw new Error('备份附件完整性校验失败');
  return plain;
}
export async function storeFile(
  root: string, bytes: Uint8Array, cache: Record<string, ObjectRef>,
): Promise<FileRef> {
  const chunks: ObjectRef[] = [];
  for (let offset = 0; offset < bytes.length; offset += OBJECT_CHUNK_SIZE) {
    const plain = bytes.subarray(offset, offset + OBJECT_CHUNK_SIZE);
    const hash = await digest(plain);
    let ref = cache[hash];
    if (ref) {
      // Check ciphertext as well: a stale/corrupt cache must not create an
      // apparently successful backup with missing objects.
      try { await readObject(root, ref); } catch { ref = undefined as any; }
    }
    if (!ref) {
      const keyBytes = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await crypto.subtle.importKey('raw', source(keyBytes), 'AES-GCM', false, ['encrypt']);
      const encrypted = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: source(iv) }, key, source(plain)));
      const id = await digest(encrypted);
      ref = { id, key: toBase64(keyBytes), iv: toBase64(iv), hash, size: plain.length };
      await mkdirAll(`${root}/objects/${id.slice(0, 2)}`);
      await writeFileBytes(objectPath(root, id), encrypted);
      cache[hash] = ref;
    }
    chunks.push(ref);
  }
  return { size: bytes.length, chunks };
}
export async function readStoredFile(root: string, file: FileRef): Promise<Uint8Array> {
  if (!Number.isSafeInteger(file.size) || file.size < 0 ||
      file.chunks.reduce((sum, c) => sum + c.size, 0) !== file.size) throw new Error('备份文件大小无效');
  const bytes = new Uint8Array(file.size);
  let offset = 0;
  for (const ref of file.chunks) {
    const part = await readObject(root, ref);
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
async function passwordKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', source(new TextEncoder().encode(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', iterations: 150000, salt: source(salt) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function sealSnapshot(data: unknown, password: string, objects: string[]): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await passwordKey(password, salt);
  const dataKeyBytes = crypto.getRandomValues(new Uint8Array(32));
  const dataKey = await crypto.subtle.importKey('raw', source(dataKeyBytes), 'AES-GCM', false, ['encrypt']);
  const wrapIv = crypto.getRandomValues(new Uint8Array(12));
  const bodyIv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: source(wrapIv) }, key, source(dataKeyBytes));
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: source(bodyIv) }, dataKey,
    source(new TextEncoder().encode(JSON.stringify(data))));
  // The authenticated copy of this list is in data.objects. The public copy
  // lets the native downloader fetch objects without knowing the password.
  return JSON.stringify({ fvault: 2, salt: toBase64(salt), wrapped_iv: toBase64(wrapIv),
    wrapped_ct: toBase64(new Uint8Array(wrapped)), body_iv: toBase64(bodyIv),
    body_ct: toBase64(new Uint8Array(body)), objects, created: (data as any).exportedAt });
}
export async function openSnapshot<T>(text: string, password: string): Promise<T> {
  const h = JSON.parse(text);
  if (h.fvault !== 2) throw new Error('不是新版完整快照');
  try {
    const key = await passwordKey(password, fromBase64(h.salt));
    const dataKeyBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: source(fromBase64(h.wrapped_iv)) }, key, source(fromBase64(h.wrapped_ct)));
    const dataKey = await crypto.subtle.importKey('raw', dataKeyBytes, 'AES-GCM', false, ['decrypt']);
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: source(fromBase64(h.body_iv)) },
      dataKey, source(fromBase64(h.body_ct)));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (JSON.stringify([...new Set(h.objects)].sort()) !== JSON.stringify([...new Set(data.objects)].sort())) {
      throw new Error('附件清单被修改');
    }
    return data;
  } catch { throw new Error('备份密码错误、备份损坏或附件清单被修改'); }
}
