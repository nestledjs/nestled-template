import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Request, Response } from 'express'
import { OAuthController } from './oauth.controller'
import { OAuthService, OAuthSignInRefused } from './oauth.service'
import { AuthService } from './auth.service'
import { SessionService } from './session.service'
import { issueOAuthState, oauthNonceFor, oauthStateCookieName } from './oauth-state'

// Mock the ESM modules that cause Jest issues (see oauth.service.spec.ts). The controller pulls
// oauth.service into the module graph, so these are required here too.
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({ createToken: jest.fn() })),
}))

const SITE_URL = 'https://app.example.com'
// The config mock answers every key with SITE_URL, the signing secret included.
const STATE_SECRET = SITE_URL

/** A request from the browser that started a `provider` sign-in, and the state it was given. */
function startedSignIn(provider: 'google' | 'github'): { req: Request; state: string } {
  const { state, cookieValue } = issueOAuthState(STATE_SECRET, provider)
  const req = {
    headers: { cookie: `${oauthStateCookieName(provider, false)}=${cookieValue}` },
  } as unknown as Request
  return { req, state }
}

describe('OAuthController', () => {
  let controller: OAuthController
  let oauthService: jest.Mocked<
    Pick<
      OAuthService,
      | 'exchangeGoogleCodeForIdToken'
      | 'verifyGoogleToken'
      | 'verifyGitHubCode'
      | 'findOrCreateUserFromOAuth'
      | 'generateGoogleAuthorizationUrl'
      | 'generateGitHubAuthorizationUrl'
      | 'isGitHubConfigured'
    >
  >
  let authService: jest.Mocked<
    Pick<
      AuthService,
      | 'signUser'
      | 'setCookie'
      | 'createTemp2FAToken'
      | 'isEmailVerificationRequired'
      | 'resendVerificationForSignInAttempt'
    >
  >
  let sessionService: jest.Mocked<Pick<SessionService, 'extractSessionInfo'>>
  let res: jest.Mocked<Pick<Response, 'redirect' | 'cookie' | 'clearCookie'>>
  let secureCookies: boolean

  // Each provider resolves its own profile, so a provider-specific bug in
  // findOrCreateUserFromOAuth cannot hide behind a shared fixture.
  const googleProfile = { provider: 'google', providerUserId: 'g-1', email: 'a@example.com' }
  const githubProfile = { provider: 'github', providerUserId: 'h-1', email: 'a@example.com' }

  beforeEach(() => {
    oauthService = {
      exchangeGoogleCodeForIdToken: jest.fn().mockResolvedValue('id-token'),
      verifyGoogleToken: jest.fn().mockResolvedValue(googleProfile),
      verifyGitHubCode: jest.fn().mockResolvedValue(githubProfile),
      findOrCreateUserFromOAuth: jest.fn(),
      generateGoogleAuthorizationUrl: jest.fn().mockReturnValue('https://accounts.example/google'),
      generateGitHubAuthorizationUrl: jest.fn().mockReturnValue('https://accounts.example/github'),
      isGitHubConfigured: jest.fn().mockReturnValue(true),
    } as any

    authService = {
      signUser: jest.fn().mockResolvedValue({ token: 'session-jwt', user: { id: 'u-1' } }),
      setCookie: jest.fn(),
      createTemp2FAToken: jest.fn().mockReturnValue('temp-2fa-jwt'),
      isEmailVerificationRequired: jest.fn().mockReturnValue(true),
      resendVerificationForSignInAttempt: jest.fn().mockResolvedValue(undefined),
    } as any

    sessionService = { extractSessionInfo: jest.fn().mockReturnValue({ ip: '127.0.0.1' }) } as any
    res = { redirect: jest.fn(), cookie: jest.fn(), clearCookie: jest.fn() } as any

    // Answers every key with SITE_URL, so the session cookie is not `secure` (plain HTTP): the
    // state cookie then has its bare name. `secureCookies` switches to an HTTPS deployment.
    secureCookies = false
    const config = {
      get: jest.fn((key: string) =>
        key === 'api.cookie' && secureCookies ? { options: { secure: true } } : SITE_URL,
      ),
    } as unknown as ConfigService

    controller = new OAuthController(
      oauthService as unknown as OAuthService,
      authService as unknown as AuthService,
      sessionService as unknown as SessionService,
      config,
    )
  })

  /** The provider's callback, with whatever `code`, `error` and `state` the redirect carries. */
  function callback(
    provider: 'google' | 'github',
    query: { code?: string; error?: string; state?: string },
    request: Request,
  ) {
    const args = [query.code ?? '', query.error ?? '', query.state ?? ''] as const
    return provider === 'google'
      ? controller.googleCallback(...args, request, res as unknown as Response)
      : controller.githubCallback(...args, request, res as unknown as Response)
  }

  describe.each([['google' as const], ['github' as const]])('%s callback', provider => {
    let req: Request
    let state: string
    beforeEach(() => {
      ;({ req, state } = startedSignIn(provider))
    })
    // A callback in the browser that started the sign-in, carrying the state it was given.
    const invoke = (_c: OAuthController, _r: Response, request: Request) =>
      callback(provider, { code: 'code-1', state }, request)

    function expectRefusedAsInvalidState() {
      expect(oauthService.exchangeGoogleCodeForIdToken).not.toHaveBeenCalled()
      expect(oauthService.verifyGitHubCode).not.toHaveBeenCalled()
      expect(oauthService.findOrCreateUserFromOAuth).not.toHaveBeenCalled()
      expect(authService.signUser).not.toHaveBeenCalled()
      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/auth/oauth-error?provider=${provider}&error=invalid_state`,
      )
    }

    it('refuses a callback in a browser that did not start the sign-in', async () => {
      await callback(provider, { code: 'code-1', state }, { headers: {} } as unknown as Request)

      expectRefusedAsInvalidState()
    })

    it('logs a warning, without the code or the state, when the state cookie is missing', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

      await callback(provider, { code: 'code-1', state }, { headers: {} } as unknown as Request)

      expect(warn).toHaveBeenCalledTimes(1)
      const line = String(warn.mock.calls[0][0])
      expect(line).toContain(`/api/auth/${provider}/authorize`)
      expect(line).not.toContain('code-1')
      expect(line).not.toContain(state)
      warn.mockRestore()
    })

    it('does not log that warning for a cookie that is present but does not match', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const other = startedSignIn(provider)

      await callback(provider, { code: 'code-1', state: other.state }, req)

      expectRefusedAsInvalidState()
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    describe('over HTTPS', () => {
      beforeEach(() => {
        secureCookies = true
      })

      const hostCookie = oauthStateCookieName(provider, true)

      it('honours the state only from the __Host- cookie', async () => {
        oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
          id: 'u-1',
          twoFactorEnabled: false,
        } as never)
        const issued = issueOAuthState(STATE_SECRET, provider)
        const request = {
          headers: { cookie: `${hostCookie}=${issued.cookieValue}` },
        } as unknown as Request

        await callback(provider, { code: 'code-1', state: issued.state }, request)

        expect(hostCookie).toBe(`__Host-nestled_oauth_state_${provider}`)
        expect(oauthService.findOrCreateUserFromOAuth).toHaveBeenCalled()
        expect(res.clearCookie).toHaveBeenCalledWith(
          hostCookie,
          expect.objectContaining({ secure: true, path: '/' }),
        )
      })

      it('ignores a cookie under the bare name, which another host could have set', async () => {
        // The request `req` carries the state under the bare name.
        await callback(provider, { code: 'code-1', state }, req)

        expectRefusedAsInvalidState()
      })
    })

    it('refuses a callback that carries no state', async () => {
      await callback(provider, { code: 'code-1' }, req)

      expectRefusedAsInvalidState()
    })

    it('refuses a callback whose state is not the one this browser was given', async () => {
      const other = startedSignIn(provider)

      await callback(provider, { code: 'code-1', state: other.state }, req)

      expectRefusedAsInvalidState()
    })

    it('refuses a state cookie issued for the other provider', async () => {
      const otherProvider = provider === 'google' ? 'github' : 'google'
      const other = issueOAuthState(STATE_SECRET, otherProvider)
      const planted = {
        headers: { cookie: `${oauthStateCookieName(provider, false)}=${other.cookieValue}` },
      } as unknown as Request

      await callback(provider, { code: 'code-1', state: other.state }, planted)

      expectRefusedAsInvalidState()
    })

    it('refuses a state cookie that was not signed by this API', async () => {
      const forged = issueOAuthState('another-secret', provider)
      const planted = {
        headers: { cookie: `${oauthStateCookieName(provider, false)}=${forged.cookieValue}` },
      } as unknown as Request

      await callback(provider, { code: 'code-1', state: forged.state }, planted)

      expectRefusedAsInvalidState()
    })

    it('refuses when the browser holds more than one state cookie of the name', async () => {
      const other = issueOAuthState(STATE_SECRET, provider)
      const name = oauthStateCookieName(provider, false)
      const own = (req.headers as { cookie: string }).cookie
      const doubled = {
        headers: { cookie: `${name}=${other.cookieValue}; ${own}` },
      } as unknown as Request

      await callback(provider, { code: 'code-1', state: other.state }, doubled)

      expectRefusedAsInvalidState()
    })

    it('clears the state cookie on every callback, so it works once', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(res.clearCookie).toHaveBeenCalledWith(
        oauthStateCookieName(provider, false),
        expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }),
      )
    })

    it('resolves the profile from its own provider', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(oauthService.findOrCreateUserFromOAuth).toHaveBeenCalledWith(
        expect.objectContaining({ provider }),
        undefined,
        expect.objectContaining({ ipAddress: undefined }),
      )
    })

    it('encodes a hostile error value instead of letting it inject query parameters', async () => {
      // The provider controls `error`; an unencoded `&`/`#` would let it append or truncate
      // parameters on the URL handed back to the browser.
      const hostile = 'bad&oauth_2fa=forged#x'
      await callback(provider, { error: hostile, state }, req)

      // Express's redirect() is overloaded as (status, url), so the first arg types as number.
      const target = new URL(res.redirect.mock.calls[0][0] as unknown as string)
      expect(target.searchParams.get('error')).toBe(hostile)
      expect(target.searchParams.get('oauth_2fa')).toBeNull()
      expect(target.hash).toBe('')
    })

    it('refuses an inactive account without issuing a session or a 2FA challenge', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        isActive: false,
        twoFactorEnabled: true,
        authGeneration: 0,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(authService.signUser).not.toHaveBeenCalled()
      expect(authService.createTemp2FAToken).not.toHaveBeenCalled()
      expect(authService.setCookie).not.toHaveBeenCalled()
      const target = new URL(res.redirect.mock.calls[0][0] as unknown as string)
      expect(target.pathname).toBe('/auth/oauth-error')
      expect(target.searchParams.get('error')).toBe('account_disabled')
    })

    it('sends a verification link instead of a session when the provider did not verify the address', async () => {
      const user = { id: 'u-1', twoFactorEnabled: false, accountVerifiedAt: null }
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue(user as never)

      await invoke(controller, res as unknown as Response, req)

      expect(authService.signUser).not.toHaveBeenCalled()
      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(authService.createTemp2FAToken).not.toHaveBeenCalled()
      expect(authService.resendVerificationForSignInAttempt).toHaveBeenCalledWith(user)
      const target = new URL(res.redirect.mock.calls[0][0] as unknown as string)
      expect(target.pathname).toBe('/auth/oauth-error')
      expect(target.searchParams.get('error')).toBe('email_not_verified')
    })

    it('signs in an unverified account when verification is not required', async () => {
      authService.isEmailVerificationRequired.mockReturnValue(false)
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
        accountVerifiedAt: null,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(authService.setCookie).toHaveBeenCalledWith(res, 'session-jwt')
    })

    it('redirects with the reason when the signup checks refuse the sign-in', async () => {
      oauthService.findOrCreateUserFromOAuth.mockRejectedValue(
        new OAuthSignInRefused('email_not_accepted', 'disposable address'),
      )

      await invoke(controller, res as unknown as Response, req)

      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/auth/oauth-error?provider=${provider}&error=email_not_accepted`,
      )
    })

    it('challenges for 2FA instead of issuing a session when the user has 2FA enabled', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: true,
        authGeneration: 2,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      // The critical assertions: a verified OAuth identity alone must not mint a session.
      expect(authService.signUser).not.toHaveBeenCalled()
      expect(authService.setCookie).not.toHaveBeenCalled()

      // The whole row, so the temp token carries the user's auth generation.
      expect(authService.createTemp2FAToken).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'u-1', authGeneration: 2 }),
      )
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/login?oauth_2fa=temp-2fa-jwt&provider=${provider}`,
      )
    })

    it('completes the login normally when the user has no 2FA', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
      } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(authService.signUser).toHaveBeenCalled()
      expect(authService.setCookie).toHaveBeenCalledWith(res, 'session-jwt')
      expect(authService.createTemp2FAToken).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(`${SITE_URL}/auth/oauth-success`)
    })

    it('never sets a cookie when no session token was issued', async () => {
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
      } as never)
      authService.signUser.mockResolvedValue({ token: null, user: null } as never)

      await invoke(controller, res as unknown as Response, req)

      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/auth/oauth-error?provider=${provider}&error=authentication_failed`,
      )
    })

    it('redirects to the error page when the provider reports an error', async () => {
      await callback(provider, { error: 'access_denied', state }, req)

      expect(oauthService.findOrCreateUserFromOAuth).not.toHaveBeenCalled()
      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/auth/oauth-error?provider=${provider}&error=access_denied`,
      )
    })

    it('redirects to the error page when no authorization code is present', async () => {
      await callback(provider, { state }, req)

      expect(authService.setCookie).not.toHaveBeenCalled()
      expect(res.redirect).toHaveBeenCalledWith(
        `${SITE_URL}/auth/oauth-error?provider=${provider}&error=authentication_failed`,
      )
    })
  })

  it('checks the Google ID token against the nonce derived from the state', async () => {
    const { req, state } = startedSignIn('google')
    oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
      id: 'u-1',
      twoFactorEnabled: false,
    } as never)

    await callback('google', { code: 'code-1', state }, req)

    expect(oauthService.verifyGoogleToken).toHaveBeenCalledWith('id-token', oauthNonceFor(state))
  })

  describe('authorize', () => {
    /** The state the redirect carries must be the one the cookie holds, and it must verify. */
    async function expectBoundState(provider: 'google' | 'github', state: string) {
      const [name, value, options] = res.cookie.mock.calls[0] as unknown as [
        string,
        string,
        Record<string, unknown>,
      ]
      expect(name).toBe(oauthStateCookieName(provider, false))
      expect(options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' })
      expect(options['maxAge']).toBeGreaterThan(0)
      // What a browser requires of a __Host- cookie: Path=/ and no Domain.
      expect(options['domain']).toBeUndefined()
      expect(state.length).toBeGreaterThanOrEqual(43)

      // The pair works in a callback: the same browser, the same state.
      oauthService.findOrCreateUserFromOAuth.mockResolvedValue({
        id: 'u-1',
        twoFactorEnabled: false,
      } as never)
      const request = { headers: { cookie: `${name}=${value}` } } as unknown as Request
      await callback(provider, { code: 'code-1', state }, request)
      expect(authService.setCookie).toHaveBeenCalledWith(res, 'session-jwt')
    }

    it('sends Google a fresh state and nonce, and binds the state to the browser', async () => {
      await controller.googleAuthorize(res as unknown as Response)

      const [redirectUri, binding] = oauthService.generateGoogleAuthorizationUrl.mock.calls[0]
      expect(redirectUri).toContain('/api/auth/google/callback')
      expect(binding?.nonce).toBe(oauthNonceFor(binding?.state as string))
      expect(res.redirect).toHaveBeenCalledWith('https://accounts.example/google')
      await expectBoundState('google', binding?.state as string)
    })

    it('sends GitHub a fresh state, and binds it to the browser', async () => {
      await controller.githubAuthorize(res as unknown as Response)

      const [redirectUri, state] = oauthService.generateGitHubAuthorizationUrl.mock.calls[0]
      expect(redirectUri).toContain('/api/auth/github/callback')
      expect(res.redirect).toHaveBeenCalledWith('https://accounts.example/github')
      await expectBoundState('github', state)
    })

    it('issues a different state for every sign-in', async () => {
      await controller.githubAuthorize(res as unknown as Response)
      await controller.githubAuthorize(res as unknown as Response)

      const states = oauthService.generateGitHubAuthorizationUrl.mock.calls.map(call => call[1])
      expect(states[0]).not.toBe(states[1])
    })

    it('sets no state cookie when the provider is not configured', async () => {
      oauthService.isGitHubConfigured.mockReturnValue(false)

      await expect(controller.githubAuthorize(res as unknown as Response)).rejects.toThrow(
        'GitHub OAuth is not configured',
      )
      expect(res.cookie).not.toHaveBeenCalled()
    })
  })
})
