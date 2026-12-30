-- Retain effective permissions for existing beta staff before applying the new
-- narrower Support defaults to newly created accounts.
UPDATE users SET permissions='["users.view","documents.review","documents.manage","courses.manage","cbt.manage","utme.manage","announcements.publish","feeds.moderate","moderation.manage","tests.manage","requests.review"]'::jsonb
WHERE role='agent' AND permissions IS NULL;
-- Rename enum values rather than deleting users. Existing permissions and IDs survive.
ALTER TYPE "Role" RENAME VALUE 'alphaAgent' TO 'manager';
ALTER TYPE "Role" RENAME VALUE 'agent' TO 'support';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'editor';
ALTER TABLE "users" RENAME COLUMN "agentDomain" TO "staffDomain";
-- Preserve imported staff profiles and metadata under their new name.
ALTER TABLE IF EXISTS "agents" RENAME TO "staff_profiles";
