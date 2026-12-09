import { createHash } from 'node:crypto'
import type { ThrottlerStorage } from '@nestjs/throttler'

/** How long the hand-off token between the first factor and the code step lives. */
export const TEMP_2FA_TOKEN_TTL_SECONDS = 5 * 60

/**
 * Codes one pending sign-in (one hand-off token) may try, right or wrong. Past it the pending
 * sign-in is void and the first factor must be passed again.
 */
export const TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN = 5

/**
 * Codes one account may try in TWO_FACTOR_ATTEMPT_WINDOW_MS, across pending sign-ins: passing the
 * first factor again does not buy a fresh run of guesses. Counted per auth generation, like the
 * day's cap below.
 */
export const TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT = 10
export const TWO_FACTOR_ATTEMPT_WINDOW_MS = 15 * 60 * 1000

/**
 * Wrong codes one account may enter in a day. Past it every code, even the right one, is refused
 * until the day's count expires, which bounds a guesser who paces themselves under the window
 * limit. Counted per auth generation, so a password reset (which retires whatever password the
 * guesser holds) gives the owner a clean count.
 */
export const TWO_FACTOR_DAILY_WRONG_LIMIT = 20

const DAY_MS = 24 * 60 * 60 * 1000
const THROTTLER_NAME = 'two-factor'

export type TwoFactorAttempt = 'allowed' | 'pending-login-void' | 'account-limited'

/**
 * Whose attempts are counted. The account limits are kept per `authGeneration` and per
 * `limitsResetAt`, so two things give the account a clean count at once: a password reset (it
 * moves the generation on, and retires the password whoever was guessing held), and an admin's
 * unlockAccount (it stamps User.twoFactorLimitsResetAt).
 */
export type TwoFactorAccount = {
  id: string
  authGeneration: number
  limitsResetAt?: Date | null
}

/**
 * Attempt limits for the second factor (authenticator codes and backup codes alike), kept in the
 * throttler storage the rest of the sign-in limits use: Redis when REDIS_URL is set, so every
 * instance shares them and a deploy does not reset them.
 *
 * Every limit expires by itself; nothing here locks an account for good.
 */
export class TwoFactorAttemptLimiter {
  constructor(private readonly storage: ThrottlerStorage) {}

  /**
   * Counts one code attempt BEFORE the code is checked, so the limits hold however many attempts
   * arrive at once (aliased fields in one GraphQL document, parallel requests). `tempToken` is
   * absent for a signed-in check, which has no pending sign-in to void.
   */
  async countAttempt(account: TwoFactorAccount, tempToken?: string): Promise<TwoFactorAttempt> {
    if (tempToken !== undefined) {
      // The token itself is never a storage key: its hash is.
      const tokenKey = createHash('sha256').update(tempToken).digest('base64url')
      const lifetime = TEMP_2FA_TOKEN_TTL_SECONDS * 1000
      const pending = await this.storage.increment(
        `two-factor-login:${tokenKey}`,
        lifetime,
        TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN,
        lifetime,
        THROTTLER_NAME,
      )
      if (pending.isBlocked) return 'pending-login-void'
    }

    const window = await this.storage.increment(
      `two-factor-account:${this.scope(account)}`,
      TWO_FACTOR_ATTEMPT_WINDOW_MS,
      TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
      TWO_FACTOR_ATTEMPT_WINDOW_MS,
      THROTTLER_NAME,
    )
    if (window.isBlocked) return 'account-limited'

    // The storage has no read, so the day's cap is a separate lock key that countWrongCode blocks:
    // asked with an unreachable limit, increment() only reports a block that already exists.
    const day = await this.storage.increment(
      this.dayKey('lock', account),
      DAY_MS,
      Number.MAX_SAFE_INTEGER,
      DAY_MS,
      THROTTLER_NAME,
    )
    return day.isBlocked ? 'account-limited' : 'allowed'
  }

  /**
   * Counts a wrong code against the day; at the limit, refuses every code until the count expires.
   * Returns true for the one wrong code that reaches the limit, so the caller can tell the
   * account's owner once: whoever is entering codes got past the password first.
   */
  async countWrongCode(account: TwoFactorAccount): Promise<boolean> {
    const { totalHits, timeToExpire } = await this.storage.increment(
      this.dayKey('wrong', account),
      DAY_MS,
      TWO_FACTOR_DAILY_WRONG_LIMIT,
      DAY_MS,
      THROTTLER_NAME,
    )
    if (totalHits < TWO_FACTOR_DAILY_WRONG_LIMIT) return false
    // Until the day's count expires (timeToExpire is in seconds), at least a minute.
    const remaining = Math.max(60_000, (timeToExpire || 0) * 1000)
    await this.storage.increment(
      this.dayKey('lock', account),
      remaining,
      0,
      remaining,
      THROTTLER_NAME,
    )
    return totalHits === TWO_FACTOR_DAILY_WRONG_LIMIT
  }

  private dayKey(kind: 'wrong' | 'lock', account: TwoFactorAccount): string {
    return `two-factor-day-${kind}:${this.scope(account)}`
  }

  private scope(account: TwoFactorAccount): string {
    return `${account.id}:${account.authGeneration}:${account.limitsResetAt?.getTime() ?? 0}`
  }
}
