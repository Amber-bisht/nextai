async function deriveAesKey(): Promise<CryptoKey> {
  const secret = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && (!secret || secret.length < 16)) {
    throw new Error("SESSION_SECRET (>= 16 chars) is required in production.");
  }
  const effective = secret ?? "dev-only-insecure-secret-change-me";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(effective));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptJson(data: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey();
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);

  const ivB64 = Buffer.from(iv).toString("base64");
  const dataB64 = Buffer.from(cipherBuf).toString("base64");
  return `${ivB64}.${dataB64}`;
}

export async function decryptJson<T>(token: string): Promise<T | null> {
  try {
    const [ivB64, dataB64] = token.split(".");
    if (!ivB64 || !dataB64) return null;
    const iv = Buffer.from(ivB64, "base64");
    const ciphertext = Buffer.from(dataB64, "base64");
    const key = await deriveAesKey();
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plainBuf)) as T;
  } catch {
    return null;
  }
}
