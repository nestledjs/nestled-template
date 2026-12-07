import { BadRequestException, Logger } from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { ThrottlerStorageService } from '@nestjs/throttler'
import { AuthService } from './auth.service'
import {
  EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS,
  generateVerificationCode,
  hashVerificationCode,
  normalizeVerificationCode,
  verificationCodeHashesMatch,
} from './email-verification-code'

const SECRET = 'test-jwt-secret'
const MINUTE = 60 * 1000

type UserRow = {
  id: string
  firstName?: string | null
  accountVerifiedAt?: Date | null
  emailValidated?: boolean
  isActive?: boolean
  deactivatedAt?: Date | null
  unusedAccountDeactivatedAt?: Date | null
  keepAccountTokenId?: string | null
  emailVerificationCodeHash?: string | null
  emailVerificationCodeExpires?: Date | null
  emailVerificationCodeAttempts?: number
  [other: string]: unknown
}
type EmailRow = { userId: string; email: string; primary: boolean; verified: boolean }

/** Whether `row` satisfies a Prisma `where` of the shapes AuthService writes. */
function matches(row: UserRow, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key] as any
    if (condition === null) return value === null || value === undefined
    if (condition instanceof Date)
      return value instanceof Date && value.getTime() === condition.getTime()
    if (typeof condition === 'object') {
      if ('not' in condition && condition.not === null && (value === null || value === undefined))
        return false
      if ('gt' in condition && !(value > condition.gt)) return false
      if ('lt' in condition && !(value < condition.lt)) return false
      if ('gte' in condition && !(value >= condition.gte)) return false
      return true
    }
    return value === condition
  })
}

function applyData(row: UserRow, data: Record<string, any>): void {
  for (const [key, value] of Object.entries(data)) {
    row[key] =
      value && typeof value === 'object' && 'increment' in value
        ? row[key] + value.increment
        : value
  }
}

/** An in-memory stand-in for the User and Email tables, enough for the verification paths. */
function fakeDb(users: UserRow[], emails: EmailRow[]) {
  const withEmails = (row: UserRow | undefined, include?: any) =>
    row &&
    (include?.emails ? { ...row, emails: emails.filter(e => e.userId === row.id) } : { ...row })
  const db: any = {
    user: {
      findUnique: jest.fn(
        async ({ where, include }: any) =>
          withEmails(
            users.find(row => row.id === where.id),
            include,
          ) ?? null,
      ),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => ({
        ...users.find(row => row.id === where.id),
      })),
      update: jest.fn(async ({ where, data }: any) => {
        const row = users.find(candidate => candidate.id === where.id)
        if (!row) throw new Error('not found')
        applyData(row, data)
        return { ...row }
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hits = users.filter(row => matches(row, where))
        for (const row of hits) applyData(row, data)
        return { count: hits.length }
      }),
    },
    email: {
      findFirst: jest.fn(async ({ where, select }: any) => {
        const row = emails.find(entry => {
          if (where.primary !== undefined && entry.primary !== where.primary) return false
          if (where.userId && entry.userId !== where.userId) return false
          if (where.email?.equals)
            return entry.email.toLowerCase() === String(where.email.equals).toLowerCase()
          return true
        })
        if (!row) return null
        if (select?.user) {
          const user = users.find(candidate => candidate.id === row.userId)
          return { user: user ? { id: user.id, firstName: user.firstName } : null }
        }
        return { ...row }
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hits = emails.filter(e => e.userId === where.userId && e.primary === where.primary)
        for (const row of hits) Object.assign(row, data)
        return { count: hits.length }
      }),
    },
    auditLog: { create: jest.fn() },
  }
  db.$transaction = jest.fn(async (work: any) => work(db))
  return db
}

function newUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 'user-1',
    firstName: 'Ada',
    isSuperAdmin: false,
    accountVerifiedAt: null,
    emailValidated: false,
    isActive: true,
    deactivatedAt: null,
    unusedAccountDeactivatedAt: null,
    keepAccountTokenId: null,
    signupOrganizationName: null,
    validateEmailToken: null,
    validateEmailTokenExpires: null,
    emailVerificationCodeHash: null,
    emailVerificationCodeExpires: null,
    emailVerificationCodeAttempts: 0,
    ...overrides,
  }
}

