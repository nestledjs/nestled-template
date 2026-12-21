-- The local /uploads route looks a public file up by provider and key on every unsigned request.
-- The composite index also serves the queries the provider-only index did.
DROP INDEX IF EXISTS "StoredFile_provider_idx";

CREATE INDEX "StoredFile_provider_providerFileId_idx" ON "StoredFile"("provider", "providerFileId");
