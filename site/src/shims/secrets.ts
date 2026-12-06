import type * as Real from "~/server/settings/secrets";
import { decrypt, encrypt, generateKey } from "pqbox";

// Stands in for src/server/settings/secrets.ts in the browser edition.
//
// Provider keys are sealed with PQBox under a random key in the browser's
// own IndexedDB database. Like any browser key, it is readable on this
// origin; it is never part of an application backup. Read-only WebCrypto is
// retained for the old w1 format. A
// backup imported elsewhere, or the key's database cleared, leaves the saved
// keys unreadable: Settings then asks for them again.
//
// Local model tokens are not offered here (a web page cannot reach model
// servers on the visitor's machine), so the synchronous box stays refused.

const NEEDS_SELF_HOSTED = "Tokens for model servers are saved by the self-hosted studio only, on your own server.";

export class SecretUnavailableError extends Error {
  constructor(message = "This saved secret can no longer be decrypted. Enter it again.") {
    super(message);
    this.name = "SecretUnavailableError";
  }
}

export type SecretBox = Real.SecretBox;
export type ProviderSecretBox = Real.ProviderSecretBox;

export function createSecretBox(): SecretBox {
  throw new SecretUnavailableError(NEEDS_SELF_HOSTED);
}

export function loadSecretBox(): SecretBox {
  throw new SecretUnavailableError(NEEDS_SELF_HOSTED);
}

export const KEY_DATABASE = "troupe-keys";
const STORE = "keys";
// The fingerprint of this browser's key, readable at once (the key itself is
// read from IndexedDB on first use).
export const FINGERPRINT_ITEM = "troupe.secret-box";
const VERSION = "w2";
const LEGACY_VERSION = "w1";
const enc = new TextEncoder();
function context(id: string, aad: string): Uint8Array {
  const prefix = enc.encode("troupe/v2/browser-credential");
  const fields = [enc.encode(id), enc.encode(aad)];
  const out = new Uint8Array(prefix.length + 1 + fields.reduce((n, f) => n + 4 + f.length, 0));
  out.set(prefix);
  let offset = prefix.length + 1;
  for (const field of fields) {
    new DataView(out.buffer).setUint32(offset, field.length);
    out.set(field, offset + 4);
    offset += field.length + 4;
  }
  return out;
}
async function dataKey(id: string, create: boolean): Promise<Uint8Array | null> {
  const name = "pqbox-v2:" + id;
  const stored = await run<unknown>("readonly", (s) => s.get(name));
  if (stored instanceof Uint8Array && stored.length === 32) return stored;
  if (stored !== undefined || !create) return null;
  const made = generateKey();
  try {
    await run("readwrite", (s) => s.add(made, name));
    return made;
  } catch {
    made.fill(0);
    const winner = await run<unknown>("readonly", (s) => s.get(name));
    return winner instanceof Uint8Array && winner.length === 32 ? winner : null;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(KEY_DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB is unavailable."));
  });
}

function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDatabase().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = act(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onerror = tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("IndexedDB refused the request."));
        };
      }),
  );
}

function fingerprint(): string {
  let id = localStorage.getItem(FINGERPRINT_ITEM);
  if (!id || !/^[0-9a-f]{16}$/.test(id)) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(FINGERPRINT_ITEM, id);
  }
  return id;
}

// Historical non-extractable key, read only.
function legacyKey(id: string): Promise<CryptoKey | null> {
  return run<CryptoKey | undefined>("readonly", (s) => s.get(id)).then((key) => key ?? null);
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function loadProviderSecretBox(): ProviderSecretBox {
  const id = fingerprint();
  return {
    fingerprint: id,
    async seal(plaintext, aad) {
      const key = await dataKey(id, true);
      if (!key) throw new SecretUnavailableError();
      const plain = enc.encode(plaintext);
      try {
        return `${VERSION}:${toBase64(encrypt(key, plain, { aad: context(id, aad) }))}`;
      } finally {
        key.fill(0);
        plain.fill(0);
      }
    },
    async open(sealed, aad) {
      const [version, payload] = sealed.split(":", 2);
      if (!payload || (version !== VERSION && version !== LEGACY_VERSION)) throw new SecretUnavailableError();
      try {
        const raw = fromBase64(payload);
        if (version === VERSION) {
          const key = await dataKey(id, false);
          if (!key) throw new SecretUnavailableError();
          try {
            const plain = decrypt(key, raw, { aad: context(id, aad) });
            try {
              return new TextDecoder().decode(plain);
            } finally {
              plain.fill(0);
            }
          } finally {
            key.fill(0);
          }
        }
        const key = await legacyKey(id);
        if (!key) throw new SecretUnavailableError();
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: new TextEncoder().encode(aad) },
          key,
          raw.subarray(12),
        );
        return new TextDecoder().decode(plain);
      } catch {
        throw new SecretUnavailableError();
      }
    },
  };
}

// Forget this browser's key (Delete all local data): every saved key goes too.
export async function forgetBrowserSecretKey(): Promise<void> {
  localStorage.removeItem(FINGERPRINT_ITEM);
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(KEY_DATABASE);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

export function resetSecretBoxCache() {}

// Fails the typecheck when the real module's exports change shape.
({
  SecretUnavailableError,
  createSecretBox,
  loadSecretBox,
  loadProviderSecretBox,
  resetSecretBoxCache,
}) satisfies typeof Real;
