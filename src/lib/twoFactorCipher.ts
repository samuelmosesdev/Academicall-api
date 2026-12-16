import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

function keyFor(raw: string): Buffer {
  return createHash("sha256").update(`2fa:${raw}`).digest();
}

function primaryKey(): Buffer {
  const raw = process.env.TWO_FACTOR_KEY || process.env.JWT_SECRET ||
    (process.env.NODE_ENV === "production" ? undefined : "dev-secret-not-for-production");
  if (!raw) throw new Error("TWO_FACTOR_KEY or JWT_SECRET is required to encrypt 2FA secrets.");
  return keyFor(raw);
}

function nextKey(): Buffer | null {
  const raw = process.env.TWO_FACTOR_NEXT_KEY;
  return raw ? keyFor(raw) : null;
}

function decrypt(sealed: string, key: Buffer): string {
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error("Invalid encrypted 2FA secret.");
  const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function sealSecret(plain: string): string {
  const key = nextKey() || primaryKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64")).join(".");
}

export function openSecret(sealed: string): string {
  const primary = primaryKey();
  try {
    return decrypt(sealed, primary);
  } catch (primaryError) {
    const next = nextKey();
    if (!next) throw primaryError;
    return decrypt(sealed, next);
  }
}
