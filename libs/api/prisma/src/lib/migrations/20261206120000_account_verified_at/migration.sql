-- When the account first proved control of an email address. Never cleared by an email change,
-- unlike "emailValidated", which follows the current primary address.
ALTER TABLE "User" ADD COLUMN "accountVerifiedAt" TIMESTAMP(3);

-- A correct password for an account that has not verified its email (REQUIRE_EMAIL_VERIFICATION).
ALTER TYPE "FailureReason" ADD VALUE 'EMAIL_NOT_VERIFIED';

-- The organization a password signup asked for, created when the account first verifies.
ALTER TABLE "User" ADD COLUMN "signupOrganizationName" TEXT;

-- Record the accounts that are verified today as verified. This grants nothing new: it copies the
-- current "emailValidated" state. Accounts that are not verified stay null; the grandfather
-- backfill script (scripts/backfill-verified-accounts.ts) decides which of those to keep working,
-- after an owner reviews its dry run.
UPDATE "User" SET "accountVerifiedAt" = "updatedAt" WHERE "emailValidated" = true;


-- A verified primary address verifies the account, whichever path verified it (the signup link, a
-- confirmed email change, an admin, a provider sign-in, a maintenance write). Set once, never
-- cleared: losing the verified address later does not lock the account out again.
CREATE OR REPLACE FUNCTION "user_account_verified_follows_email"() RETURNS trigger AS $$
BEGIN
  IF NEW."emailValidated" AND NEW."accountVerifiedAt" IS NULL THEN
    NEW."accountVerifiedAt" := (now() AT TIME ZONE 'UTC');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "User_account_verified_follows_email" ON "User";
CREATE TRIGGER "User_account_verified_follows_email"
BEFORE INSERT OR UPDATE OF "emailValidated", "accountVerifiedAt" ON "User"
FOR EACH ROW EXECUTE FUNCTION "user_account_verified_follows_email"();
