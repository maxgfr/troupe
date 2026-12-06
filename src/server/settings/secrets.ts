import { createDecipheriv } from "node:crypto";
import { decrypt, encrypt, generateKey, hkdfSha256, hmacSha256 } from "pqbox";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Credentials at rest: PQBox XChaCha20-Poly1305, the row identity bound in as additional
// authenticated data so a ciphertext cannot be replayed onto another row.
// The key comes from TROUPE_SECRET (HKDF) or, failing that, a random key file
// generated once in the data directory. Losing both makes saved keys
// unreadable — the UI then asks for them again instead of crashing.

export class SecretUnavailableError extends Error {
  constructor(message = "This saved secret can no longer be decrypted. Enter it again.") {
    super(message);
    this.name = "SecretUnavailableError";
  }
}

export interface SecretBox {
  // Short public identifier of the key, stored next to ciphertexts so a key
  // change is detected without attempting a decryption.
  fingerprint: string;
  seal(plaintext: string, aad: string): string;
  open(sealed: string, aad: string): string;
}

const VERSION = "v2";
const LEGACY_VERSION = "v1";
const label = Buffer.from("troupe/v2/credential");
function context(aad: string): Buffer {
  const field = Buffer.from(aad);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(field.length);
  return Buffer.concat([label, Buffer.of(0), length, field]);
}

export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error("secret box key must be 32 bytes");
  return {
    // Keep the old fingerprint stable so existing ciphertext remains readable.
    fingerprint: Buffer.from(hmacSha256(key, Buffer.from("troupe-key-fingerprint")))
      .toString("hex")
      .slice(0, 16),
    seal(plaintext, aad) {
      const data = encrypt(key, Buffer.from(plaintext), { aad: context(aad) });
      return `${VERSION}:${Buffer.from(data).toString("base64")}`;
    },
    open(sealed, aad) {
      const [version, payload] = sealed.split(":", 2);
      if (!payload || (version !== VERSION && version !== LEGACY_VERSION)) throw new SecretUnavailableError();
      const raw = Buffer.from(payload, "base64");
      try {
        if (version === VERSION) {
          const plain = decrypt(key, raw, { aad: context(aad) });
          try {
            return Buffer.from(plain).toString("utf8");
          } finally {
            plain.fill(0);
          }
        }
        // Read-only compatibility with v1: the historical key and layout are unchanged.
        if (raw.length < 28) throw new SecretUnavailableError();
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
      } catch {
        throw new SecretUnavailableError();
      }
    },
  };
}

function keyFromEnv(secret: string) {
  return Buffer.from(
    hkdfSha256(Buffer.from(secret), {
      salt: Buffer.from("troupe"),
      info: Buffer.from("troupe-secrets-v1"),
      length: 32,
    }),
  );
}

function keyFromFile(): Buffer {
  const dir = resolve(process.env.TROUPE_DATA_DIR ?? "data");
  const file = join(dir, "secret.key");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    try {
      // "wx": never overwrite a key another process just wrote.
      writeFileSync(file, `${Buffer.from(generateKey()).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const hex = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex))
    throw new SecretUnavailableError(
      `${file} is not a valid key file. Restore it from your backup or set TROUPE_SECRET.`,
    );
  return Buffer.from(hex, "hex");
}

let cached: SecretBox | undefined;

export function loadSecretBox(): SecretBox {
  if (cached) return cached;
  const secret = process.env.TROUPE_SECRET;
  if (secret) {
    cached = createSecretBox(keyFromEnv(secret));
  } else if (process.env.VERCEL) {
    // Serverless file systems are ephemeral: a generated key would vanish.
    throw new SecretUnavailableError("Set TROUPE_SECRET to store API keys on this deployment.");
  } else {
    cached = createSecretBox(keyFromFile());
  }
  return cached;
}

// The box provider keys are sealed with. The self-hosted studio's is the box
// above; the browser edition's seals with PQBox (site/src/shims/secrets.ts),
// which only answers asynchronously, so callers await both.
export interface ProviderSecretBox {
  fingerprint: string;
  seal(plaintext: string, aad: string): string | Promise<string>;
  open(sealed: string, aad: string): string | Promise<string>;
}

export function loadProviderSecretBox(): ProviderSecretBox {
  return loadSecretBox();
}

export function resetSecretBoxCache() {
  cached = undefined;
}
