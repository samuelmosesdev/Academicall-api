# Academicall API: launch notes

## Deploy topology (v1)
- **Run exactly ONE API instance.** SSE realtime (group chat, programme feed) is in-memory (`src/lib/realtime.ts`); extra instances silently miss messages. Scale later with Redis pub/sub.
- Start = `prisma migrate deploy && node dist/server.js`. Institution/curriculum seeding runs 2s after boot, is idempotent, and can be disabled with `AUTO_SEED_INSTITUTIONS=false`.

## Secrets
- Boot now **fails in production** if `DATABASE_URL`, `JWT_SECRET`, `VAULT_ENCRYPTION_KEY`, `PAYSTACK_SECRET_KEY` are missing. No `dev-secret` fallback remains.
- Never change `VAULT_ENCRYPTION_KEY` after users have data. A JWT key change invalidates active sessions. `TWO_FACTOR_KEY` can be rotated without losing authenticator setups by following the dual-key procedure below.
- See `.env.example`.

### Rotate an existing 2FA encryption key

The original API used `JWT_SECRET` (or its legacy fallback) to encrypt authenticator secrets when `TWO_FACTOR_KEY` was unset. Before changing the JWT key on an existing deployment:

1. Set `TWO_FACTOR_KEY` to the exact old 2FA key input (for a deployment that relied on the original code fallback, this is the old JWT key/fallback), and set a new high-entropy `TWO_FACTOR_NEXT_KEY`. Keep both private.
2. Deploy the dual-key code. It continues reading both formats while new authenticator secrets are written with the next key.
3. Run `npm run security:rekey-two-factor` in the service shell. It updates only encrypted authenticator-secret fields and prints counts, never secret material. If it exits nonzero, leave both keys configured and resolve/re-run; do not switch keys.
4. After the command reports all records verified, set `TWO_FACTOR_KEY` to the new key and remove `TWO_FACTOR_NEXT_KEY`. The next deploy/restart drops legacy-key support.

Back up the database and retain a rollback snapshot before running the rekey. JWT rotation requires users to sign in again; vault and Paystack keys are unchanged.

## Paystack
- Webhook URL (dashboard): `https://<api-domain>/api/v1/payments/webhook/paystack`
- Signature is verified against the raw body using `PAYSTACK_SECRET_KEY`.

## CORS / Capacitor
- Built in: `https://academicall.site`, `https://academicall.pages.dev`, `https://localhost` (Capacitor). Add more via `CORS_ORIGIN`.

## Hide unfinished surfaces
- Turn the `readingHub` feature OFF in Admin > Features until Documents is finished (frontend source is needed to remove the "Coming soon" nav entry).
- Leave push disabled (no `FIREBASE_SERVICE_ACCOUNT`) for v1.

## Smoke test
Signup/Google/verify/2FA; courses + material + group message + vault + UTME; aspirant choices; Paystack start > webhook > plan; admin feature flip; `/api/v1/health`.

## Auth cache and environment inventory
User snapshots are cached for 30 seconds. All Prisma User/UserSession mutations invalidate snapshots and session checks, including role/status/capability/password changes, bulk writes and revocations. Caching pauses briefly around writes to avoid transaction-boundary races. Run one API instance for immediate cache invalidation; external database edits require a restart or up to 30 seconds. Never use raw SQL to change auth state in a running instance.

`.env.example` covers runtime options. `FRONTEND_URL` remains a backwards-compatible alias for push links; prefer PUBLIC_APP_URL. R2_ACCOUNT_ID/ACCESS_KEY_ID/SECRET_ACCESS_KEY/BUCKET/PUBLIC_BASE_URL configure S3-compatible uploads. FIREBASE_SERVICE_ACCOUNT is optional FCM only. The historical Firestore migration script separately uses GOOGLE_APPLICATION_CREDENTIALS and requires firebase-admin; it is not part of the API runtime. No Cloudinary credential is needed: legacy attachment hosts must now be explicitly added to ATTACHMENT_ALLOWED_ORIGINS. Existing OG image compatibility for public legacy URLs remains.

Health adds `missingEnv`, an array of required variable names only. Production boot prevents running with those missing. Never expose values in health output.

## Optional Redis realtime
Default remains in-memory with exactly one API instance. Set REDIS_URL to a private Redis endpoint shared by all API instances before scaling. The only added dependency is ioredis. Publish/subscribe transports user/scope events and auth-cache invalidations; group member IDs are resolved from PostgreSQL before publishing, without filtering out remote connections. Sender IDs prevent duplicate local fan-out. Redis failures retain local delivery; remote events are transient and clients must refresh REST history after reconnect. There is no replay guarantee. Existing SSE connections keep their original programme scopes until reconnect. Cache invalidation across instances is best effort; a disconnected instance may keep a snapshot for at most 30 seconds. Keep the initial deployment on one instance and exercise two-instance SSE plus role/session revocation before scaling. Secure Redis with network restrictions/TLS as appropriate; it carries user event data. No broker credentials are logged.

