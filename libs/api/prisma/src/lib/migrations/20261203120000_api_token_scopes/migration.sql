-- Scopes beyond the owner's normal access, set only on tokens minted by mintAdminDataToken. Additive:
-- every existing token gets an empty list and keeps working exactly as before.
ALTER TABLE "ApiToken" ADD COLUMN "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[];
