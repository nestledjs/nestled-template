import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'

/** How long a mailed verification code works. The link in the same email lives longer. */
export const EMAIL_VERIFICATION_CODE_TTL_MINUTES = 15

/**
 * How long the code in the unused-account sweep's notice works. That email is sent by a job at
 * night, not in answer to someone waiting for it, so 15 minutes would expire before it is read.
 */
export const UNUSED_ACCOUNT_NOTICE_CODE_TTL_HOURS = 72

/**
 * Wrong codes allowed per account per day, across codes and resends. Past it every code, even the
 * right one, gets the same generic refusal until the day is over: with 5 tries per code and a new
 * code per resend, this bounds a guesser at 20 of the million codes a day.
 */
export const EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT = 20
export const DAY_MS = 24 * 60 * 60 * 1000

/** Wrong codes allowed against one code before it is thrown away (a new email brings a new one). */
export const EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS = 5

/**
 * Attempts allowed per account (and per address, for the signed-out form) in
 * EMAIL_VERIFICATION_CODE_WINDOW_MS, across codes: a resend does not buy a fresh run of guesses.
 */
export const EMAIL_VERIFICATION_CODE_ACCOUNT_LIMIT = 10
export const EMAIL_VERIFICATION_CODE_WINDOW_MS = 15 * 60 * 1000

const CODE_PATTERN = /^\d{6}$/

// Keeps the hash from ever matching anything else signed with the same secret.
const CODE_PURPOSE = 'nestled-email-verification-code'

/** A uniformly random 6-digit code, leading zeros kept. */
export function generateVerificationCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0')
}

/** The code as typed, without spaces or dashes, when it is six digits; otherwise null. */
export function normalizeVerificationCode(code: string | null | undefined): string | null {
  const digits = (code ?? '').replaceAll(/[\s-]/g, '')
  return CODE_PATTERN.test(digits) ? digits : null
}

/**
 * What is stored for a code: an HMAC (keyed with the server secret) of the code, the account and
 * the address it was mailed to. A stolen row reveals no code, and a code only verifies the account
 * and the primary address it was issued for: after an email change it no longer matches.
 */
export function hashVerificationCode(
  secret: string,
  userId: string,
  email: string,
  code: string,
  purpose: string = CODE_PURPOSE,
): string {
  return createHmac('sha256', secret)
    .update(`${purpose}:${userId}:${email}:${code}`)
    .digest('base64url')
}

/**
 * The purpose of the code that confirms a sensitive account change for an account with no
 * password (see AuthService.requestAccountConfirmationCode). It is stored where the verification
 * code is, so the two replace each other, but hashed for its own purpose and stored with a tag
 * (see hashAccountConfirmationCode): a verification code never confirms a change, and a
 * confirmation code never verifies an address.
 */
export const ACCOUNT_CONFIRMATION_CODE_PURPOSE = 'nestled-account-confirmation-code'

// A verification code's stored form is bare base64url, which has no ':', so it never starts so.
const ACCOUNT_CONFIRMATION_STORED_PREFIX = 'account-confirmation:'

/**
 * The stored form of a confirmation code: tagged, so each redemption path can tell which kind of
 * code the account holds and leave the other kind alone. A wrong guess at the public
 * verification form must not count against (and so use up) a stored confirmation code, nor the
 * other way round.
 */
export function hashAccountConfirmationCode(
  secret: string,
  userId: string,
  email: string,
  code: string,
): string {
  return (
    ACCOUNT_CONFIRMATION_STORED_PREFIX +
    hashVerificationCode(secret, userId, email, code, ACCOUNT_CONFIRMATION_CODE_PURPOSE)
  )
}

/** Whether a stored code hash is a confirmation code's (see hashAccountConfirmationCode). */
export function isAccountConfirmationCodeHash(stored: string | null | undefined): boolean {
  return !!stored && stored.startsWith(ACCOUNT_CONFIRMATION_STORED_PREFIX)
}

/** Constant-time comparison of two stored-form hashes. */
export function verificationCodeHashesMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function verificationCodeExpiry(
  now: Date = new Date(),
  ttlMinutes: number = EMAIL_VERIFICATION_CODE_TTL_MINUTES,
): Date {
  return new Date(now.getTime() + ttlMinutes * 60 * 1000)
}