## Push and share preview ownership
Without FIREBASE_SERVICE_ACCOUNT the dispatcher is inert and every registration alias returns `{ok:true,pushReady:false}` before validation/storage. No new broken tokens are saved. Existing tokens are retained for later re-enablement; delivery remains off. Firebase UID is deprecated but retained; JWT/Google auth does not use it.

The Express API is authoritative for share metadata (`/api/v1/og/meta`) and JPEG cards (`/api/v1/og/image/...`). Cloudflare Pages adapters `functions/news/[[path]].js`, `study/[[path]].js`, `og/[[path]].js` use `_shared/og.mjs` to inject/proxy that API. They use VITE_API_URL (an edge configuration value, not a way to rebuild the existing SPA). Optional legacy Firebase Hosting `ogPage.js` does the same using OG_API_URL; use only the adapter matching your host. Both have generic metadata fallbacks and caches; neither owns business data. The Firebase shell origin is fixed to academicall.site unless explicitly overridden for testing, preventing Host-header fetches.

Removed dead Firestore payment/verify/storage functions and class notification triggers from functions/index.js. Set the Paystack webhook to the API, and explicitly retire old deployed Firebase functions in your own deployment workflow: changing this source does not delete remote functions. Historical Firestore import tooling is retained for manual recovery only, not runtime use; firebaseUid data remains intact.

## Vault storage, quotas and restore
PIN + AES-256-GCM remains unchanged; VAULT_MAX_FILE_MB and VAULT_QUOTA_MB must be positive finite MB values. Upload and admin restore serialize per owner using PostgreSQL advisory transaction locks, so concurrent writes cannot race quota checks. Trash still occupies database space even though it does not count against active quota. Plan database/WAL/backup capacity for encrypted bytes plus trash and replicas; monitor growth and retention.

`src/lib/vaultStorage.ts` defines the future encrypted blob-store contract only. No R2 switch or migration is active: all blobs remain inline in PostgreSQL. A later private R2 adapter must keep owner/file AAD, iv/tag and keys, add a nullable object-key column via a NEW migration, copy ciphertext with integrity verification, retain dual-read/rollback support until checked, and use authenticated API reads rather than public bucket URLs. Never rotate the vault encryption key casually.

Run backups with `bash scripts/backup.sh` and DATABASE_URL + BACKUP_DIR. Requires Bash, pg_dump, stat and sort with NUL support; optional curl reporting uses API_URL ending /api/v1 and BACKUP_REPORT_TOKEN. Optional RCLONE_REMOTE copies offsite. Failure exits nonzero; local dumps remain if offsite fails. Keep offsite access private and back up VAULT_ENCRYPTION_KEY/TWO_FACTOR_KEY separately in a secret manager.

Restore only into a new isolated database first: create it with `createdb`, then set PGDATABASE to its connection URL and run `pg_restore --no-owner --no-acl --exit-on-error --dbname="$PGDATABASE" /path/to/backup.dump` (take the URL from a secure environment, never paste real credentials into shared logs). Compare table counts, unlock/download a vault file with the preserved key, run migrate status and smoke tests. Coordinate a write freeze and a rollback snapshot before any user-operated production cutover; this task does not perform one. Never use --clean against production.

## Institution quality and seeding
AUTO_SEED_INSTITUTIONS=false disables background institution/override/curriculum boot seeding. Leave it intentional, preferably seed during a maintenance window before opening traffic. Institution IDs are deterministic with skipDuplicates; curricula use stable catalog keys/versioned upserts and additive links. Overrides are versioned; do not force them casually.

Student/public institution trees hide inferred (`derived`) departments, obvious placeholder names and departments without active programmes; empty faculties disappear. Admin bearer requests get the full tree with private/no-store caching, and the existing admin academic APIs retain all data. Responses add hiddenDepartmentCount; derivedDepartments still describes the underlying source. This intentionally leaves many raw institutions with no selectable departments until curated: beta-launch only verified schools. Existing profiles/data are not deleted or rewritten by the filter.

Run `node scripts/institution-report.cjs` for the bundled curated-vs-raw TSV; `docs/institution-sources.tsv` is the captured report. UofA is bundled curated; the versioned override also curates UniJos (`inst_6f2a967481595077f0be`). Most rows are raw IBASS imports; programmes inferred as departments are not verified academic structures. Live admin edits can differ from bundled data.
