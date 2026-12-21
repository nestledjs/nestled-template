import { HttpException, Logger } from '@nestjs/common'
import { ThrottlerException, ThrottlerStorageService } from '@nestjs/throttler'
import { AuthService } from './auth.service'
import { validatePassword } from './auth.helper'
import { SignupFormTrapService } from './signup-protection/signup-form-trap.service'
import {
  TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT,
  TWO_FACTOR_DAILY_WRONG_LIMIT,
  TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN,
} from './two-factor-attempts'
import {
  EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT,
  EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS,
} from './email-verification-code'

jest.mock('./auth.helper', () => ({
  ...jest.requireActual('./auth.helper'),
  hashPassword: jest.fn(() => 'new-hash'),
  validatePassword: jest.fn(),
  generateToken: jest.fn(() => 'verify-token'),
}))
jest.mock('./twofa.helper', () => ({
  ...jest.requireActual('./twofa.helper'),
  decryptSecret: jest.fn().mockReturnValue('decrypted-secret'),
  verify2FACode: jest.fn(),
}))

const verify2FACode = jest.requireMock('./twofa.helper').verify2FACode as jest.Mock
const passwordMatches = validatePassword as jest.Mock

const RIGHT_CODE = '123456'
const RIGHT_PASSWORD = 'CorrectPassword123!'
const ACCOUNT_CONFIRMATION_LIMIT = 10

/**
 * The second factor at sign-in, and the confirmation a signed-in account gives before a change to
 * its address, password or two-factor settings: both through AuthService with the real throttler
 * storage, over one in-memory User row.
 */
