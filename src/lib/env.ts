/**
 * Central environment handling.
 * - In production there are NO secret fallbacks: missing secrets stop the boot.
 * - In development a clearly-labelled insecure secret is allowed for convenience.
 */
export const isProd = () => process.env.NODE_ENV === "production";

export function jwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (s && s.trim().length >= 16 && (!isProd() || s !== "dev-secret-not-for-production")) return s;
  if (isProd()) {
    throw new Error("JWT_SECRET is missing or too short (min 16 chars). Refusing to run in production.");
  }
  return "dev-secret-not-for-production";
}

export const REQUIRED_IN_PROD = ["DATABASE_URL", "JWT_SECRET", "VAULT_ENCRYPTION_KEY", "PAYSTACK_SECRET_KEY"];
const RECOMMENDED = [
  "CORS_ORIGIN",
  "PUBLIC_APP_URL",
  "BREVO_API_KEY",
  "BREVO_SENDER_EMAIL",
  "GOOGLE_CLIENT_ID",
  "R2_BUCKET",
  "TWO_FACTOR_KEY",
];

export const missingRequiredEnv = () => REQUIRED_IN_PROD.filter((k) => !process.env[k]?.trim());

/** Call once at boot, before listen(). Throws in production if anything critical is missing. */
export function validateEnv(): void {
  if (!isProd()) return;
  const missing = missingRequiredEnv();
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
  if (!jwtSecret()) throw new Error("JWT_SECRET invalid");
  const vk = process.env.VAULT_ENCRYPTION_KEY as string;
  const okVault = /^[0-9a-f]{64}$/i.test(vk) || Buffer.from(vk, "base64").length === 32;
  if (!okVault) throw new Error("VAULT_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64).");
  const weak = recommendedMissing();
  if (weak.length) console.warn(`[env] Recommended variables not set: ${weak.join(", ")}`);
  if (!process.env.TWO_FACTOR_KEY) {
    console.warn("[env] TWO_FACTOR_KEY not set; 2FA secrets are sealed with a key derived from JWT_SECRET. Set it before rotating JWT_SECRET.");
  }
}

function recommendedMissing() {
  return RECOMMENDED.filter((k) => !process.env[k]?.trim());
}
