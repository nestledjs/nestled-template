import { ConfigService } from '@nestjs/config'
import { ThrottlerStorageService } from '@nestjs/throttler'
import { OAuthService, OAuthSignInRefused, chooseGitHubEmail } from './oauth.service'
import { OAuthProvider } from './dto'
import { EmailHygieneService } from './signup-protection'

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({ createToken: jest.fn() })),
}))

/**
 * Provider sign-ins that would create an account run the signup checks a password signup does, and
 * the account is verified only when the provider verified the address.
 */
describe('OAuthService signup checks', () => {
  let settings: Record<string, unknown>
  let data: any
  let service: OAuthService
  let storage: ThrottlerStorageService

  const profile = (
    overrides: Partial<Parameters<OAuthService['findOrCreateUserFromOAuth']>[0]> = {},
  ) => ({
    provider: OAuthProvider.GOOGLE,
    providerUserId: 'g-1',
    email: 'person@example.com',
    emailVerified: true,
    name: 'Person',
    ...overrides,
  })

  beforeEach(() => {
    settings = {
      'signupProtection.publicSignupEnabled': true,
      'signupProtection.requireEmailVerification': true,
      'signupProtection.blockDisposable': true,
      'signupProtection.requireMx': false,
      'signupProtection.throttle': { enabled: true, ttlSeconds: 3600, limit: 3 },
    }
    const config = { get: jest.fn((key: string) => settings[key]) } as unknown as ConfigService
    data = {
      oAuthAccount: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
      user: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data: row }) => ({ id: 'new-user', ...row })),
      },
      email: { findFirst: jest.fn().mockResolvedValue(null) },
      role: { findFirst: jest.fn() },
      organizationMember: { create: jest.fn() },
    }
    service = new OAuthService(
      config,
      data,
      new EmailHygieneService(config),
      (storage = new ThrottlerStorageService()),
    )
  })

  // The in-memory storage keeps a timer per key; clear them so the run can exit.
  afterEach(() => storage.onApplicationShutdown())

  async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
    try {
      await promise
    } catch (error) {
      expect(error).toBeInstanceOf(OAuthSignInRefused)
      return (error as OAuthSignInRefused).reason
    }
    throw new Error('expected the sign-in to be refused')
  }

  it('refuses a Google signup with a disposable-domain address', async () => {
    const reason = await refusal(
      service.findOrCreateUserFromOAuth(profile({ email: 'bot@mailinator.com' }), undefined, {
        ipAddress: '203.0.113.1',
      }),
    )

    expect(reason).toBe('email_not_accepted')
    expect(data.user.create).not.toHaveBeenCalled()
  })

  it('refuses a new account when public signup is closed', async () => {
    settings['signupProtection.publicSignupEnabled'] = false

    expect(await refusal(service.findOrCreateUserFromOAuth(profile()))).toBe('signup_disabled')
    expect(data.user.create).not.toHaveBeenCalled()
  })

  it('limits new provider accounts per IP with the signup limit', async () => {
    for (let index = 0; index < 3; index++) {
      await service.findOrCreateUserFromOAuth(
        profile({ providerUserId: `g-${index}`, email: `p${index}@example.com` }),
        undefined,
        { ipAddress: '203.0.113.2' },
      )
    }

    const reason = await refusal(
      service.findOrCreateUserFromOAuth(
        profile({ providerUserId: 'g-9', email: 'p9@example.com' }),
        undefined,
        {
          ipAddress: '203.0.113.2',
        },
      ),
    )
    expect(reason).toBe('too_many_attempts')
    expect(data.user.create).toHaveBeenCalledTimes(3)
  })

  it('creates a verified account when the provider verified the address', async () => {
    await service.findOrCreateUserFromOAuth(profile())

    const row = data.user.create.mock.calls[0][0].data
    expect(row.emailValidated).toBe(true)
    expect(row.accountVerifiedAt).toBeInstanceOf(Date)
    expect(row.emails.create.verified).toBe(true)
  })

  it('creates an unverified account when the provider did not verify the address', async () => {
    await service.findOrCreateUserFromOAuth(profile({ emailVerified: false }))

    const row = data.user.create.mock.calls[0][0].data
    expect(row.emailValidated).toBe(false)
    expect(row.accountVerifiedAt).toBeUndefined()
    expect(row.emails.create.verified).toBe(false)
  })

  /** The Email row a provider sign-in's address matches, with the account that holds it. */
  const heldBy = (
    account: Record<string, unknown>,
    row: { primary?: boolean; verified?: boolean } = {},
  ) => ({
    id: 'email-1',
    email: 'person@example.com',
    primary: row.primary ?? true,
    verified: row.verified ?? true,
    user: { id: 'existing', isActive: true, ...account },
  })

  it('does not link to an existing account by an address the provider did not verify', async () => {
    data.email.findFirst.mockResolvedValue(heldBy({ accountVerifiedAt: new Date() }))

    const reason = await refusal(
      service.findOrCreateUserFromOAuth(profile({ emailVerified: false })),
    )

    expect(reason).toBe('email_not_verified')
    expect(data.oAuthAccount.create).not.toHaveBeenCalled()
  })

  it('does not link to an account that holds the address verified but never verified itself', async () => {
    data.email.findFirst.mockResolvedValue(heldBy({ accountVerifiedAt: null }))

    const reason = await refusal(service.findOrCreateUserFromOAuth(profile()))

    expect(reason).toBe('account_not_verified')
    expect(data.oAuthAccount.create).not.toHaveBeenCalled()
  })

  it('links a verified provider address to an account that verified that address', async () => {
    data.email.findFirst.mockResolvedValue(heldBy({ accountVerifiedAt: new Date() }))

    const user = await service.findOrCreateUserFromOAuth(profile())

    expect(user).toMatchObject({ id: 'existing' })
    expect(data.oAuthAccount.create).toHaveBeenCalled()
  })
})

describe('chooseGitHubEmail', () => {
  it('prefers the public profile address, with its verified flag', () => {
    expect(
      chooseGitHubEmail('Me@Example.com', [
        { email: 'primary@example.com', primary: true, verified: true },
        { email: 'me@example.com', primary: false, verified: false },
      ]),
    ).toEqual({ email: 'me@example.com', verified: false })
  })

  it('falls back to the primary verified address, then the first', () => {
    expect(
      chooseGitHubEmail(null, [
        { email: 'a@example.com', primary: false, verified: true },
        { email: 'b@example.com', primary: true, verified: true },
      ]),
    ).toEqual({ email: 'b@example.com', verified: true })
    expect(
      chooseGitHubEmail(undefined, [{ email: 'a@example.com', primary: false, verified: false }]),
    ).toEqual({ email: 'a@example.com', verified: false })
  })

  it('treats a profile address with no list as unverified, and nothing as nothing', () => {
    expect(chooseGitHubEmail('me@example.com', [])).toEqual({
      email: 'me@example.com',
      verified: false,
    })
    expect(chooseGitHubEmail(null, [])).toBeNull()
  })
})
