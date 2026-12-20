-- Whether a stored file was uploaded for anyone to see. Additive with a default: safe to apply
-- while the previous API serves.
ALTER TABLE "StoredFile" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT false;

-- Files stored before this column: the ones in use as an avatar or a logo, and the ones a provider
-- gave a public URL. LOCAL is left out of the second rule because it recorded a public URL for
-- every file, private ones included.
UPDATE "StoredFile" AS file
SET "isPublic" = true
WHERE (file."publicUrl" IS NOT NULL AND file."provider" <> 'LOCAL')
   OR EXISTS (SELECT 1 FROM "User" WHERE "User"."avatarId" = file."id")
   OR EXISTS (SELECT 1 FROM "Organization" WHERE "Organization"."logoId" = file."id");
