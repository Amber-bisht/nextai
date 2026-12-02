import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

function deriveAesKeyBuffer(): Buffer {
  const secret = process.env.SESSION_SECRET?.trim();
  if (process.env.NODE_ENV === "production" && (!secret || secret.length < 32)) {
    throw new Error("SESSION_SECRET (>= 32 chars) is required in production.");
  }
  const effective =
    secret && secret.length > 0 ? secret : "dev-only-insecure-secret-change-me";
  return createHash("sha256").update(effective, "utf8").digest();
}

export async function encryptJson(data: unknown): Promise<string> {
  const iv = randomBytes(12);
  const key = deriveAesKeyBuffer();
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encoded = Buffer.from(JSON.stringify(data), "utf8");
  const encrypted = Buffer.concat([cipher.update(encoded), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, authTag]);

  return `${iv.toString("base64")}.${combined.toString("base64")}`;
}

export async function decryptJson<T>(token: string): Promise<T | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const iv = Buffer.from(parts[0], "base64");
    const combined = Buffer.from(parts[1], "base64");
    if (iv.length !== 12 || combined.length < 16) return null;

    const ciphertext = combined.subarray(0, combined.length - 16);
    const authTag = combined.subarray(combined.length - 16);
    const key = deriveAesKeyBuffer();
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as T;
  } catch {
    return null;
  }
}