describe('email verification code helpers', () => {
  it('makes six-digit codes, keeping leading zeros', () => {
    for (let i = 0; i < 50; i++) expect(generateVerificationCode()).toMatch(/^\d{6}$/)
  })

  it('reads a typed code, ignoring spaces and dashes, and nothing else', () => {
    expect(normalizeVerificationCode(' 012 345 ')).toBe('012345')
    expect(normalizeVerificationCode('012-345')).toBe('012345')
    expect(normalizeVerificationCode('12345')).toBeNull()
    expect(normalizeVerificationCode('abcdef')).toBeNull()
    expect(normalizeVerificationCode(undefined)).toBeNull()
  })

  it('binds the hash to the account and the address', () => {
    const hash = hashVerificationCode(SECRET, 'user-1', 'a@x.com', '123456')
    expect(hash).not.toContain('123456')
    expect(
      verificationCodeHashesMatch(
        hash,
        hashVerificationCode(SECRET, 'user-1', 'a@x.com', '123456'),
      ),
    ).toBe(true)
    expect(
      verificationCodeHashesMatch(
        hash,
        hashVerificationCode(SECRET, 'user-2', 'a@x.com', '123456'),
      ),
    ).toBe(false)
    expect(
      verificationCodeHashesMatch(
        hash,
        hashVerificationCode(SECRET, 'user-1', 'b@x.com', '123456'),
      ),
    ).toBe(false)
  })
})

