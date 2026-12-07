-- The 6-digit email verification code, stored as an HMAC (never the code), with its expiry and the
-- count of wrong attempts against it.
ALTER TABLE "User" ADD COLUMN "emailVerificationCodeHash" TEXT;
ALTER TABLE "User" ADD COLUMN "emailVerificationCodeExpires" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "emailVerificationCodeAttempts" INTEGER NOT NULL DEFAULT 0;

-- When the unused-account sweep deactivated the account (and mailed its "keep my account" link),
-- and the id of that link while it is unused.
ALTER TABLE "User" ADD COLUMN "unusedAccountDeactivatedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "keepAccountTokenId" TEXT;
