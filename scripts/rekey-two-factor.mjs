import "dotenv/config";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const oldRaw = process.env.TWO_FACTOR_KEY;
const newRaw = process.env.TWO_FACTOR_NEXT_KEY;
if (!oldRaw || !newRaw || oldRaw === newRaw) {
  throw new Error("Set distinct TWO_FACTOR_KEY and TWO_FACTOR_NEXT_KEY values before rekeying.");
}

const prisma = new PrismaClient();
const keyFor = (raw) => createHash("sha256").update(`2fa:${raw}`).digest();

function decrypt(sealed, key) {
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error("Invalid encrypted 2FA secret.");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function encrypt(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64")).join(".");
}

async function main() {
  const oldKey = keyFor(oldRaw);
  const newKey = keyFor(newRaw);
  let migrated = 0;
  let current = 0;
  const users = await prisma.user.findMany({
    where: { twoFactorSecret: { not: null } },
    select: { id: true, twoFactorSecret: true },
  });

  for (const user of users) {
    const sealed = user.twoFactorSecret;
    if (!sealed) continue;
    try {
      decrypt(sealed, newKey);
      current += 1;
      continue;
    } catch {
      // Existing records use the original key; authenticate with it before replacing.
    }

    const plaintext = decrypt(sealed, oldKey);
    const updated = await prisma.user.updateMany({
      where: { id: user.id, twoFactorSecret: sealed },
      data: { twoFactorSecret: encrypt(plaintext, newKey) },
    });
    migrated += updated.count;
  }

  const verify = await prisma.user.findMany({
    where: { twoFactorSecret: { not: null } },
    select: { twoFactorSecret: true },
  });
  let invalid = 0;
  for (const user of verify) {
    try {
      decrypt(user.twoFactorSecret, newKey);
    } catch {
      invalid += 1;
    }
  }
  if (invalid) {
    throw new Error(`Rekey verification failed for ${invalid} record(s); keep both keys configured and rerun.`);
  }
  console.log(JSON.stringify({ scanned: users.length, alreadyCurrent: current, migrated, verified: verify.length }));
}

main()
  .catch((error) => {
    console.error("[two-factor-rekey] failed:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
