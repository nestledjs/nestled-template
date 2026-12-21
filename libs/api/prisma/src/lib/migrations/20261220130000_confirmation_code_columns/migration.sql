-- The code that confirms an account change gets its own columns, so a verification email no longer
-- replaces it. Additive. A confirmation code pending during the deploy has to be requested again.
ALTER TABLE "User" ADD COLUMN "confirmationCodeHash" TEXT;
ALTER TABLE "User" ADD COLUMN "confirmationCodeExpires" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "confirmationCodeAttempts" INTEGER NOT NULL DEFAULT 0;
