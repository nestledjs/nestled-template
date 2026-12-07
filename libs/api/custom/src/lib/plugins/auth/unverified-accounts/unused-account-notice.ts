import type { Prisma, PrismaClient } from '@nestled-template/api/prisma'
import {
  UNUSED_ACCOUNT_NOTICE_CODE_TTL_HOURS,
  generateVerificationCode,
  hashVerificationCode,
  verificationCodeExpiry,
} from '../email-verification-code'
import { generateToken, normalizeEmail } from '../auth.helper'

/**
 * The unused-account notice and the guarded write it shares with every verification email. Takes
 * its collaborators as arguments, so the API (AuthService) and the operator script
 * (scripts/cleanup-unverified-accounts.ts --apply) send exactly the same notice.
 */

type Db = Pick<PrismaClient, '$transaction' | 'user'>

/** The audience of the signed "keep my account" link, so it never verifies as anything else. */
export const KEEP_ACCOUNT_AUDIENCE = 'nestled-keep-account'

/**
 * Rolls back a write whose target stopped being the primary address. Thrown inside the interactive
 * transaction because throwing is the only way to abort one.
 */
export class StaleVerificationAddressError extends Error {}

/** The stored form of a fresh code for `userId` at `email`: its HMAC, expiry and no attempts. */
export function verificationCodeFields(
  secret: string,
  userId: string,
  email: string,
  code: string,
  ttlMinutes?: number,
): Pick<
  Prisma.UserUpdateInput,
  'emailVerificationCodeHash' | 'emailVerificationCodeExpires' | 'emailVerificationCodeAttempts'
> {
  return {
    emailVerificationCodeHash: hashVerificationCode(secret, userId, email, code),
    emailVerificationCodeExpires: verificationCodeExpiry(new Date(), ttlMinutes),
    emailVerificationCodeAttempts: 0,
  }
}

/**
 * Store `data` (a token, a code, a keep link's id) and assert `email` is the primary address in ONE
 * transaction, User row first. changeEmail() takes the same User row lock before it rewrites the
 * primary, so the two serialize: either this lands before the change (and the change clears it),
 * or this sees the new primary and rolls back. A check made outside the transaction could be stale
 * by the time the write lands. Returns false, writing nothing, when the address is not primary.
 */
export async function storeForPrimary(
  db: Db,
  userId: string,
  email: string,
  data: Prisma.UserUpdateInput,
): Promise<boolean> {
  try {
    await db.$transaction(async tx => {
      await tx.user.update({ where: { id: userId }, data })
      const primary = await tx.email.findFirst({ where: { userId, primary: true } })
      if (!primary?.email || normalizeEmail(primary.email) !== email) {
        throw new StaleVerificationAddressError()
      }
    })
    return true
  } catch (error) {
    if (error instanceof StaleVerificationAddressError) {
      return false
    }
    throw error
  }
}

export type UnusedAccountNoticeDeps = {
  db: Db
  /** Signs the keep link (JwtService, keyed with JWT_SECRET). */
  signer: { sign(payload: object, options: { audience: string; expiresIn: number }): string }
  mailer: {
    sendTemplate(
      to: string,
      template: { templateId: string; variables: Record<string, unknown> },
    ): Promise<unknown>
  }
  /** JWT_SECRET: keys the code's HMAC. */
  secret: string
  siteUrl: string
  appName: string
}

/**
 * Mails the unused-account sweep's notice to an account it has just deactivated: "we deactivate
 * unused accounts, click to keep yours", with the date it will be deleted, a signed single-use
 * "keep my account" link (AuthService.keepAccount) and a fresh 6-digit code. Returns false, sending
 * nothing, when the account has no primary address or it changed meanwhile; a delivery failure
 * throws. Either way the sweep undoes the deactivation.
 */
export async function mailUnusedAccountNotice(
  deps: UnusedAccountNoticeDeps,
  userId: string,
  deleteOn: Date,
): Promise<boolean> {
  const account = await deps.db.user.findUnique({
    where: { id: userId },
    include: { emails: true },
  })
  const primary = account?.emails.find(entry => entry.primary)?.email
  if (!account || !primary) return false
  const email = normalizeEmail(primary)

  // The link's id: stored, and spent by the first click. A later notice replaces it.
  const nonce = generateToken()
  const code = generateVerificationCode()
  const stored = await storeForPrimary(deps.db, userId, email, {
    keepAccountTokenId: nonce,
    ...verificationCodeFields(
      deps.secret,
      userId,
      email,
      code,
      UNUSED_ACCOUNT_NOTICE_CODE_TTL_HOURS * 60,
    ),
  })
  if (!stored) return false

  // Signed for its own audience (never a session: JwtStrategy refuses any token with an audience),
  // and valid until the account would be deleted.
  const expiresIn = Math.max(60, Math.ceil((deleteOn.getTime() - Date.now()) / 1000))
  const token = deps.signer.sign(
    { userId, email, nonce },
    { audience: KEEP_ACCOUNT_AUDIENCE, expiresIn },
  )
  await deps.mailer.sendTemplate(email, {
    templateId: 'unused-account-notice',
    variables: {
      userName: account.firstName || 'there',
      appName: deps.appName,
      keepAccountUrl: `${deps.siteUrl}/verify-email?type=keep&token=${encodeURIComponent(token)}`,
      deletionDate: deleteOn.toISOString().slice(0, 10),
      verificationCode: code,
      codeExpirationHours: UNUSED_ACCOUNT_NOTICE_CODE_TTL_HOURS,
    },
  })
  return true
}
