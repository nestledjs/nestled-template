import { ConfigService } from '@nestjs/config'
import { ThrottlerStorageService } from '@nestjs/throttler'
import type { EmailService } from '@nestled-template/api/integrations'
import { OAuthService, OAuthSignInRefused } from './oauth.service'
import { OAuthProvider } from './dto'

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({ createToken: jest.fn() })),
}))

/**
 * A provider sign-in whose address matches an account the provider identity is not linked to yet.
 * What it may do depends on whether that account ever proved the address. The transaction itself
 * runs against a real database in apps/api-e2e (provider-sign-in-existing-account.spec.ts); these
 * specs pin down what is written, and above all what is not.
 */
describe('OAuthService: provider sign-in to an existing account', () => {
  let settings: Record<string, unknown>
  let data: any
  let mailer: { sendTemplate: jest.Mock }
  let service: OAuthService
  let storage: ThrottlerStorageService

  const profile = (overrides: Record<string, unknown> = {}) => ({
    provider: OAuthProvider.GOOGLE,
    providerUserId: 'g-1',
    email: 'Owner@Example.com',
    emailVerified: true,
    name: 'Owner',
    ...overrides,
  })

  const account = (overrides: Record<string, unknown> = {}) => ({
    id: 'existing',
    firstName: 'Pat',
    isActive: true,
    password: 'hash-set-by-whoever-registered',
    twoFactorEnabled: true,
    twoFactorSecret: 'enrolled-before-proof',
    authGeneration: 4,
    accountVerifiedAt: null,
    unusedAccountDeactivatedAt: null,
    signupOrganizationName: null,
    isSuperAdmin: false,
    ...overrides,
  })

  /** The Email row the address matches, held by `user`. */
  function addressHeldBy(
    user: Record<string, unknown>,
    row: { primary?: boolean; verified?: boolean; verifyToken?: string | null } = {},
  ) {
    const email = {
      id: 'email-1',
      email: 'owner@example.com',
      primary: row.primary ?? true,
      verified: row.verified ?? false,
      // Set only by changeEmail: an email change waiting to be confirmed.
      verifyToken: row.verifyToken ?? null,
      userId: user['id'],
      user,
    }
    data.email.findFirst.mockResolvedValue(email)
    return email
  }

  /** Every model method that deletes rows, with how often it ran. */
  function deletions(): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const [model, methods] of Object.entries<Record<string, unknown>>(data)) {
      if (typeof methods !== 'object' || methods === null) continue
      for (const [name, fn] of Object.entries(methods)) {
        if (!/^delete/.test(name) || !jest.isMockFunction(fn)) continue
        if (fn.mock.calls.length > 0) counts[`${model}.${name}`] = fn.mock.calls.length
      }
    }
    return counts
  }

  /** Every model method that writes, and was called. */
  function writes(): string[] {
    const called: string[] = []
    for (const [model, methods] of Object.entries<Record<string, unknown>>(data)) {
      if (typeof methods !== 'object' || methods === null) continue
      for (const [name, fn] of Object.entries(methods)) {
        if (!/^(create|update|delete|upsert)/.test(name) || !jest.isMockFunction(fn)) continue
        if (fn.mock.calls.length > 0) called.push(`${model}.${name}`)
      }
    }
    return called.sort((a, b) => a.localeCompare(b))
  }

  beforeEach(() => {
    settings = {
      'signupProtection.publicSignupEnabled': true,
      'signupProtection.requireEmailVerification': false,
      'signupProtection.throttle': { enabled: false, ttlSeconds: 3600, limit: 3 },
      'app.name': 'Example App',
      siteUrl: 'https://app.example.com',
    }
    const config = { get: jest.fn((key: string) => settings[key]) } as unknown as ConfigService
    const many = () => jest.fn().mockResolvedValue({ count: 0 })
    data = {
      oAuthAccount: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'link-1' }),
        delete: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(async () => account()),
        findUniqueOrThrow: jest.fn(async () =>
          account({
            password: null,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            authGeneration: 5,
            accountVerifiedAt: new Date(),
          }),
        ),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      email: {
        findFirst: jest.fn().mockResolvedValue(null),
        // Verified addresses the account holds.
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      userSession: { updateMany: jest.fn().mockResolvedValue({ count: 3 }), deleteMany: jest.fn() },
      apiToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }), deleteMany: jest.fn() },
      mcpOAuthCode: { deleteMany: many() },
      mcpOAuthPendingAuthorization: { deleteMany: many() },
      passwordHistory: { deleteMany: jest.fn() },
      organization: { create: jest.fn(), delete: jest.fn(), deleteMany: jest.fn() },
      organizationMember: {
        create: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      role: { findFirst: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(data)),
    }
    mailer = { sendTemplate: jest.fn().mockResolvedValue(undefined) }
    service = new OAuthService(
      config,
      data,
      undefined,
      (storage = new ThrottlerStorageService()),
      mailer as unknown as EmailService,
    )
  })

  afterEach(() => storage.onApplicationShutdown())

  async function refusal(promise: Promise<unknown>): Promise<string> {
    try {
      await promise
    } catch (error) {
      expect(error).toBeInstanceOf(OAuthSignInRefused)
      return (error as OAuthSignInRefused).reason
    }
    throw new Error('expected the sign-in to be refused')
  }

  describe('the account never proved any address', () => {
    it.each([[false], [true]])(
      'gives the account to the provider user and removes every earlier credential (REQUIRE_EMAIL_VERIFICATION=%s)',
      async required => {
        settings['signupProtection.requireEmailVerification'] = required
        const email = addressHeldBy(account())

        const user = await service.findOrCreateUserFromOAuth(profile())

        // One transaction, User row first.
        expect(data.$transaction).toHaveBeenCalledTimes(1)
        expect(data.user.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          data.email.updateMany.mock.invocationCallOrder[0],
        )
        // Only while the account has still never verified: the write is its own check.
        expect(data.user.updateMany).toHaveBeenCalledWith({
          where: { id: 'existing', accountVerifiedAt: null },
          data: expect.objectContaining({
            password: null,
            passwordResetToken: null,
            passwordResetExpires: null,
            twoFactorEnabled: false,
            twoFactorSecret: null,
            twoFactorRecoveryCodes: [],
            twoFactorMethod: 'NONE',
            authGeneration: { increment: 1 },
            emailValidated: true,
            validateEmailToken: null,
            emailVerificationCodeHash: null,
            keepAccountTokenId: null,
          }),
        })
        // The address is proven only while the row is still this account's unverified primary,
        // with no email change pending.
        expect(data.email.updateMany).toHaveBeenCalledWith({
          where: {
            id: email.id,
            userId: 'existing',
            primary: true,
            verified: false,
            verifyToken: null,
            email: 'owner@example.com',
          },
          data: { verified: true, verifyToken: null, verifyExpires: null },
        })
        // Pending verifications of the account's other addresses are cancelled.
        expect(data.email.updateMany).toHaveBeenCalledWith({
          where: { userId: 'existing', NOT: { id: email.id } },
          data: { verifyToken: null, verifyExpires: null },
        })
        expect(data.userSession.updateMany).toHaveBeenCalledWith({
          where: { userId: 'existing', isValid: true },
          data: { isValid: false },
        })
        expect(data.apiToken.updateMany).toHaveBeenCalledWith({
          where: { userId: 'existing', revoked: false },
          data: { revoked: true },
        })
        // Provider links made before the proof go; this provider's is the only one left.
        expect(data.oAuthAccount.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
          data.oAuthAccount.create.mock.invocationCallOrder[0],
        )
        expect(data.oAuthAccount.create).toHaveBeenCalledWith({
          data: { provider: OAuthProvider.GOOGLE, providerUserId: 'g-1', userId: 'existing' },
        })
        // accountVerifiedAt is set, as by any first verification.
        expect(data.user.updateMany).toHaveBeenCalledWith({
          where: { id: 'existing', accountVerifiedAt: null },
          data: { accountVerifiedAt: expect.any(Date) },
        })

        // The caller signs in the row as it is AFTER the change: no 2FA, the new generation.
        expect(user).toMatchObject({
          id: 'existing',
          password: null,
          twoFactorEnabled: false,
          authGeneration: 5,
        })
      },
    )

    it('deletes credentials only, never the account or its data', async () => {
      addressHeldBy(account())

      await service.findOrCreateUserFromOAuth(profile())

      expect(deletions()).toEqual({
        'mcpOAuthCode.deleteMany': 1,
        'mcpOAuthPendingAuthorization.deleteMany': 1,
        'oAuthAccount.deleteMany': 1,
      })
      expect(data.user.create).not.toHaveBeenCalled()
    })

    it('records what was removed and tells the address, without the credentials', async () => {
      addressHeldBy(account())

      await service.findOrCreateUserFromOAuth(profile())

      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'ACCOUNT_CLAIMED_BY_VERIFIED_PROVIDER',
          entityId: 'existing',
          changes: {
            provider: OAuthProvider.GOOGLE,
            passwordRemoved: true,
            twoFactorDisabled: true,
            revokedSessions: 3,
            revokedApiTokens: 2,
            removedProviders: 1,
          },
        }),
      })
      expect(mailer.sendTemplate).toHaveBeenCalledWith(
        'owner@example.com',
        expect.objectContaining({ templateId: 'account-security-notice' }),
      )
      expect(JSON.stringify(mailer.sendTemplate.mock.calls)).not.toContain('hash-set-by-whoever')
    })

    it('still signs in when the notice cannot be mailed', async () => {
      addressHeldBy(account())
      mailer.sendTemplate.mockRejectedValue(new Error('smtp down'))

      await expect(service.findOrCreateUserFromOAuth(profile())).resolves.toMatchObject({
        id: 'existing',
      })
    })

    it('reactivates an account the unused-account sweep paused', async () => {
      addressHeldBy(account({ isActive: false, unusedAccountDeactivatedAt: new Date() }))

      await service.findOrCreateUserFromOAuth(profile())

      expect(data.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'existing', isActive: false, unusedAccountDeactivatedAt: { not: null } },
        data: { isActive: true, deactivatedAt: null, unusedAccountDeactivatedAt: null },
      })
    })

    it('changes nothing on an account an admin or its owner deactivated', async () => {
      const disabled = account({ isActive: false })
      addressHeldBy(disabled)

      // Returned as it is: the callback refuses an inactive account.
      await expect(service.findOrCreateUserFromOAuth(profile())).resolves.toBe(disabled)
      expect(writes()).toEqual([])
    })

    it('refuses, writing nothing, when the provider did not verify the address', async () => {
      addressHeldBy(account())

      const reason = await refusal(
        service.findOrCreateUserFromOAuth(profile({ emailVerified: false })),
      )

      expect(reason).toBe('email_not_verified')
      expect(writes()).toEqual([])
    })

    it('refuses when the row stopped being the unverified primary meanwhile', async () => {
      addressHeldBy(account())
      // The compare-and-set matches nothing: verified, changed or replaced since it was read.
      data.email.updateMany.mockResolvedValueOnce({ count: 0 })

      const reason = await refusal(service.findOrCreateUserFromOAuth(profile()))

      // Thrown inside the transaction, which rolls the User write back.
      expect(reason).toBe('account_not_verified')
      expect(data.oAuthAccount.create).not.toHaveBeenCalled()
      expect(data.auditLog.create).not.toHaveBeenCalled()
      expect(mailer.sendTemplate).not.toHaveBeenCalled()
    })

    it.each([
      [
        'the account verified meanwhile',
        () => data.user.updateMany.mockResolvedValueOnce({ count: 0 }),
      ],
      [
        'the account gained a verified address meanwhile',
        // The first count is the decision's, the second the transaction's own.
        () => data.email.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1),
      ],
    ])('refuses inside the transaction when %s', async (_case, arrange) => {
      addressHeldBy(account())
      arrange()

      const reason = await refusal(service.findOrCreateUserFromOAuth(profile()))

      expect(reason).toBe('account_not_verified')
      expect(data.oAuthAccount.create).not.toHaveBeenCalled()
      expect(data.oAuthAccount.deleteMany).not.toHaveBeenCalled()
      expect(data.userSession.updateMany).not.toHaveBeenCalled()
      expect(data.auditLog.create).not.toHaveBeenCalled()
      expect(mailer.sendTemplate).not.toHaveBeenCalled()
    })
  })

  // An email change rewrites the primary Email row in place as unverified, so the row alone looks
  // like a signup that never verified. The account is somebody's all the same, and a provider
  // sign-in at the new (possibly mistyped) address must not take it.
  describe('an established account whose primary address is unverified right now', () => {
    it.each([
      [
        'a verified account with an email change pending',
        () =>
          addressHeldBy(account({ accountVerifiedAt: new Date('2026-01-01') }), {
            verifyToken: 'pending-change',
          }),
      ],
      [
        'a verified account whose changed address is unverified and has no pending token',
        () => addressHeldBy(account({ accountVerifiedAt: new Date('2026-01-01') })),
      ],
      [
        'an account that changed its address before its verification was recorded',
        () => addressHeldBy(account(), { verifyToken: 'pending-change' }),
      ],
      [
        'an account with an unverified primary address and a verified secondary one',
        () => {
          addressHeldBy(account())
          data.email.count.mockResolvedValue(1)
        },
      ],
    ])('refuses %s, and changes nothing', async (_case, arrange) => {
      arrange()

      const reason = await refusal(service.findOrCreateUserFromOAuth(profile()))

      expect(reason).toBe('account_not_verified')
      expect(writes()).toEqual([])
      expect(data.$transaction).not.toHaveBeenCalled()
      expect(mailer.sendTemplate).not.toHaveBeenCalled()
    })

    it('asks only about verified addresses of that account', async () => {
      addressHeldBy(account())

      await service.findOrCreateUserFromOAuth(profile())

      expect(data.email.count).toHaveBeenCalledWith({
        where: { userId: 'existing', verified: true },
      })
    })
  })

  it('refuses an address that is only an unverified secondary one of the account', async () => {
    addressHeldBy(account({ accountVerifiedAt: new Date() }), { primary: false, verified: false })

    const reason = await refusal(service.findOrCreateUserFromOAuth(profile()))

    expect(reason).toBe('account_not_verified')
    expect(writes()).toEqual([])
  })

  it('links, and removes nothing, when the account verified the address itself', async () => {
    const owner = account({ accountVerifiedAt: new Date() })
    addressHeldBy(owner, { verified: true })

    await expect(service.findOrCreateUserFromOAuth(profile())).resolves.toBe(owner)

    expect(writes()).toEqual(['oAuthAccount.create'])
    expect(mailer.sendTemplate).not.toHaveBeenCalled()
  })

  it('signs in an identity that is already linked, whatever the address state', async () => {
    const linked = account()
    data.oAuthAccount.findUnique.mockResolvedValue({ id: 'link-0', user: linked })

    await expect(service.findOrCreateUserFromOAuth(profile())).resolves.toBe(linked)

    expect(data.email.findFirst).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })
})