describe('AuthService sensitive actions', () => {
  let service: AuthService
  let storage: ThrottlerStorageService
  let row: Record<string, any>
  let data: any
  let mailer: { sendTemplate: jest.Mock }
  let securityEvents: Record<string, jest.Mock>
  let sessions: { createSession: jest.Mock; invalidateAllUserSessions: jest.Mock }
  let jwt: { sign: jest.Mock; verify: jest.Mock }

  /** Whether `value` satisfies one Prisma-style field condition of the kinds these paths use. */
  function fieldMatches(value: any, condition: any): boolean {
    if (condition === null || typeof condition !== 'object' || condition instanceof Date) {
      return value === condition
    }
    if ('gt' in condition) return value !== null && value > condition.gt
    if ('lt' in condition) return value < condition.lt
    if ('gte' in condition) return value >= condition.gte
    throw new Error(`unsupported condition ${JSON.stringify(condition)}`)
  }

  function applyUpdate(update: Record<string, any>) {
    for (const [field, value] of Object.entries(update)) {
      row[field] =
        value && typeof value === 'object' && 'increment' in value
          ? row[field] + value.increment
          : value
    }
  }

  beforeEach(() => {
    row = {
      id: 'user-1',
      firstName: 'Pat',
      password: 'stored-hash',
      isActive: true,
      authGeneration: 0,
      twoFactorEnabled: true,
      twoFactorSecret: 'encrypted-secret',
      twoFactorRecoveryCodes: [],
      emailVerificationCodeHash: null,
      emailVerificationCodeExpires: null,
      emailVerificationCodeAttempts: 0,
      confirmationCodeHash: null,
      confirmationCodeExpires: null,
      confirmationCodeAttempts: 0,
      emails: [{ id: 'email-1', email: 'owner@example.com', primary: true, verified: true }],
    }
    data = {
      user: {
        findUnique: jest.fn(async () => row),
        update: jest.fn(async ({ data: update }: any) => {
          applyUpdate(update)
          return row
        }),
        updateMany: jest.fn(async ({ where, data: update }: any) => {
          const matches = Object.entries(where).every(([field, condition]) =>
            fieldMatches(row[field], condition),
          )
          if (matches) applyUpdate(update)
          return { count: matches ? 1 : 0 }
        }),
      },
      email: {
        findFirst: jest.fn(async () => row['emails'][0]),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      passwordHistory: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn() },
      loginAttempt: { create: jest.fn().mockResolvedValue({}) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      userSession: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(async (arg: any) =>
        typeof arg === 'function' ? arg(data) : Promise.all(arg),
      ),
    }
    const settings: Record<string, unknown> = {
      siteUrl: 'http://localhost:4200',
      'app.name': 'Test App',
      JWT_SECRET: 'test-secret',
      'twoFactor.encryptionKey': 'key',
    }
    const config = { get: jest.fn((key: string) => settings[key]) } as any
    mailer = { sendTemplate: jest.fn().mockResolvedValue(undefined) }
    securityEvents = {
      logEvent: jest.fn(),
      logTwoFactorCodeRejected: jest.fn(),
      logEmailChanged: jest.fn(),
      log2FAEnabled: jest.fn(),
      log2FADisabled: jest.fn(),
      logPasswordChanged: jest.fn(),
      logAccountUnlocked: jest.fn(),
    }
    sessions = {
      createSession: jest.fn().mockResolvedValue('session-1'),
      invalidateAllUserSessions: jest.fn().mockResolvedValue(0),
    }
    jwt = {
      sign: jest.fn().mockReturnValue('session-jwt'),
      // Each hand-off token names the same account; the token string is what is counted.
      verify: jest.fn().mockReturnValue({ userId: 'user-1', temp2FA: true, authGeneration: 0 }),
    }
    storage = new ThrottlerStorageService()
    service = new AuthService(
      data,
      jwt as any,
      mailer as any,
      config,
      securityEvents as any,
      sessions as any,
      { assertValid: jest.fn(), enabled: false } as any,
      { assertUsableForSignup: jest.fn() } as any,
      {} as any,
      new SignupFormTrapService(config),
      storage,
    )
    jest.spyOn(service as any, 'addBruteForceDelay').mockResolvedValue(undefined)
    verify2FACode.mockReset().mockImplementation((_secret, code) => code === RIGHT_CODE)
    passwordMatches.mockReset().mockImplementation(password => password === RIGHT_PASSWORD)
  })

  afterEach(() => storage.onApplicationShutdown())

  /** How the promise ended: 'ok', or the error's GraphQL code or message. */
  async function outcome(promise: Promise<unknown>): Promise<string> {
    try {
      await promise
      return 'ok'
    } catch (error) {
      if (error instanceof ThrottlerException) return 'throttled'
      const response = error instanceof HttpException ? error.getResponse() : undefined
      const code = typeof response === 'object' ? (response as { code?: string }).code : undefined
      return code ?? (error as Error).message
    }
  }

  describe('second factor at sign-in', () => {
    const complete = (token: string, code: string) =>
      outcome(service.complete2FALogin(token, code, {} as any))

    it('voids the pending sign-in after its wrong codes: the right code no longer completes it', async () => {
      for (let index = 0; index < TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN; index++) {
        expect(await complete('token-a', '000000')).toBe('Invalid 2FA code. Please try again.')
      }

      expect(await complete('token-a', RIGHT_CODE)).toBe('TWO_FACTOR_ATTEMPTS_EXCEEDED')
      // Refused without the code being looked at, and without a session.
      expect(verify2FACode).toHaveBeenCalledTimes(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)
      expect(sessions.createSession).not.toHaveBeenCalled()
      expect(securityEvents['logTwoFactorCodeRejected']).toHaveBeenLastCalledWith(
        'user-1',
        expect.objectContaining({ metadata: { reason: 'pending-login-void' } }),
      )
      // The account is not locked: a new sign-in works.
      expect(await complete('token-b', RIGHT_CODE)).toBe('ok')
    })

    it('counts every attempt of one request, however many arrive together', async () => {
      // What aliased fields in one GraphQL document amount to: resolver calls in the same tick.
      const guesses = Array.from({ length: 40 }, (_, index) => String(index).padStart(6, '0'))

      const results = await Promise.all(guesses.map(code => complete('token-a', code)))

      expect(verify2FACode).toHaveBeenCalledTimes(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)
      expect(results.filter(result => result === 'TWO_FACTOR_ATTEMPTS_EXCEEDED')).toHaveLength(
        guesses.length - TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN,
      )
    })

    it('gives backup codes the same limit', async () => {
      const backupCode = 'ABCD-EFGH'
      for (let index = 0; index < TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN; index++) {
        await complete('token-a', `WRONG-${index}`)
      }
      expect(data.$executeRaw).toHaveBeenCalledTimes(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)
      // The code is on the account now, but the pending sign-in is spent.
      data.$executeRaw.mockResolvedValue(1)

      expect(await complete('token-a', backupCode)).toBe('TWO_FACTOR_ATTEMPTS_EXCEEDED')
      expect(data.$executeRaw).toHaveBeenCalledTimes(TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN)
      expect(await complete('token-b', backupCode)).toBe('ok')
    })

    it('limits the account across sign-ins: passing the first factor again buys no new guesses', async () => {
      let checked = 0
      for (let login = 0; checked < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; login++) {
        for (let index = 0; index < TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN; index++, checked++) {
          await complete(`token-${login}`, '000000')
        }
      }
      verify2FACode.mockClear()

      expect(await complete('token-fresh', RIGHT_CODE)).toBe(
        'Too many incorrect codes for this account. Please wait a while and try again.',
      )
      expect(verify2FACode).not.toHaveBeenCalled()
      expect(sessions.createSession).not.toHaveBeenCalled()
    })

    it('stops checking codes for the day after the daily wrong codes', async () => {
      const limiter = (service as any).twoFactorAttempts
      for (let index = 0; index < TWO_FACTOR_DAILY_WRONG_LIMIT - 1; index++) {
        await limiter.countWrongCode({ id: 'user-1', authGeneration: 0 })
      }

      // The wrong code that reaches the day's limit...
      expect(await complete('token-a', '000000')).toBe('Invalid 2FA code. Please try again.')
      // ...after which even the right code, in a new pending sign-in, is not checked.
      verify2FACode.mockClear()
      expect(await complete('token-b', RIGHT_CODE)).toBe(
        'Too many incorrect codes for this account. Please wait a while and try again.',
      )
      expect(verify2FACode).not.toHaveBeenCalled()
    })

    describe('when no configured key reads the stored secret', () => {
      const decryptSecret = jest.requireMock('./twofa.helper').decryptSecret as jest.Mock
      let logged: jest.SpyInstance

      beforeEach(() => {
        decryptSecret.mockImplementation(() => {
          throw new Error('bad decrypt')
        })
        logged = jest.spyOn(Logger, 'error').mockImplementation(() => undefined)
      })

      afterEach(() => {
        decryptSecret.mockReset().mockReturnValue('decrypted-secret')
        logged.mockRestore()
      })

      it('answers like a wrong code, and says why in the server log only', async () => {
        expect(await complete('token-a', RIGHT_CODE)).toBe('Invalid 2FA code. Please try again.')

        expect(logged).toHaveBeenCalledTimes(1)
        expect(logged.mock.calls[0][0]).toContain('cannot be read with any configured key')
        expect(logged.mock.calls[0][0]).not.toContain('encrypted-secret')
      })

      it('does not count toward the daily lock, and does not tell the owner their password is known', async () => {
        const limiter = (service as any).twoFactorAttempts
        for (let index = 0; index < TWO_FACTOR_DAILY_WRONG_LIMIT - 1; index++) {
          await limiter.countWrongCode({ id: 'user-1', authGeneration: 0 })
        }
        const countWrongCode = jest.spyOn(limiter, 'countWrongCode')

        // Would be the code that trips the day's lock, were it counted as wrong.
        await complete('token-a', RIGHT_CODE)

        expect(countWrongCode).not.toHaveBeenCalled()
        expect(mailer.sendTemplate).not.toHaveBeenCalled()
        expect(securityEvents['logTwoFactorCodeRejected']).not.toHaveBeenCalled()
      })

      it('still holds the attempt limits', async () => {
        for (let index = 0; index < TWO_FACTOR_MAX_ATTEMPTS_PER_LOGIN; index++) {
          await complete('token-a', RIGHT_CODE)
        }

        expect(await complete('token-a', RIGHT_CODE)).toBe('TWO_FACTOR_ATTEMPTS_EXCEEDED')
      })
    })

    it('does not count a right code against the day', async () => {
      for (let index = 0; index < 3; index++) {
        expect(await complete(`token-${index}`, RIGHT_CODE)).toBe('ok')
      }
      const increment = jest.spyOn(storage, 'increment')
      await complete('token-last', RIGHT_CODE)

      expect(increment.mock.calls.map(call => call[0]).join(' ')).not.toContain('day-wrong')
    })

    describe('when someone who knows the password locks code entry for the day', () => {
      const limiter = () => (service as any).twoFactorAttempts
      const account = () => ({
        id: 'user-1',
        authGeneration: row['authGeneration'],
        limitsResetAt: row['twoFactorLimitsResetAt'] ?? null,
      })

      /** Leaves the account one wrong code short of the day's limit. */
      async function almostLocked() {
        for (let index = 0; index < TWO_FACTOR_DAILY_WRONG_LIMIT - 1; index++) {
          await limiter().countWrongCode(account())
        }
      }

      const notices = () =>
        mailer.sendTemplate.mock.calls.filter(
          ([, message]) => message.templateId === 'account-security-notice',
        )

      it('tells the owner once, by email, that someone has their password', async () => {
        await almostLocked()
        expect(notices()).toHaveLength(0)

        await complete('token-a', '000000')

        expect(notices()).toHaveLength(1)
        const [to, message] = notices()[0]
        expect(to).toBe('owner@example.com')
        expect(message.variables.noticeTitle).toMatch(/locked for today/)
        expect(message.variables.noticeBody).toMatch(/knows your password/)
        expect(message.variables.noticeBody).toMatch(/Forgot your password/)

        // Refused attempts after the lock send nothing more.
        await complete('token-b', '000000')
        await complete('token-c', RIGHT_CODE)
        expect(notices()).toHaveLength(1)
      })

      it('still refuses the code when the notice cannot be mailed', async () => {
        await almostLocked()
        mailer.sendTemplate.mockRejectedValue(new Error('smtp down'))

        expect(await complete('token-a', '000000')).toBe('Invalid 2FA code. Please try again.')
        expect(await complete('token-b', RIGHT_CODE)).toMatch(/Too many incorrect codes/)
      })

      it('is lifted by a password reset: the new auth generation starts clean counts', async () => {
        await almostLocked()
        await complete('token-a', '000000')
        expect(await complete('token-b', RIGHT_CODE)).toMatch(/Too many incorrect codes/)

        // What resetPassword does to the account.
        row['authGeneration'] = 1
        jwt.verify.mockReturnValue({ userId: 'user-1', temp2FA: true, authGeneration: 1 })

        expect(await complete('token-after-reset', RIGHT_CODE)).toBe('ok')
      })

      it('is lifted by an admin unlock', async () => {
        await almostLocked()
        await complete('token-a', '000000')
        expect(await complete('token-b', RIGHT_CODE)).toMatch(/Too many incorrect codes/)

        await service.unlockAccount('user-1')

        expect(row['twoFactorLimitsResetAt']).toBeInstanceOf(Date)
        expect(await complete('token-after-unlock', RIGHT_CODE)).toBe('ok')
      })
    })

    it('counts the 15-minute account limit per auth generation, so a password reset clears it', async () => {
      for (let index = 0; index < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; index++) {
        await outcome(service.verify2FALogin('user-1', '000000'))
      }
      expect(await outcome(service.verify2FALogin('user-1', RIGHT_CODE))).toMatch(
        /Too many incorrect codes/,
      )

      row['authGeneration'] = 1

      expect(await outcome(service.verify2FALogin('user-1', RIGHT_CODE))).toBe('ok')
    })

    it('clears the 15-minute account limit on an admin unlock', async () => {
      for (let index = 0; index < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT; index++) {
        await outcome(service.verify2FALogin('user-1', '000000'))
      }
      expect(await outcome(service.verify2FALogin('user-1', RIGHT_CODE))).toMatch(
        /Too many incorrect codes/,
      )

      await service.unlockAccount('user-1')

      expect(await outcome(service.verify2FALogin('user-1', RIGHT_CODE))).toBe('ok')
    })

    it('limits the signed-in code check as well', async () => {
      const results: string[] = []
      for (let index = 0; index < TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT + 1; index++) {
        results.push(await outcome(service.verify2FALogin('user-1', '000000')))
      }

      expect(results.slice(0, TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT)).toEqual(
        new Array(TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT).fill('ok'),
      )
      expect(results[TWO_FACTOR_ACCOUNT_ATTEMPT_LIMIT]).toMatch(/Too many incorrect codes/)
    })
  })

  describe('confirming a sensitive change', () => {
    /** The four changes, each with whatever confirmation it is given. */
    const changes: Array<
      [string, (confirmation: { currentPassword?: string; emailCode?: string }) => Promise<unknown>]
    > = [
      [
        'changeEmail',
        confirmation => service.changeEmail('user-1', 'new@example.com', {} as any, confirmation),
      ],
      [
        'enable2FA',
        confirmation => {
          row['twoFactorEnabled'] = false
          return service.enable2FA('user-1', RIGHT_CODE, {} as any, confirmation)
        },
      ],
      [
        'disable2FA',
        confirmation =>
          service.disable2FA(
            'user-1',
            { password: confirmation.currentPassword, emailCode: confirmation.emailCode } as any,
            {} as any,
          ),
      ],
      [
        // What AccountConfirmationGuard runs before linking or unlinking a provider, issuing or
        // rotating an API token, deleting the account and transferring an organization.
        'confirmAccountAction',
        confirmation => service.confirmAccountAction('user-1', confirmation),
      ],
    ]

    /** What the change would have written had it gone through. */
    function expectNothingChanged() {
      expect(data.email.update).not.toHaveBeenCalled()
      expect(data.user.update).not.toHaveBeenCalled()
      expect(securityEvents['logEmailChanged']).not.toHaveBeenCalled()
      expect(securityEvents['log2FAEnabled']).not.toHaveBeenCalled()
      expect(securityEvents['log2FADisabled']).not.toHaveBeenCalled()
    }

    describe.each(changes)('%s on an account with a password', (name, change) => {
      it('is refused without the current password', async () => {
        expect(await outcome(change({}))).toBe('REAUTHENTICATION_REQUIRED')
        expectNothingChanged()
      })

      it('is refused with a wrong password', async () => {
        expect(await outcome(change({ currentPassword: 'guess' }))).toBe(
          name === 'disable2FA' ? 'Invalid password' : 'Current password is incorrect',
        )
        expectNothingChanged()
      })

      it('is not confirmed by an emailed code: the password is what confirms it', async () => {
        expect(await outcome(change({ emailCode: '123456' }))).toBe('REAUTHENTICATION_REQUIRED')
        expectNothingChanged()
      })

      it('goes through with the current password', async () => {
        expect(await outcome(change({ currentPassword: RIGHT_PASSWORD }))).toBe('ok')
      })

      it('stops checking passwords after the attempts allowed, the right one included', async () => {
        for (let index = 0; index < ACCOUNT_CONFIRMATION_LIMIT; index++) {
          await outcome(change({ currentPassword: `guess-${index}` }))
        }
        passwordMatches.mockClear()

        expect(await outcome(change({ currentPassword: RIGHT_PASSWORD }))).toBe('throttled')
        expect(passwordMatches).not.toHaveBeenCalled()
        expectNothingChanged()
      })
    })

    it('shares one limit between the changes, and with changePassword', async () => {
      const guess = { currentPassword: 'guess' }
      // changeEmail and disable2FA in turn (enable2FA would first turn two-factor off).
      for (let index = 0; index < ACCOUNT_CONFIRMATION_LIMIT; index++) {
        await outcome(changes[index % 2 === 0 ? 0 : 2][1](guess))
      }

      expect(
        await outcome(
          service.changePassword(
            'user-1',
            { currentPassword: RIGHT_PASSWORD, newPassword: 'AnotherPassword123!' } as any,
            {} as any,
          ),
        ),
      ).toBe('throttled')
      // Another account has its own count.
      row['id'] = 'user-2'
      expect(await outcome(changes[0][1]({ currentPassword: RIGHT_PASSWORD }))).toBe('ok')
    })

    it('limits wrong current passwords on changePassword', async () => {
      const change = (currentPassword: string) =>
        outcome(
          service.changePassword(
            'user-1',
            { currentPassword, newPassword: 'AnotherPassword123!' } as any,
            {} as any,
          ),
        )
      for (let index = 0; index < ACCOUNT_CONFIRMATION_LIMIT; index++) {
        expect(await change(`guess-${index}`)).toBe('Current password is incorrect')
      }

      expect(await change('one-more-guess')).toBe('throttled')
    })

    it('changes no address once the auth generation has moved on since the confirmation', async () => {
      // The account changed hands (a claim, a password reset) between the confirmation and the
      // write: the stored generation is no longer the one that was confirmed.
      const confirmed = data.user.findUnique.getMockImplementation()
      data.user.findUnique.mockImplementation(async (...args: unknown[]) => {
        const read = { ...(await confirmed(...args)) }
        row['authGeneration'] = 1
        return read
      })

      expect(await outcome(changes[0][1]({ currentPassword: RIGHT_PASSWORD }))).toBe(
        'Your session is no longer valid. Please sign in again.',
      )
      expect(data.email.update).not.toHaveBeenCalled()
      expect(row['emailValidated']).toBeUndefined()
      expect(mailer.sendTemplate).not.toHaveBeenCalled()
    })

    it('answers a taken address only after the account is confirmed', async () => {
      data.email.findUnique.mockResolvedValue({ email: 'taken@example.com', userId: 'other' })
      const change = (confirmation: { currentPassword?: string }) =>
        outcome(service.changeEmail('user-1', 'taken@example.com', {} as any, confirmation))

      expect(await change({ currentPassword: 'guess' })).toBe('Current password is incorrect')
      expect(data.email.findUnique).not.toHaveBeenCalled()
      expect(await change({ currentPassword: RIGHT_PASSWORD })).toBe('This email is already in use')
    })

    it('tells the old address when the email is changed, and sends it no link', async () => {
      await service.changeEmail('user-1', 'New@Example.com', {} as any, {
        currentPassword: RIGHT_PASSWORD,
      })

      const notice = mailer.sendTemplate.mock.calls.find(call => call[0] === 'owner@example.com')
      expect(notice?.[1]).toMatchObject({ templateId: 'account-security-notice' })
      expect(JSON.stringify(notice?.[1])).toContain('new@example.com')
      expect(JSON.stringify(notice?.[1])).not.toContain('verify-token')
      expect(mailer.sendTemplate).toHaveBeenCalledWith(
        'new@example.com',
        expect.objectContaining({ templateId: 'email-verification' }),
      )
    })

    it('still changes the email when the notice to the old address cannot be sent', async () => {
      mailer.sendTemplate.mockRejectedValueOnce(new Error('smtp down'))

      await expect(
        service.changeEmail('user-1', 'new@example.com', {} as any, {
          currentPassword: RIGHT_PASSWORD,
        }),
      ).resolves.toBe(true)
    })

    describe('on an account with no password', () => {
      beforeEach(() => {
        row['password'] = null
      })

      /** Asks for a code and returns the one that was mailed. */
      async function mailedCode(): Promise<string> {
        mailer.sendTemplate.mockClear()
        await service.requestAccountConfirmationCode('user-1')
        const [to, message] = mailer.sendTemplate.mock.calls[0]
        expect(to).toBe('owner@example.com')
        expect(message.templateId).toBe('account-confirmation-code')
        return message.variables.confirmationCode
      }

      const wrong = (code: string) => (code === '000000' ? '111111' : '000000')

      it('mails a 6-digit code to the current address and stores only its hash', async () => {
        const code = await mailedCode()

        expect(code).toMatch(/^\d{6}$/)
        expect(row['confirmationCodeHash']).toEqual(expect.any(String))
        expect(row['confirmationCodeHash']).not.toContain(code)
        expect(row['confirmationCodeExpires'].getTime()).toBeGreaterThan(Date.now())
        expect(data.auditLog.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ action: 'ACCOUNT_CONFIRMATION_CODE_SENT' }),
        })
        expect(JSON.stringify(data.auditLog.create.mock.calls)).not.toContain(code)
      })

      describe.each(changes)('%s', (_name, change) => {
        it('is refused without a code, and with a password instead of one', async () => {
          await mailedCode()

          expect(await outcome(change({}))).toBe('REAUTHENTICATION_REQUIRED')
          expect(await outcome(change({ currentPassword: RIGHT_PASSWORD }))).toBe(
            'REAUTHENTICATION_REQUIRED',
          )
          expect(passwordMatches).not.toHaveBeenCalled()
        })

        it('is refused with a wrong code, and when no code was requested', async () => {
          expect(await outcome(change({ emailCode: '123456' }))).toMatch(/code/i)
          const code = await mailedCode()
          data.user.update.mockClear()

          expect(await outcome(change({ emailCode: wrong(code) }))).toMatch(/code/i)
          expectNothingChanged()
          expect(row['confirmationCodeAttempts']).toBe(1)
        })

        it('goes through with the mailed code, which then is spent', async () => {
          const code = await mailedCode()

          expect(await outcome(change({ emailCode: code }))).toBe('ok')
          expect(row['confirmationCodeHash']).toBeNull()
        })
      })

      it('confirms one change per code', async () => {
        const code = await mailedCode()
        expect(await outcome(changes[2][1]({ emailCode: code }))).toBe('ok')
        row['twoFactorEnabled'] = true

        expect(await outcome(changes[2][1]({ emailCode: code }))).toMatch(/code/i)
        expect(row['twoFactorEnabled']).toBe(true)
      })

      it('accepts the code as people type it', async () => {
        const code = await mailedCode()

        expect(
          await outcome(changes[2][1]({ emailCode: ` ${code.slice(0, 3)}-${code.slice(3)} ` })),
        ).toBe('ok')
      })

      it('throws the code away after its wrong attempts', async () => {
        const code = await mailedCode()
        for (let index = 0; index < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS; index++) {
          await outcome(changes[2][1]({ emailCode: wrong(code) }))
        }

        expect(await outcome(changes[2][1]({ emailCode: code }))).toMatch(/code/i)
        expect(row['twoFactorEnabled']).toBe(true)
      })

      it('refuses an expired code', async () => {
        const code = await mailedCode()
        row['confirmationCodeExpires'] = new Date(Date.now() - 1000)

        expect(await outcome(changes[2][1]({ emailCode: code }))).toMatch(/code/i)
      })

      it('does not accept a code mailed before the address changed', async () => {
        const code = await mailedCode()
        row['emails'][0].email = 'moved@example.com'

        expect(await outcome(changes[2][1]({ emailCode: code }))).toMatch(/code/i)
      })

      it('does not accept the address verification code as a confirmation', async () => {
        const { hashVerificationCode } = jest.requireActual('./email-verification-code')
        row['emailVerificationCodeHash'] = hashVerificationCode(
          'test-secret',
          'user-1',
          'owner@example.com',
          '424242',
        )
        row['emailVerificationCodeExpires'] = new Date(Date.now() + 60_000)

        expect(await outcome(changes[2][1]({ emailCode: '424242' }))).toMatch(/code/i)
        expect(row['twoFactorEnabled']).toBe(true)
      })

      it('does not count a wrong confirmation guess against a stored verification code', async () => {
        const { hashVerificationCode } = jest.requireActual('./email-verification-code')
        const stored = hashVerificationCode('test-secret', 'user-1', 'owner@example.com', '424242')
        row['emailVerificationCodeHash'] = stored
        row['emailVerificationCodeExpires'] = new Date(Date.now() + 60_000)

        for (let index = 0; index < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS; index++) {
          await outcome(changes[2][1]({ emailCode: '000000' }))
        }

        expect(row['emailVerificationCodeHash']).toBe(stored)
        expect(row['emailVerificationCodeAttempts']).toBe(0)
      })

      it('keeps the mailed code usable when a verification email is sent, and the reverse', async () => {
        const { hashVerificationCode } = jest.requireActual('./email-verification-code')
        const pending = hashVerificationCode('test-secret', 'user-1', 'owner@example.com', '424242')
        row['emailVerificationCodeHash'] = pending

        const code = await mailedCode()
        expect(row['emailVerificationCodeHash']).toBe(pending)

        row['emails'][0].verified = false
        await service.resendMyVerificationEmail('user-1')
        expect(row['emailVerificationCodeHash']).not.toBe(pending)
        expect(await outcome(changes[2][1]({ emailCode: code }))).toBe('ok')
      })

      // verifyEmailCode is public: anyone who knows the address can submit guesses to it.
      it.each([
        [
          'the public verification form',
          (code: string) => {
            data.email.findFirst.mockResolvedValue({ user: { id: 'user-1', firstName: 'Pat' } })
            return service.verifyEmailCode('owner@example.com', code)
          },
        ],
        [
          'the signed-in verification form',
          (code: string) => service.verifyMyEmailCode('user-1', code),
        ],
      ])(
        'keeps the confirmation code out of reach of %s: guesses neither count against it nor use it',
        async (_form, verify) => {
          const code = await mailedCode()
          const stored = row['confirmationCodeHash']

          for (let index = 0; index < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS; index++) {
            expect(await outcome(verify(wrong(code)))).toMatch(/code/i)
          }
          // Not even the right digits: a confirmation code verifies no address.
          expect(await outcome(verify(code))).toMatch(/code/i)

          expect(row['confirmationCodeHash']).toBe(stored)
          expect(row['confirmationCodeAttempts']).toBe(0)
          expect(await outcome(changes[2][1]({ emailCode: code }))).toBe('ok')
        },
      )

      it('stops accepting codes for the day after the daily wrong codes, a fresh code included', async () => {
        for (let index = 0; index < EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT - 1; index++) {
          await (service as any).countWrongCodeToday('user-1')
        }
        const first = await mailedCode()
        // The wrong code that reaches the day's limit...
        expect(await outcome(changes[2][1]({ emailCode: wrong(first) }))).toMatch(/code/i)

        // ...after which a new code, typed correctly, confirms nothing.
        const second = await mailedCode()
        expect(await outcome(changes[2][1]({ emailCode: second }))).toMatch(/code/i)
        expect(row['twoFactorEnabled']).toBe(true)
        expect(row['confirmationCodeHash']).not.toBeNull()
      })

      it('shares the daily wrong-code count with the verification code', async () => {
        const increment = jest.spyOn(storage, 'increment')
        const code = await mailedCode()

        await outcome(changes[2][1]({ emailCode: wrong(code) }))

        expect(increment.mock.calls.map(call => call[0])).toContain('verify-code-day:user-1')
      })

      it('does not use up the mailed code when the authenticator code is mistyped', async () => {
        row['twoFactorEnabled'] = false
        const code = await mailedCode()

        expect(
          await outcome(service.enable2FA('user-1', '000000', {} as any, { emailCode: code })),
        ).toBe('Invalid 2FA code')
        expect(row['confirmationCodeHash']).not.toBeNull()
        expect(row['confirmationCodeAttempts']).toBe(0)

        expect(
          await outcome(service.enable2FA('user-1', RIGHT_CODE, {} as any, { emailCode: code })),
        ).toBe('ok')
      })

      it('limits how many codes it mails in a day', async () => {
        // The day's allowance, as if spread over the day (the 15-minute limit is 3).
        for (let index = 0; index < 10; index++) {
          await storage.increment(
            'account-confirmation-code-day:user-1',
            24 * 60 * 60 * 1000,
            10,
            24 * 60 * 60 * 1000,
            'account-confirmation',
          )
        }

        expect(await outcome(service.requestAccountConfirmationCode('user-1'))).toBe('throttled')
        expect(mailer.sendTemplate).not.toHaveBeenCalled()
        expect(row['confirmationCodeHash']).toBeNull()
      })

      it('limits code guesses per account across codes', async () => {
        const results: string[] = []
        for (let index = 0; index < ACCOUNT_CONFIRMATION_LIMIT + 1; index++) {
          results.push(await outcome(changes[2][1]({ emailCode: '000000' })))
        }

        expect(results[ACCOUNT_CONFIRMATION_LIMIT]).toBe('throttled')
      })

      it('limits how many codes it mails', async () => {
        const results: string[] = []
        for (let index = 0; index < 4; index++) {
          results.push(await outcome(service.requestAccountConfirmationCode('user-1')))
        }

        expect(results).toEqual(['ok', 'ok', 'ok', 'throttled'])
        expect(mailer.sendTemplate).toHaveBeenCalledTimes(3)
      })

      it('mails nothing when the address changed while the code was being stored', async () => {
        data.email.findFirst.mockResolvedValue({ email: 'moved@example.com', primary: true })

        expect(await outcome(service.requestAccountConfirmationCode('user-1'))).toBe(
          'Your email address just changed. Please try again.',
        )
        expect(mailer.sendTemplate).not.toHaveBeenCalled()
      })
    })

    it('mails no confirmation code to an account that has a password', async () => {
      expect(await outcome(service.requestAccountConfirmationCode('user-1'))).toBe(
        'This account confirms changes with its password.',
      )
      expect(mailer.sendTemplate).not.toHaveBeenCalled()
      expect(row['confirmationCodeHash']).toBeNull()
    })

    describe('telling the owner that a way in was added', () => {
      it('mails the notice to the primary address', async () => {
        await service.sendAccountSecurityNotice('user-1', 'An API token was created', 'Details.')

        expect(mailer.sendTemplate).toHaveBeenCalledWith(
          'owner@example.com',
          expect.objectContaining({
            templateId: 'account-security-notice',
            variables: expect.objectContaining({
              noticeTitle: 'An API token was created',
              noticeBody: 'Details.',
            }),
          }),
        )
      })

      it('never fails the change it reports', async () => {
        mailer.sendTemplate.mockRejectedValue(new Error('smtp down'))
        await expect(
          service.sendAccountSecurityNotice('user-1', 'Title', 'Body'),
        ).resolves.toBeUndefined()

        data.user.findUnique.mockRejectedValue(new Error('database down'))
        await expect(
          service.sendAccountSecurityNotice('user-1', 'Title', 'Body'),
        ).resolves.toBeUndefined()
      })

      it('sends nothing for an account without a primary address', async () => {
        row['emails'] = []

        await service.sendAccountSecurityNotice('user-1', 'Title', 'Body')

        expect(mailer.sendTemplate).not.toHaveBeenCalled()
      })
    })

    it('refuses to confirm for an account that does not exist', async () => {
      data.user.findUnique.mockResolvedValue(null)

      expect(await outcome(service.confirmAccountAction('gone', { currentPassword: 'x' }))).toBe(
        'User not found',
      )
    })

    it('mails no confirmation code to an account without a primary address', async () => {
      row['emails'] = []

      expect(await outcome(service.requestAccountConfirmationCode('user-1'))).toBe(
        'No primary email found for this account',
      )
    })
  })
})
