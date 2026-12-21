import type { Prisma, PrismaClient, User as PrismaUser } from '@nestled-template/api/prisma'
import { completeAccountVerification } from '../../shared/account-verification'
import { reactivateUnusedAccount } from './unverified-accounts/unverified-accounts'

type Db = Pick<PrismaClient, '$transaction'>

export type UnprovenAccountClaim = {
  userId: string
  /** The account's primary Email row as it was read: unverified, at `email`. */
  emailId: string
  email: string
  provider: string
  providerUserId: string
}

export type UnprovenAccountClaimOutcome = {
  /** The account after the claim: no password, no second factor, the next auth generation. */
  claimed: PrismaUser
  revokedSessions: number
  revokedApiTokens: number
  removedProviders: number
}

/**
 * The account is not (or no longer) one that never proved an address: its primary Email row was
 * verified, changed or replaced since it was read, an email change is pending, or the account
 * verified an address before. Nothing was written.
 */
export class UnprovenAccountChangedError extends Error {
  constructor() {
    super('The account changed while the sign-in was being completed')
    this.name = 'UnprovenAccountChangedError'
  }
}

/**
 * Hands an account that has never proven any address to the provider user who just proved its
 * primary one.
 *
 * ONLY for such an account, and the transaction checks it rather than trusting the caller:
 * `accountVerifiedAt` is null, no Email row of the account is verified, and the primary row has
 * no pending email change. An established account whose primary address is unverified right now
 * (an email change does that) is never claimed; see OAuthService.signInToExistingAccount.
 *
 * Until now anyone could have set this account up under the address (a password signup with
 * verification off, or an email change to it), so every credential issued before this moment is
 * removed, in one transaction with the link: the password, all sessions (and every token bound
 * to the old auth generation: API, MCP and emulation tokens, 2FA hand-offs), API tokens, an
 * enrolled second factor, other provider links, pending password resets and email changes.
 * Nothing else is touched: the profile, organizations and data stay. The owner signs in with the
 * provider and can set a password through the normal reset flow.
 */
export function claimUnprovenAccount(
  db: Db,
  claim: UnprovenAccountClaim,
): Promise<UnprovenAccountClaimOutcome> {
  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    // User row first, like every other path that verifies or changes the primary address, so
    // they serialize on its lock instead of interleaving.
    const neverVerified = await tx.user.updateMany({
      where: { id: claim.userId, accountVerifiedAt: null },
      data: {
        password: null,
        passwordResetToken: null,
        passwordResetExpires: null,
        failedLoginCount: 0,
        lockedUntil: null,
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: [],
        twoFactorMethod: 'NONE',
        authGeneration: { increment: 1 },
        emailValidated: true,
        validateEmailToken: null,
        validateEmailTokenExpires: null,
        emailVerificationCodeHash: null,
        emailVerificationCodeExpires: null,
        emailVerificationCodeAttempts: 0,
        confirmationCodeHash: null,
        confirmationCodeExpires: null,
        confirmationCodeAttempts: 0,
        keepAccountTokenId: null,
      },
    })
    if (neverVerified.count !== 1) throw new UnprovenAccountChangedError()
    // An account that holds a verified address is somebody's, whatever its primary row says.
    const verifiedAddresses = await tx.email.count({
      where: { userId: claim.userId, verified: true },
    })
    if (verifiedAddresses > 0) throw new UnprovenAccountChangedError()
    // Only while the row is still what was read: this account's unproven primary, at this
    // address, with no email change pending. Anything else (it was verified, changed or replaced
    // meanwhile) rolls back.
    const proven = await tx.email.updateMany({
      where: {
        id: claim.emailId,
        userId: claim.userId,
        primary: true,
        verified: false,
        verifyToken: null,
        email: claim.email,
      },
      data: { verified: true, verifyToken: null, verifyExpires: null },
    })
    if (proven.count !== 1) throw new UnprovenAccountChangedError()
    // Pending verifications of the account's other addresses were started by whoever held it.
    await tx.email.updateMany({
      where: { userId: claim.userId, NOT: { id: claim.emailId } },
      data: { verifyToken: null, verifyExpires: null },
    })
    const sessions = await tx.userSession.updateMany({
      where: { userId: claim.userId, isValid: true },
      data: { isValid: false },
    })
    const apiTokens = await tx.apiToken.updateMany({
      where: { userId: claim.userId, revoked: false },
      data: { revoked: true },
    })
    await tx.mcpOAuthCode.deleteMany({ where: { userId: claim.userId } })
    await tx.mcpOAuthPendingAuthorization.deleteMany({ where: { userId: claim.userId } })
    const providers = await tx.oAuthAccount.deleteMany({ where: { userId: claim.userId } })
    await tx.oAuthAccount.create({
      data: {
        provider: claim.provider,
        providerUserId: claim.providerUserId,
        userId: claim.userId,
      },
    })
    // What every first verification does: accountVerifiedAt, the signup's organization if it
    // was still waiting for one, and an account the unused-account sweep paused is active again.
    await completeAccountVerification(tx, claim.userId)
    await reactivateUnusedAccount(tx, claim.userId)
    const claimed = await tx.user.findUniqueOrThrow({ where: { id: claim.userId } })
    return {
      claimed,
      revokedSessions: sessions.count,
      revokedApiTokens: apiTokens.count,
      removedProviders: providers.count,
    }
  })
}
