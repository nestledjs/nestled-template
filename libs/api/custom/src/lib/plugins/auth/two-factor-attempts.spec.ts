import { ThrottlerStorageService } from '@nestjs/throttler'
import {
  TEMP_2FA_TOKEN_TTL_SECONDS,
  TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
  TWO_FACTOR_ATTEMPT_WINDOW_MS,
  TWO_FACTOR_DAILY_WRONG_LIMIT,
  TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN,
  TwoFactorAttemptLimiter,
} from './two-factor-attempts'

describe('TwoFactorAttemptLimiter', () => {
  let storage: ThrottlerStorageService
  let limiter: TwoFactorAttemptLimiter
  const account = { id: 'user-1', authGeneration: 0 }

  beforeEach(() => {
    jest.useFakeTimers()
    storage = new ThrottlerStorageService()
    limiter = new TwoFactorAttemptLimiter(storage)
  })

  afterEach(() => {
    storage.onApplicationShutdown()
    jest.useRealTimers()
  })

  async function attempts(count: number, token?: string, who = account) {
    const results: string[] = []
    for (let index = 0; index < count; index++) results.push(await limiter.countAttempt(who, token))
    return results
  }

  it('voids a pending sign-in after its attempts, and leaves another pending sign-in alone', async () => {
    const results = await attempts(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN + 2, 'token-a')

    expect(results.slice(0, TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)).toEqual(
      new Array(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN).fill('allowed'),
    )
    expect(results.slice(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)).toEqual([
      'pending-login-void',
      'pending-login-void',
    ])
    expect(await limiter.countAttempt(account, 'token-b')).toBe('allowed')
  })

  it('counts attempts that arrive at once one by one', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, () => limiter.countAttempt(account, 'token-a')),
    )

    expect(results.filter(result => result === 'allowed')).toHaveLength(
      TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN,
    )
  })

  it('limits the account across pending sign-ins: a new sign-in buys no fresh run', async () => {
    const allowed: string[] = []
    for (let login = 0; login < 4; login++) {
      allowed.push(...(await attempts(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN, `token-${login}`)))
    }

    expect(allowed.filter(result => result === 'allowed')).toHaveLength(
      TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
    )
    expect(allowed[TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT]).toBe('account-limited')
    // Another account is not affected.
    expect(await limiter.countAttempt({ id: 'user-2', authGeneration: 0 }, 'token-x')).toBe(
      'allowed',
    )
  })

  it('limits a signed-in check, which has no pending sign-in, by the account alone', async () => {
    const results = await attempts(TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT + 1)

    expect(results.filter(result => result === 'allowed')).toHaveLength(
      TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
    )
    expect(results[TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT]).toBe('account-limited')
  })

  it('lets the account try again once the window has passed', async () => {
    await attempts(TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT + 1)
    expect(await limiter.countAttempt(account)).toBe('account-limited')

    jest.advanceTimersByTime(TWO_FACTOR_ATTEMPT_WINDOW_MS + 1000)

    expect(await limiter.countAttempt(account, 'token-later')).toBe('allowed')
  })

  it('refuses every code for the rest of the day after the daily wrong codes, then expires', async () => {
    for (let index = 0; index < TWO_FACTOR_DAILY_WRONG_LIMIT - 1; index++) {
      await limiter.countWrongCode(account)
    }
    expect(await limiter.countAttempt(account)).toBe('allowed')

    await limiter.countWrongCode(account)

    expect(await limiter.countAttempt(account)).toBe('account-limited')
    // Not lifted by the shorter window passing, nor by a new pending sign-in.
    jest.advanceTimersByTime(TWO_FACTOR_ATTEMPT_WINDOW_MS + 1000)
    expect(await limiter.countAttempt(account, 'token-new')).toBe('account-limited')
    // A new auth generation (a password reset) starts a clean count for the owner.
    expect(await limiter.countAttempt({ id: account.id, authGeneration: 1 })).toBe('allowed')

    // And it is not permanent.
    jest.advanceTimersByTime(24 * 60 * 60 * 1000 + 1000)
    expect(await limiter.countAttempt(account, 'token-next-day')).toBe('allowed')
  })

  it('keeps the hand-off token out of the storage keys', async () => {
    const increment = jest.spyOn(storage, 'increment')

    await limiter.countAttempt(account, 'secret-hand-off-token')

    const keys = increment.mock.calls.map(call => call[0])
    expect(keys.join(' ')).not.toContain('secret-hand-off-token')
    expect(keys[0]).toMatch(/^two-factor-login:[\w-]{43}$/)
    // The per-token count lives as long as the token can.
    expect(increment.mock.calls[0][1]).toBe(TEMP_2FA_TOKEN_TTL_SECONDS * 1000)
  })
})