describe('AuthService email verification code and keep link', () => {
  let users: UserRow[]
  let emails: EmailRow[]
  let db: any
  let mailer: { sendTemplate: jest.Mock }
  let storage: ThrottlerStorageService
  let jwt: JwtService
  let service: AuthService

  /** Stores a code for the user, as a verification email would, expiring `inMs` from now. */
  function storeCode(user: UserRow, code: string, email = 'ada@example.com', inMs = 10 * MINUTE) {
    user.emailVerificationCodeHash = hashVerificationCode(SECRET, user.id, email, code)
    user.emailVerificationCodeExpires = new Date(Date.now() + inMs)
    user.emailVerificationCodeAttempts = 0
  }

  beforeEach(() => {
    users = [newUser(), newUser({ id: 'user-2', firstName: 'Bob' })]
    emails = [
      { userId: 'user-1', email: 'ada@example.com', primary: true, verified: false },
      { userId: 'user-2', email: 'bob@example.com', primary: true, verified: false },
    ]
    db = fakeDb(users, emails)
    mailer = { sendTemplate: jest.fn().mockResolvedValue(undefined) }
    storage = new ThrottlerStorageService()
    jwt = new JwtService({ secret: SECRET })
    const settings: Record<string, unknown> = {
      JWT_SECRET: SECRET,
      siteUrl: 'http://localhost:4200',
      'app.name': 'Test App',
    }
    service = new AuthService(
      db,
      jwt,
      mailer as any,
      { get: (key: string) => settings[key] } as any,
      { logEvent: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      storage,
    )
    jest.spyOn(service as any, 'addBruteForceDelay').mockResolvedValue(undefined)
  })

  afterEach(() => storage.onApplicationShutdown())

  describe('verifyEmailCode (signed out)', () => {
    it('verifies the account and its primary address, once', async () => {
      storeCode(users[0], '123456')

      await expect(service.verifyEmailCode(' Ada@Example.com ', '123 456')).resolves.toBe(true)

      expect(users[0]).toMatchObject({
        emailValidated: true,
        emailVerificationCodeHash: null,
        validateEmailToken: null,
      })
      expect(users[0].accountVerifiedAt).toBeInstanceOf(Date)
      expect(emails[0].verified).toBe(true)
      expect(db.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'EMAIL_VERIFIED',
            changes: expect.objectContaining({ method: 'code' }),
          }),
        }),
      )
      // Single use.
      await expect(service.verifyEmailCode('ada@example.com', '123456')).rejects.toThrow(
        BadRequestException,
      )
    })

    it('refuses an expired code', async () => {
      storeCode(users[0], '123456', 'ada@example.com', -MINUTE)
      await expect(service.verifyEmailCode('ada@example.com', '123456')).rejects.toThrow(
        'not valid or has expired',
      )
      expect(users[0].emailValidated).toBe(false)
    })

    it('throws the code away after the allowed wrong attempts', async () => {
      storeCode(users[0], '123456')
      for (let i = 0; i < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS; i++) {
        await expect(service.verifyEmailCode('ada@example.com', '000000')).rejects.toThrow(
          BadRequestException,
        )
      }
      expect(users[0].emailVerificationCodeHash).toBeNull()
      // The right code no longer works.
      await expect(service.verifyEmailCode('ada@example.com', '123456')).rejects.toThrow(
        BadRequestException,
      )
      expect(users[0].emailValidated).toBe(false)
    })

    it("refuses one account's code entered for another account", async () => {
      storeCode(users[0], '123456')
      storeCode(users[1], '654321', 'bob@example.com')
      await expect(service.verifyEmailCode('bob@example.com', '123456')).rejects.toThrow(
        BadRequestException,
      )
      expect(users[1].emailValidated).toBe(false)
      expect(users[1].emailVerificationCodeAttempts).toBe(1)
    })

    it('answers an unknown address exactly like a wrong code', async () => {
      storeCode(users[0], '123456')
      const unknown = service.verifyEmailCode('nobody@example.com', '123456')
      const wrong = service.verifyEmailCode('ada@example.com', '999999')
      const [a, b] = await Promise.allSettled([unknown, wrong])
      expect(a.status).toBe('rejected')
      expect(b.status).toBe('rejected')
      expect((a as PromiseRejectedResult).reason.message).toBe(
        (b as PromiseRejectedResult).reason.message,
      )
    })

    it('stops taking codes, even the right one, after 20 wrong ones in a day, for that account only', async () => {
      // The 15-minute window would stop this sooner; this is the cap behind it, across codes.
      jest.spyOn(service as any, 'codeAttemptsExhausted').mockResolvedValue(false)
      for (let code = 0; code < 4; code++) {
        storeCode(users[0], '123456')
        for (let i = 0; i < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS; i++) {
          await expect(service.verifyEmailCode('ada@example.com', '000000')).rejects.toThrow(
            'not valid or has expired',
          )
        }
      }
      storeCode(users[0], '123456')
      await expect(service.verifyEmailCode('ada@example.com', '123456')).rejects.toThrow(
        'not valid or has expired',
      )
      expect(users[0].emailValidated).toBe(false)
      // Another account is untouched.
      storeCode(users[1], '654321', 'bob@example.com')
      await expect(service.verifyEmailCode('bob@example.com', '654321')).resolves.toBe(true)
    })

    it('limits attempts per address, whether or not it has an account', async () => {
      for (let i = 0; i < 10; i++) {
        await expect(service.verifyEmailCode('nobody@example.com', '000000')).rejects.toThrow()
      }
      // The limit is reached before the lookup, so nothing more is even read.
      db.email.findFirst.mockClear()
      await expect(service.verifyEmailCode('nobody@example.com', '000000')).rejects.toThrow()
      expect(db.email.findFirst).not.toHaveBeenCalled()
    })

    it('reactivates an account the unused-account sweep deactivated', async () => {
      Object.assign(users[0], {
        isActive: false,
        deactivatedAt: new Date(),
        unusedAccountDeactivatedAt: new Date(),
      })
      storeCode(users[0], '123456')
      await service.verifyEmailCode('ada@example.com', '123456')
      expect(users[0]).toMatchObject({ isActive: true, unusedAccountDeactivatedAt: null })
    })

    it('never reactivates an account deactivated another way', async () => {
      Object.assign(users[0], { isActive: false, deactivatedAt: new Date() })
      storeCode(users[0], '123456')
      await service.verifyEmailCode('ada@example.com', '123456')
      expect(users[0]).toMatchObject({ isActive: false, emailValidated: true })
    })
  })

  describe('verifyMyEmailCode (signed in)', () => {
    it("verifies the caller's own address and returns the account", async () => {
      storeCode(users[0], '123456')
      const result = await service.verifyMyEmailCode('user-1', '123456')
      expect(result).toMatchObject({ id: 'user-1', emailValidated: true })
    })

    it('refuses a code for another address', async () => {
      storeCode(users[0], '123456', 'old@example.com')
      await expect(service.verifyMyEmailCode('user-1', '123456')).rejects.toThrow(
        BadRequestException,
      )
    })
  })

  describe('the unused-account notice and keep link', () => {
    const deleteOn = () => new Date(Date.now() + 23 * 24 * 60 * MINUTE)

    function keepTokenFromMail(): string {
      const [, message] = mailer.sendTemplate.mock.calls[mailer.sendTemplate.mock.calls.length - 1]
      const url = new URL(message.variables.keepAccountUrl)
      expect(url.pathname).toBe('/verify-email')
      expect(url.searchParams.get('type')).toBe('keep')
      return url.searchParams.get('token') as string
    }

    beforeEach(() => {
      Object.assign(users[0], {
        isActive: false,
        deactivatedAt: new Date(),
        unusedAccountDeactivatedAt: new Date(),
      })
    })

    it('mails a keep link, a code and the deletion date', async () => {
      const when = deleteOn()
      await expect(service.sendUnusedAccountNotice('user-1', when)).resolves.toBe(true)
      expect(mailer.sendTemplate).toHaveBeenCalledWith(
        'ada@example.com',
        expect.objectContaining({
          templateId: 'unused-account-notice',
          variables: expect.objectContaining({
            appName: 'Test App',
            deletionDate: when.toISOString().slice(0, 10),
            verificationCode: expect.stringMatching(/^\d{6}$/),
          }),
        }),
      )
      expect(users[0].keepAccountTokenId).toEqual(expect.any(String))
      // Sent by a nightly job, so its code lasts 72 hours, not the interactive 15 minutes.
      expect(mailer.sendTemplate.mock.calls[0][1].variables.codeExpirationHours).toBe(72)
      const expires = users[0].emailVerificationCodeExpires as Date
      expect(expires.getTime() - Date.now()).toBeGreaterThan(71 * 60 * MINUTE)
      expect(expires.getTime() - Date.now()).toBeLessThanOrEqual(72 * 60 * MINUTE)
      // The code in the notice works too.
      const code = mailer.sendTemplate.mock.calls[0][1].variables.verificationCode
      await service.verifyEmailCode('ada@example.com', code)
      expect(users[0]).toMatchObject({ isActive: true, emailValidated: true })
    })

    it('the link verifies and reactivates, and a second click changes nothing', async () => {
      await service.sendUnusedAccountNotice('user-1', deleteOn())
      const token = keepTokenFromMail()

      await expect(service.keepAccount(token)).resolves.toBe(true)
      expect(users[0]).toMatchObject({
        isActive: true,
        deactivatedAt: null,
        unusedAccountDeactivatedAt: null,
        keepAccountTokenId: null,
        emailValidated: true,
      })
      expect(users[0].accountVerifiedAt).toBeInstanceOf(Date)
      const audits = db.auditLog.create.mock.calls.length

      await expect(service.keepAccount(token)).resolves.toBe(true)
      expect(db.auditLog.create.mock.calls).toHaveLength(audits)
    })

    it('is a no-op success once the account was verified another way', async () => {
      await service.sendUnusedAccountNotice('user-1', deleteOn())
      const token = keepTokenFromMail()
      const code = mailer.sendTemplate.mock.calls[0][1].variables.verificationCode
      await service.verifyEmailCode('ada@example.com', code)

      await expect(service.keepAccount(token)).resolves.toBe(true)
    })

    it('refuses a forged, foreign-audience or superseded link', async () => {
      const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined)
      await service.sendUnusedAccountNotice('user-1', deleteOn())
      const first = keepTokenFromMail()
      await service.sendUnusedAccountNotice('user-1', deleteOn())

      await expect(service.keepAccount('not-a-token')).rejects.toThrow(BadRequestException)
      const session = jwt.sign({ userId: 'user-1', email: 'ada@example.com', nonce: 'x' })
      await expect(service.keepAccount(session)).rejects.toThrow(BadRequestException)
      const forged = new JwtService({ secret: 'other' }).sign(
        { userId: 'user-1', email: 'ada@example.com', nonce: users[0].keepAccountTokenId },
        { audience: 'nestled-keep-account' },
      )
      await expect(service.keepAccount(forged)).rejects.toThrow(BadRequestException)
      // The older notice's link was replaced by the newer one.
      await expect(service.keepAccount(first)).rejects.toThrow(BadRequestException)
      expect(users[0].isActive).toBe(false)
      warn.mockRestore()
    })

    it('refuses the link once the primary address changed', async () => {
      await service.sendUnusedAccountNotice('user-1', deleteOn())
      const token = keepTokenFromMail()
      emails[0].email = 'someone-else@example.com'
      await expect(service.keepAccount(token)).rejects.toThrow(BadRequestException)
      expect(users[0].isActive).toBe(false)
    })
  })

  describe('recordSessionActivity', () => {
    it('moves lastActiveAt forward at most hourly, never for emulation', async () => {
      db.userSession = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }
      await service.recordSessionActivity({ userId: 'user-1', sessionId: 'session-1' } as any)
      expect(db.userSession.updateMany).toHaveBeenCalledWith({
        where: { id: 'session-1', lastActiveAt: { lt: expect.any(Date) } },
        data: { lastActiveAt: expect.any(Date) },
      })
      const { where, data } = db.userSession.updateMany.mock.calls[0][0]
      expect(data.lastActiveAt.getTime() - where.lastActiveAt.lt.getTime()).toBe(60 * MINUTE)

      db.userSession.updateMany.mockClear()
      await service.recordSessionActivity({
        userId: 'user-1',
        sessionId: 'session-1',
        isEmulating: true,
      } as any)
      await service.recordSessionActivity({ userId: 'user-1' } as any)
      expect(db.userSession.updateMany).not.toHaveBeenCalled()
    })

    it('never fails the request', async () => {
      const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined)
      db.userSession = { updateMany: jest.fn().mockRejectedValue(new Error('db down')) }
      await expect(
        service.recordSessionActivity({ userId: 'user-1', sessionId: 's' } as any),
      ).resolves.toBeUndefined()
      warn.mockRestore()
    })
  })
})
