-- When an admin last cleared the account's second-factor attempt limits (unlockAccount). The limits
-- are kept in the rate-limit store under keys that include this value, so stamping it gives the
-- account clean counts. Additive and nullable: safe to apply while the previous API serves.
ALTER TABLE "User" ADD COLUMN "twoFactorLimitsResetAt" TIMESTAMP(3);
