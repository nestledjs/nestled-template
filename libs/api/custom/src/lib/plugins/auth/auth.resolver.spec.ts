import {
  ACCESS_POLICY_KEY,
  GqlThrottlerGuard,
  LOGIN_THROTTLE_KEY,
} from '@nestled-template/api/utils'
import { ConfigService } from '@nestjs/config'
import { AuthResolver } from './auth.resolver'
import { AuthStatus } from './dto'
import { trappedSignupAnswer } from './models'
import { AuthService } from './auth.service'
import { OAuthService } from './oauth.service'
import { SessionService } from './session.service'
import { OAuthProvider } from './dto'

jest.mock('./oauth.service', () => ({
  OAuthService: class OAuthService {},
}))

describe('AuthResolver', () => {
  let resolver: AuthResolver
  let authService: jest.Mocked<AuthService>
  let oauthService: jest.Mocked<OAuthService>
  let sessionService: jest.Mocked<SessionService>
  let config: jest.Mocked<ConfigService>
  let context: any

  const sessionInfo = { ipAddress: '127.0.0.1', userAgent: 'vitest' }
  const user = { id: 'user-1', isSuperAdmin: false } as any
  const token = { token: 'jwt-token', user } as any

  beforeEach(() => {
    authService = {
      validateUser: jest.fn().mockResolvedValue(user),
      updateMyProfile: jest.fn().mockResolvedValue(user),
      login: jest.fn().mockResolvedValue(token),
      complete2FALogin: jest.fn().mockResolvedValue(token),
      setCookie: jest.fn(),
      clearCookie: jest.fn(),
      logout: jest.fn().mockResolvedValue(undefined),
      getCookieName: jest.fn().mockReturnValue('__session'),
      verifyToken: jest.fn().mockReturnValue({ sessionId: 'session-1', userId: 'user-1' }),
      register: jest.fn().mockResolvedValue(token),
      registerWithInvitation: jest.fn().mockResolvedValue(token),
      forgotPassword: jest.fn().mockResolvedValue(true),
      resetPassword: jest.fn().mockResolvedValue(user),
      resendVerificationEmail: jest.fn().mockResolvedValue(true),
      verifyEmail: jest.fn().mockResolvedValue(user),
      emulateUser: jest.fn().mockResolvedValue(token),
      changeEmail: jest.fn().mockResolvedValue(true),
      requestAccountConfirmationCode: jest.fn().mockResolvedValue(true),
      verifyEmailChange: jest.fn().mockResolvedValue(user),
      changePassword: jest.fn().mockResolvedValue(true),
      endEmulation: jest.fn().mockResolvedValue(token),
      unlockAccount: jest.fn().mockResolvedValue(user),
      setup2FA: jest.fn().mockResolvedValue({ secret: 'secret', qrCode: 'qr' }),
      enable2FA: jest.fn().mockResolvedValue({ backupCodes: ['one'] }),
      disable2FA: jest.fn().mockResolvedValue(true),
      verify2FALogin: jest.fn().mockResolvedValue(true),
      getUserSessions: jest.fn().mockResolvedValue([{ id: 'session-1' }]),
      invalidateSession: jest.fn().mockResolvedValue(true),
      invalidateAllSessions: jest.fn().mockResolvedValue(2),
      getUserFromToken: jest.fn().mockResolvedValue(user),
      exportUserData: jest.fn().mockResolvedValue({ data: '{}' }),
      deleteUserAccount: jest.fn().mockResolvedValue(true),
      sendAccountSecurityNotice: jest.fn().mockResolvedValue(undefined),
      transferOrganizationOwnership: jest.fn().mockResolvedValue(true),
    } as any
    oauthService = {
      linkOAuthAccount: jest.fn().mockResolvedValue(undefined),
      unlinkOAuthAccount: jest.fn().mockResolvedValue(undefined),
    } as any
    sessionService = {
      extractSessionInfo: jest.fn().mockReturnValue(sessionInfo),
      invalidateSession: jest.fn().mockResolvedValue(true),
    } as any
    config = {
      get: jest.fn((key: string) => key === 'oauth.google.enabled'),
    } as any
    context = {
      req: {
        cookies: { __session: 'cookie-token' },
        headers: {},
      },
      res: {},
    }

    resolver = new AuthResolver(authService, oauthService, sessionService, config)
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('validates the current user and preserves emulation markers', async () => {
    authService.validateUser.mockResolvedValue({ id: 'user-1', email: 'ada@example.com' } as any)
    const emulatedUser = {
      id: 'user-1',
      isEmulating: true,
      originalAdminId: 'admin-1',
    } as any

    await expect(resolver.me(emulatedUser, {} as any)).resolves.toMatchObject({
      id: 'user-1',
      isEmulating: true,
      originalAdminId: 'admin-1',
    })
    expect(authService.validateUser).toHaveBeenCalledWith('user-1')
  })

  it('answers a deleted user with a 401, never a null me', async () => {
    authService.validateUser.mockResolvedValue(null as any)

    await expect(resolver.me({ id: 'gone' } as any, {} as any)).rejects.toMatchObject({
      status: 401,
    })
  })

  it('logs in with session metadata and skips cookies while 2FA is pending', async () => {
    const pending2FA = { requires2FA: true, tempToken: 'temp-token' } as any
    authService.login.mockResolvedValue(pending2FA)

    await expect(resolver.login(context, { email: 'ADA@EXAMPLE.COM' } as any)).resolves.toBe(
      pending2FA,
    )

    expect(sessionService.extractSessionInfo).toHaveBeenCalledWith(context.req)
    expect(authService.login).toHaveBeenCalledWith({ email: 'ADA@EXAMPLE.COM' }, sessionInfo)
    expect(authService.setCookie).not.toHaveBeenCalled()
  })

  it('a register answer without a token (a trapped submission) sets no cookie and is no error', async () => {
    const trapped = { token: null, status: 'SIGNED_IN', email: 'ada@example.com', user: null }
    authService.register.mockResolvedValueOnce(trapped as any)

    await expect(resolver.register(context, { email: 'ada@example.com' } as any)).resolves.toBe(
      trapped,
    )
    expect(authService.setCookie).not.toHaveBeenCalled()
  })

  it('an invitation registration awaiting verification gets its answer and no cookie', async () => {
    const pending = { token: null, status: 'VERIFICATION_REQUIRED', email: 'ada@example.com' }
    authService.registerWithInvitation.mockResolvedValueOnce(pending as any)

    await expect(
      resolver.registerWithInvitation(context, { invitationToken: 'invite-token' } as any),
    ).resolves.toBe(pending)
    expect(authService.setCookie).not.toHaveBeenCalled()
  })

  it('sets cookies after login, completed 2FA, registration, invitation registration, and emulation', async () => {
    await expect(resolver.login(context, { email: 'ada@example.com' } as any)).resolves.toBe(token)
    await expect(resolver.complete2FALogin(context, 'temp-token', '123456')).resolves.toBe(token)
    await expect(resolver.register(context, { email: 'ada@example.com' } as any)).resolves.toBe(
      token,
    )
    await expect(
      resolver.registerWithInvitation(context, { invitationToken: 'invite-token' } as any),
    ).resolves.toBe(token)
    await expect(
      resolver.emulateUser(
        context,
        { id: 'admin-1', authGeneration: 3 } as any,
        { userId: 'user-2' } as any,
      ),
    ).resolves.toBe(token)

    expect(authService.setCookie).toHaveBeenCalledTimes(5)
    expect(authService.complete2FALogin).toHaveBeenCalledWith('temp-token', '123456', sessionInfo)
    // The admin's generation comes from the row JwtStrategy loaded for this request.
    expect(authService.emulateUser).toHaveBeenCalledWith({ userId: 'user-2' }, 'admin-1', {
      sessionInfo,
      adminAuthGeneration: 3,
      // The cookie names another user's session, so it is not the admin's to end.
      replacedSessionId: undefined,
    })
  })

  describe('emulateUser ends the admin cookie session it replaces', () => {
    const admin = { id: 'admin-1', authGeneration: 0 } as any
    const emulate = () => resolver.emulateUser(context, admin, { userId: 'user-2' } as any)
    const replaced = () => authService.emulateUser.mock.calls[0][2]?.replacedSessionId

    it("passes the admin's cookie session when the request authenticated with it", async () => {
      authService.verifyToken.mockReturnValue({ sessionId: 'admin-session', userId: 'admin-1' })

      await emulate()

      // Expiry enforced: an expired cookie did not authenticate this request.
      expect(authService.verifyToken).toHaveBeenCalledWith('cookie-token')
      expect(replaced()).toBe('admin-session')
    })

    it('leaves a bearer-header client its session', async () => {
      authService.verifyToken.mockReturnValue({ sessionId: 'admin-session', userId: 'admin-1' })
      context.req.headers.authorization = 'Bearer header-token'

      await emulate()

      expect(replaced()).toBeUndefined()
    })

    it('ends nothing when there is no cookie, or the cookie is an emulation token', async () => {
      context.req.cookies = {}
      await emulate()
      expect(replaced()).toBeUndefined()

      jest.clearAllMocks()
      context.req.cookies = { __session: 'cookie-token' }
      authService.verifyToken.mockReturnValue({
        sessionId: 'emulation-session',
        userId: 'admin-1',
        isEmulating: true,
        originalAdminId: 'admin-0',
      })
      await emulate()
      expect(replaced()).toBeUndefined()
    })
  })

  it('rejects token-creating mutations when the service does not return a token', async () => {
    authService.login.mockResolvedValueOnce({ user } as any)
    await expect(resolver.login(context, {} as any)).rejects.toThrow('Unable to create login token')

    authService.complete2FALogin.mockResolvedValueOnce({ user } as any)
    await expect(resolver.complete2FALogin(context, 'temp', '000000')).rejects.toThrow(
      'Unable to complete 2FA login',
    )

    authService.register.mockResolvedValueOnce({ user } as any)
    await expect(resolver.register(context, {} as any)).rejects.toThrow('Unable to register')
  })

  it('answers a signup that needs verification with no session cookie and no user', async () => {
    const pending = { status: AuthStatus.VERIFICATION_REQUIRED, email: 'new@example.com' }
    authService.register.mockResolvedValueOnce(pending as any)

    await expect(resolver.register(context, {} as any)).resolves.toEqual(pending)
    expect(authService.setCookie).not.toHaveBeenCalled()
    expect(resolver.user(pending as any)).toBeNull()
  })

  it('logs out by invalidating the session from a cookie or bearer token and always clears cookies', async () => {
    await expect(resolver.logout(context)).resolves.toBe(true)

    context.req.cookies = {}
    context.req.headers.authorization = 'Bearer header-token'
    await expect(resolver.logout(context)).resolves.toBe(true)

    expect(authService.verifyToken).toHaveBeenNthCalledWith(1, 'cookie-token', {
      ignoreExpiration: true,
    })
    expect(authService.verifyToken).toHaveBeenNthCalledWith(2, 'header-token', {
      ignoreExpiration: true,
    })
    // Logout goes through AuthService so the session owner can be attributed in the audit log.
    expect(authService.logout).toHaveBeenCalledTimes(2)
    expect(authService.logout).toHaveBeenCalledWith('session-1', 'user-1')
    expect(authService.clearCookie).toHaveBeenCalledTimes(2)
  })

  describe('duplicate session cookies', () => {
    // A host-only and a parent-domain cookie with the same name both arrive in the Cookie header.
    // cookie-parser's req.cookies keeps the first; the resolver must use the one that verifies.
    const verifies = (valid: string) => (token: string) =>
      token === valid ? { sessionId: 'session-1', userId: 'user-1' } : null

    it.each([
      ['comes first', '__session=forged-newer; __session=valid-older'],
      ['comes last', '__session=valid-older; __session=forged-newer'],
    ])(
      'logs out the session that verifies when an unverifiable duplicate %s',
      async (_l, cookie) => {
        authService.verifyToken.mockImplementation(verifies('valid-older') as any)
        context.req.cookies = { __session: 'forged-newer' }
        context.req.headers = { cookie }

        await expect(resolver.logout(context)).resolves.toBe(true)

        expect(authService.logout).toHaveBeenCalledWith('session-1', 'user-1')
        expect(authService.verifyToken).toHaveBeenCalledWith('valid-older', {
          ignoreExpiration: true,
        })
      },
    )

    it('keeps the verified session as current when changing the password', async () => {
      authService.verifyToken.mockImplementation(verifies('valid-older') as any)
      context.req.cookies = { __session: 'forged-newer' }
      context.req.headers = { cookie: '__session=forged-newer; __session=valid-older' }

      await resolver.changePassword(context, user, {
        currentPassword: 'a',
        newPassword: 'b',
      } as any)

      expect(authService.changePassword).toHaveBeenCalledWith(
        user.id,
        expect.anything(),
        sessionInfo,
        'session-1',
      )
    })
  })

  it("ends an emulation token's session as the emulating admin's", async () => {
    authService.verifyToken.mockReturnValueOnce({
      sessionId: 'emulation-session',
      userId: 'user-2',
      isEmulating: true,
      originalAdminId: 'admin-1',
    })

    await expect(resolver.logout(context)).resolves.toBe(true)
    expect(authService.logout).toHaveBeenCalledWith('emulation-session', 'admin-1')
  })

  it('ends no session for a token whose signature does not verify, and still clears the cookie', async () => {
    authService.verifyToken.mockReturnValueOnce(null)

    await expect(resolver.logout(context)).resolves.toBe(true)
    expect(authService.logout).not.toHaveBeenCalled()
    expect(authService.clearCookie).toHaveBeenCalledTimes(1)
  })

  it('clears the cookie even when session invalidation fails, and still reports the error', async () => {
    authService.logout.mockRejectedValueOnce(new Error('Record to update not found'))

    await expect(resolver.logout(context)).rejects.toThrow('Record to update not found')
    expect(authService.clearCookie).toHaveBeenCalledTimes(1)
  })

  it('normalizes password recovery inputs and delegates account mutations with session data', async () => {
    await resolver.forgotPassword(context, { email: ' ADA@EXAMPLE.COM ' } as any)
    await resolver.resetPassword(context, { password: 'new-secret', token: 'reset-token' } as any)
    await resolver.changeEmail(context, user, {
      newEmail: 'new@example.com',
      currentPassword: 'current-password',
    } as any)
    await resolver.changePassword(context, user, { currentPassword: 'old' } as any)

    expect(authService.forgotPassword).toHaveBeenCalledWith(
      'ada@example.com',
      sessionInfo,
      undefined,
    )
    expect(authService.resetPassword).toHaveBeenCalledWith('new-secret', 'reset-token', sessionInfo)
    // The confirmation travels with the change: the service refuses the change without it.
    expect(authService.changeEmail).toHaveBeenCalledWith('user-1', 'new@example.com', sessionInfo, {
      currentPassword: 'current-password',
      emailCode: undefined,
    })
    expect(authService.changePassword).toHaveBeenCalledWith(
      'user-1',
      { currentPassword: 'old' },
      sessionInfo,
      'session-1',
    )
  })

  it('updates only the authenticated user profile', async () => {
    const input = { firstName: 'Ada', lastName: 'Lovelace', displayName: 'ada.lovelace' }

    await expect(resolver.updateMyProfile(user, input)).resolves.toBe(user)

    expect(authService.updateMyProfile).toHaveBeenCalledWith('user-1', input)
  })

  it('ends emulation only for emulated sessions with a cookie token', async () => {
    await expect(
      resolver.endEmulation(
        { id: 'user-1', isEmulating: true, originalAdminId: 'admin-1' } as any,
        context,
      ),
    ).resolves.toBe(token)

    await expect(resolver.endEmulation(user, context)).rejects.toThrow(
      'Not currently emulating a user',
    )

    context.req.cookies = {}
    await expect(
      resolver.endEmulation(
        { id: 'user-1', isEmulating: true, originalAdminId: 'admin-1' } as any,
        context,
      ),
    ).rejects.toThrow('No authentication token found')

    expect(authService.endEmulation).toHaveBeenCalledWith('cookie-token', sessionInfo)
  })

  // The role gate used to be an inline `if (!user.isSuperAdmin) throw` in the resolver body:
  // invisible to tooling, and it raised a bare Error rather than a Forbidden. It is declarative
  // metadata now, so assert the declaration — that is what actually enforces the restriction.
  // The limits on the second factor are declared on the operation; a guard runs once per field of
  // a GraphQL document, so several attempts in one request are counted one by one.
  it('puts the 2FA step of sign-in under the login rate limit', () => {
    const handler = AuthResolver.prototype.complete2FALogin

    expect(Reflect.getMetadata(LOGIN_THROTTLE_KEY, handler)).toBe(true)
    expect(Reflect.getMetadata('__guards__', handler)).toContain(GqlThrottlerGuard)
  })

  it('passes the hand-off token on, so its attempts are counted against it', async () => {
    authService.complete2FALogin = jest.fn().mockResolvedValue(token) as any

    await resolver.complete2FALogin(context, 'temp-token', '123456')

    expect(authService.complete2FALogin).toHaveBeenCalledWith('temp-token', '123456', sessionInfo)
  })

  it('declares the platform permission that restricts account unlocks', () => {
    const policy = Reflect.getMetadata(ACCESS_POLICY_KEY, AuthResolver.prototype.unlockAccount)

    expect(policy).toEqual({
      scope: 'platform',
      permissions: ['platform.users.manage'],
      match: 'any',
    })
  })

  it('unlocks the requested account and records the session', async () => {
    await expect(resolver.unlockAccount(context, 'locked-user')).resolves.toBe(user)
    expect(authService.unlockAccount).toHaveBeenCalledWith('locked-user', sessionInfo)
  })

  describe('requestAccountConfirmationCode', () => {
    it('mails no code to an emulated session: staff cannot confirm as the owner', async () => {
      await expect(
        resolver.requestAccountConfirmationCode({ ...user, isEmulating: true } as any, context),
      ).rejects.toThrow(/while emulating a user/)
      expect(authService.requestAccountConfirmationCode).not.toHaveBeenCalled()
    })

    it('mails no code to a request authenticated with an API token', async () => {
      context.req.apiTokenId = 'token-1'

      await expect(resolver.requestAccountConfirmationCode(user, context)).rejects.toThrow(
        /signed-in session, not an API token/,
      )
      expect(authService.requestAccountConfirmationCode).not.toHaveBeenCalled()
    })
  })

  it('delegates 2FA and OAuth account workflows', async () => {
    await resolver.setup2FA(user)
    await resolver.enable2FA(context, user, { code: '123456', emailCode: '482913' } as any)
    await resolver.requestAccountConfirmationCode(user, context)
    await resolver.disable2FA(context, user, { code: '654321' } as any)
    await resolver.verify2FACode(user, { code: '111111' } as any)
    // The generation the session was authenticated at: the link is written only while it holds.
    await resolver.linkOAuthAccount({ ...user, authGeneration: 3 } as any, {
      provider: OAuthProvider.GOOGLE,
      token: 'oauth-token',
    })
    await resolver.unlinkOAuthAccount(user, { provider: OAuthProvider.GITHUB })

    expect(authService.setup2FA).toHaveBeenCalledWith('user-1')
    expect(authService.enable2FA).toHaveBeenCalledWith('user-1', '123456', sessionInfo, {
      currentPassword: undefined,
      emailCode: '482913',
    })
    expect(authService.requestAccountConfirmationCode).toHaveBeenCalledWith('user-1')
    expect(authService.disable2FA).toHaveBeenCalledWith('user-1', { code: '654321' }, sessionInfo)
    expect(authService.verify2FALogin).toHaveBeenCalledWith('user-1', '111111')
    expect(oauthService.linkOAuthAccount).toHaveBeenCalledWith(
      'user-1',
      OAuthProvider.GOOGLE,
      'oauth-token',
      3,
    )
    expect(oauthService.unlinkOAuthAccount).toHaveBeenCalledWith('user-1', OAuthProvider.GITHUB)
    // The account's address is told that a new way in exists.
    expect(authService.sendAccountSecurityNotice).toHaveBeenCalledTimes(1)
    expect(authService.sendAccountSecurityNotice).toHaveBeenCalledWith(
      'user-1',
      'A Google account can now sign in to your account',
      expect.stringContaining('unlink it'),
    )
  })

  it('sends no notice when the provider account could not be linked', async () => {
    oauthService.linkOAuthAccount.mockRejectedValueOnce(new Error('already linked'))

    await expect(
      resolver.linkOAuthAccount(user, { provider: OAuthProvider.GITHUB, token: 'oauth-token' }),
    ).rejects.toThrow('already linked')
    expect(authService.sendAccountSecurityNotice).not.toHaveBeenCalled()
  })

  it('reports enabled OAuth providers from configuration', () => {
    expect(resolver.availableOAuthProviders()).toEqual([
      { provider: OAuthProvider.GOOGLE, enabled: true, name: 'Google' },
    ])
    expect(config.get).toHaveBeenCalledWith('oauth.google.enabled')
    expect(config.get).toHaveBeenCalledWith('oauth.github.enabled')
  })

  it('uses the current session when listing or invalidating sessions', async () => {
    await expect(resolver.getUserSessions(context, user)).resolves.toEqual([{ id: 'session-1' }])
    await expect(
      resolver.changePassword(context, user, {
        currentPassword: 'OldPassword123!',
        newPassword: 'NewPassword123!',
      }),
    ).resolves.toBe(true)
    await expect(resolver.invalidateSession(user, 'session-2')).resolves.toBe(true)
    await expect(resolver.invalidateAllSessions(context, user)).resolves.toBe(2)

    expect(authService.getUserSessions).toHaveBeenCalledWith('user-1', 'session-1')
    expect(authService.changePassword).toHaveBeenCalledWith(
      'user-1',
      {
        currentPassword: 'OldPassword123!',
        newPassword: 'NewPassword123!',
      },
      sessionInfo,
      'session-1',
    )
    expect(authService.invalidateSession).toHaveBeenCalledWith('user-1', 'session-2')
    expect(authService.invalidateAllSessions).toHaveBeenCalledWith('user-1', 'session-1')
  })

  it('resolves auth token users and protects incomplete tokens', async () => {
    expect(resolver.user({ requires2FA: true } as any)).toBeNull()
    expect(() => resolver.user({} as any)).toThrow('No AuthToken for resolved user')
    await expect(resolver.user({ token: 'jwt-token' } as any)).resolves.toBe(user)

    expect(authService.getUserFromToken).toHaveBeenCalledWith('jwt-token')
  })

  it('resolves no user, and no error, for a register the form traps refused', () => {
    // The web register mutation selects `user`; an error here would tell a bot it was caught and
    // show a person whose browser autofilled the honeypot a cryptic failure.
    const trapped = trappedSignupAnswer('ada@example.com')

    expect(resolver.user(trapped)).toBeNull()
    expect(authService.getUserFromToken).not.toHaveBeenCalled()
    // Nothing in the answer itself says it was trapped: it serializes as a token-less signup.
    expect(JSON.parse(JSON.stringify(trapped))).toEqual({
      status: AuthStatus.SIGNED_IN,
      email: 'ada@example.com',
      token: null,
      user: null,
    })
  })

  it('still refuses a token-less SIGNED_IN answer that the form traps did not build', () => {
    expect(() =>
      resolver.user({ status: AuthStatus.SIGNED_IN, email: 'ada@example.com', token: null } as any),
    ).toThrow('No AuthToken for resolved user')
  })

  it('delegates verification and data ownership operations', async () => {
    await resolver.resendVerificationEmail(context, 'ada@example.com')
    await resolver.verifyEmail({ token: 'verify-token' } as any)
    await resolver.verifyEmailChange('change-token')
    await resolver.exportUserData(user)
    await resolver.deleteUserAccount(user)
    await resolver.transferOrganizationOwnership(user, {
      organizationId: 'org-1',
      newOwnerUserId: 'user-2',
    } as any)

    expect(authService.resendVerificationEmail).toHaveBeenCalledWith(
      'ada@example.com',
      undefined,
      sessionInfo,
    )
    expect(authService.verifyEmail).toHaveBeenCalledWith('verify-token')
    expect(authService.verifyEmailChange).toHaveBeenCalledWith('change-token')
    expect(authService.exportUserData).toHaveBeenCalledWith('user-1')
    expect(authService.deleteUserAccount).toHaveBeenCalledWith('user-1')
    expect(authService.transferOrganizationOwnership).toHaveBeenCalledWith(
      'user-1',
      'org-1',
      'user-2',
    )
  })
})
