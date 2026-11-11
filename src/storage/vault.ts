// Encrypted wallet storage. Wallet files (already encrypted by wallet2 with
// the wallet password) are additionally sealed with AES-256-GCM using a key
// derived from the password (PBKDF2-SHA256, 600k iterations), then stored in
// IndexedDB. Nothing secret is ever stored unencrypted.

import type { Network } from '../monero/networks.ts';

export interface VaultMeta {
  id: string;
  name: string;
  network: Network;
  createdAt: number;
  updatedAt: number;
  /** "created": made in this browser, so it has no history before createdAt */
  origin?: 'created' | 'restored';
}

interface VaultRecord extends VaultMeta {
  v: 1;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: Uint8Array };
  iv: Uint8Array;
  data: Uint8Array; // AES-GCM(JSON payload)
}

export interface VaultPayload {
  keys: Uint8Array;
  cache: Uint8Array;
  primaryAddress: string;
}

const DB_NAME = 'xtw-vault';
const STORE = 'wallets';
const ITERATIONS = 600_000;

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const r = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    d.close();
  }
}

/** Read-modify-write one record in a single transaction (no lost updates). */
async function update(id: string, fn: (rec: VaultRecord) => VaultRecord): Promise<void> {
  const d = await db();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = d.transaction(STORE, 'readwrite');
      const s = t.objectStore(STORE);
      let missing = false;
      const get = s.get(id) as IDBRequest<VaultRecord | undefined>;
      get.onsuccess = () => {
        if (!get.result) {
          missing = true;
          return;
        }
        s.put(fn(get.result));
      };
      t.oncomplete = () => (missing ? reject(new Error('Wallet not found')) : resolve());
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    d.close();
  }
}

function pack(p: VaultPayload): Uint8Array {
  const addr = new TextEncoder().encode(p.primaryAddress);
  const out = new Uint8Array(12 + p.keys.length + p.cache.length + addr.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, p.keys.length);
  dv.setUint32(4, p.cache.length);
  dv.setUint32(8, addr.length);
  out.set(p.keys, 12);
  out.set(p.cache, 12 + p.keys.length);
  out.set(addr, 12 + p.keys.length + p.cache.length);
  return out;
}

function unpack(u: Uint8Array): VaultPayload {
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  const k = dv.getUint32(0);
  const c = dv.getUint32(4);
  const a = dv.getUint32(8);
  if (12 + k + c + a !== u.length) throw new Error('Corrupted wallet data');
  return {
    keys: u.slice(12, 12 + k),
    cache: u.slice(12 + k, 12 + k + c),
    primaryAddress: new TextDecoder().decode(u.subarray(12 + k + c)),
  };
}

export async function deriveKey(password: string, salt: Uint8Array, iterations = ITERATIONS): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: salt as BufferSource },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(key: CryptoKey, payload: VaultPayload, aad: string): Promise<{ iv: Uint8Array; data: Uint8Array }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(aad) }, key, pack(payload) as BufferSource));
  return { iv, data };
}

export async function unseal(key: CryptoKey, iv: Uint8Array, data: Uint8Array, aad: string): Promise<VaultPayload> {
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: new TextEncoder().encode(aad) }, key, data as BufferSource);
  } catch {
    throw new Error('Wrong password');
  }
  return unpack(new Uint8Array(plain));
}

export class Vault {
  static async list(): Promise<VaultMeta[]> {
    const all = await tx<VaultRecord[]>('readonly', (s) => s.getAll() as IDBRequest<VaultRecord[]>);
    return all.map(({ id, name, network, createdAt, updatedAt, origin }) => ({ id, name, network, createdAt, updatedAt, origin })).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Create a new vault entry; returns the in-memory key used for later saves. */
  static async create(meta: Omit<VaultMeta, 'createdAt' | 'updatedAt'>, password: string, payload: VaultPayload): Promise<CryptoKey> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(password, salt);
    const { iv, data } = await seal(key, payload, meta.id);
    const now = Date.now();
    const rec: VaultRecord = { ...meta, v: 1, createdAt: now, updatedAt: now, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS, salt }, iv, data };
    await tx('readwrite', (s) => s.put(rec));
    return key;
  }

  static async unlock(id: string, password: string): Promise<{ key: CryptoKey; payload: VaultPayload; meta: VaultMeta }> {
    const rec = await tx<VaultRecord | undefined>('readonly', (s) => s.get(id) as IDBRequest<VaultRecord | undefined>);
    if (!rec) throw new Error('Wallet not found');
    const key = await deriveKey(password, rec.kdf.salt, rec.kdf.iterations);
    const payload = await unseal(key, rec.iv, rec.data, rec.id);
    const { name, network, createdAt, updatedAt, origin } = rec;
    return { key, payload, meta: { id, name, network, createdAt, updatedAt, origin } };
  }

  /** Re-encrypt and store updated wallet data with the session key. */
  static async save(id: string, key: CryptoKey, payload: VaultPayload): Promise<void> {
    const { iv, data } = await seal(key, payload, id);
    await update(id, (rec) => ({ ...rec, iv, data, updatedAt: Date.now() }));
  }

  /** Replace the password (re-derives the key with a fresh salt). */
  static async rekey(id: string, newPassword: string, payload: VaultPayload): Promise<CryptoKey> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(newPassword, salt);
    const { iv, data } = await seal(key, payload, id);
    await update(id, (rec) => ({ ...rec, kdf: { ...rec.kdf, salt, iterations: ITERATIONS }, iv, data, updatedAt: Date.now() }));
    return key;
  }

  /** The name is not secret (it is shown before unlocking) and not part of the sealed data. */
  static async rename(id: string, name: string): Promise<void> {
    await update(id, (rec) => ({ ...rec, name }));
  }

  static async remove(id: string): Promise<void> {
    await tx('readwrite', (s) => s.delete(id));
  }
}
