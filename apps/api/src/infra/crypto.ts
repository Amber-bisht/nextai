import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * Token formats:
 *  - v2: `v2.<purpose>.<iv b64url>.<ciphertext+tag b64url>`, AES-256-GCM with a key derived per purpose
 *    via HKDF-SHA256 from SESSION_SECRET. The purpose is also bound as AAD.
 *  - legacy: `<iv b64>.<ciphertext+tag b64>`, AES-256-GCM keyed with SHA-256(secret). Read-only.
 */
export type CryptoPurpose =
  | "session-cookie"
  | "session-data"
  | "run-secrets"
  | "project-supabase-auth"
  | "data";

const MIN_SECRET_LENGTH = 32;
const HKDF_SALT = "nextai/crypto/v2";
const LEGACY_DEV_FALLBACK = "dev-only-insecure-secret-change-me";
const INSECURE_DEV_SECRET = "nextai-insecure-dev-secret-only-for-tests-and-local-dev";

const KNOWN_PLACEHOLDERS = new Set([
  "change-me-to-32-char-random-string",
  LEGACY_DEV_FALLBACK,
  INSECURE_DEV_SECRET,
  "replace-with-strong-shared-secret",
  "changeme",
  "change-me",
  "secret",
]);

const PURPOSE_RE = /^[a-z][a-z0-9-]{0,31}$/;

function insecureDevSecretAllowed(): boolean {
  return process.env.NODE_ENV === "test" || process.env.ALLOW_INSECURE_DEV_SECRET === "1";
}

export function isPlaceholderSecret(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  if (KNOWN_PLACEHOLDERS.has(normalized)) return true;
  return /^(change[-_ ]?me|replace[-_ ]?(me|with))/.test(normalized);
}

/**
 * Returns the secret used for v2 keys. Throws unless SESSION_SECRET is >= 32 chars and not a known
 * placeholder, except under NODE_ENV=test or ALLOW_INSECURE_DEV_SECRET=1 where a fixed dev secret is used.
 */
function resolveSessionSecret(): string {
  const secret = process.env.SESSION_SECRET?.trim() ?? "";
  if (secret.length >= MIN_SECRET_LENGTH && !isPlaceholderSecret(secret)) {
    return secret;
  }
  if (insecureDevSecretAllowed()) {
    return INSECURE_DEV_SECRET;
  }
  throw new Error(
    "SESSION_SECRET must be set to a random value of at least 32 characters (generate one with `openssl rand -base64 48`). " +
      "Placeholder values are rejected. For local development only, set ALLOW_INSECURE_DEV_SECRET=1.",
  );
}

/** Call at startup to fail fast on a missing or weak SESSION_SECRET. */
export function assertSessionSecretConfigured(): void {
  resolveSessionSecret();
}

const keyCache = new Map<string, Buffer>();

function derivePurposeKey(purpose: string): Buffer {
  const secret = resolveSessionSecret();
  const cacheKey = `${purpose}\u0000${secret}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const key = Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), HKDF_SALT, `nextai:${purpose}`, 32),
  );
  if (keyCache.size > 32) keyCache.clear();
  keyCache.set(cacheKey, key);
  return key;
}

function deriveLegacyKey(): Buffer {
  const secret = process.env.SESSION_SECRET?.trim();
  if (!secret && !insecureDevSecretAllowed()) {
    throw new Error("SESSION_SECRET is required to read legacy tokens.");
  }
  return createHash("sha256")
    .update(secret && secret.length > 0 ? secret : LEGACY_DEV_FALLBACK, "utf8")
    .digest();
}

function openGcm(key: Buffer, iv: Buffer, combined: Buffer, aad?: Buffer): string {
  const ciphertext = combined.subarray(0, combined.length - 16);
  const authTag = combined.subarray(combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function encryptJson(data: unknown, purpose: CryptoPurpose = "data"): Promise<string> {
  if (!PURPOSE_RE.test(purpose)) {
    throw new Error(`Invalid encryption purpose: ${purpose}`);
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivePurposeKey(purpose), iv);
  cipher.setAAD(Buffer.from(`v2.${purpose}`, "utf8"));
  const encoded = Buffer.from(JSON.stringify(data), "utf8");
  const encrypted = Buffer.concat([cipher.update(encoded), cipher.final()]);
  const combined = Buffer.concat([encrypted, cipher.getAuthTag()]);
  return `v2.${purpose}.${iv.toString("base64url")}.${combined.toString("base64url")}`;
}

/**
 * Decrypts a v2 or legacy token. When `expectedPurpose` is given, a v2 token for another purpose is
 * rejected (legacy tokens carry no purpose and are accepted). Returns null on any failure.
 */
export async function decryptJson<T>(
  token: string,
  expectedPurpose?: CryptoPurpose,
): Promise<T | null> {
  try {
    if (typeof token !== "string" || token.length === 0) return null;
    const parts = token.split(".");

    if (parts.length === 4 && parts[0] === "v2") {
      const [, purpose, ivPart, dataPart] = parts as [string, string, string, string];
      if (!PURPOSE_RE.test(purpose) || !ivPart || !dataPart) return null;
      if (expectedPurpose && purpose !== expectedPurpose) return null;
      const iv = Buffer.from(ivPart, "base64url");
      const combined = Buffer.from(dataPart, "base64url");
      if (iv.length !== 12 || combined.length < 16) return null;
      const plain = openGcm(
        derivePurposeKey(purpose),
        iv,
        combined,
        Buffer.from(`v2.${purpose}`, "utf8"),
      );
      return JSON.parse(plain) as T;
    }

    if (parts.length === 2 && parts[0] && parts[1]) {
      const iv = Buffer.from(parts[0], "base64");
      const combined = Buffer.from(parts[1], "base64");
      if (iv.length !== 12 || combined.length < 16) return null;
      return JSON.parse(openGcm(deriveLegacyKey(), iv, combined)) as T;
    }

    return null;
  } catch {
    return null;
  }
}
