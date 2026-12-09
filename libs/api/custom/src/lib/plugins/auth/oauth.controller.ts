import { Controller, Get, Logger, Query, Res, BadRequestException, Req } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Request, Response } from 'express'
import { OAuthService, OAuthSignInRefused, type OAuthUserProfile } from './oauth.service'
import { AuthService } from './auth.service'
import { SessionService } from './session.service'
import { Public, requestCookieValues } from '@nestled-template/api/utils'
import { isAwaitingEmailVerification } from '../../shared/account-verification'
import {
  issueOAuthState,
  OAUTH_STATE_TTL_MS,
  oauthNonceFor,
  oauthStateCookieName,
  oauthStateCookieOptions,
  oauthStateMatches,
  type OAuthRedirectProvider,
} from './oauth-state'

// NOTE: the app sets a global prefix of `api` (see apps/api/src/main.ts). This controller must
// therefore be mounted at `auth` (NOT `api/auth`) so its routes register at `/api/auth/...` —
// matching the redirect_uri-building code below, the `.env.example` callback URLs, and the
// `/api/auth` entry in main.ts's VALID_API_PREFIXES whitelist. Using `api/auth` here double-prefixes
// every route to `/api/api/auth/...`, which 404s and breaks all OAuth logins.
// Provider redirects arrive before a session exists.
@Public()
@Controller('auth')
export class OAuthController {
  private readonly logger = new Logger(OAuthController.name)

  constructor(
    private readonly oauthService: OAuthService,
    private readonly authService: AuthService,
    private readonly sessionService: SessionService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Google OAuth callback
   * URL: /api/auth/google/callback?code=...&state=...
   */
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('error') error: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.handleCallback(res, req, 'google', { error, code, state }, async () => {
      const idToken = await this.oauthService.exchangeGoogleCodeForIdToken(code)
      // The ID token must carry the nonce derived from this browser's state.
      return this.oauthService.verifyGoogleToken(idToken, oauthNonceFor(state))
    })
  }

  /**
   * GitHub OAuth callback
   * URL: /api/auth/github/callback?code=...&state=...
   */
  @Get('github/callback')
  async githubCallback(
    @Query('code') code: string,
    @Query('error') error: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    return this.handleCallback(res, req, 'github', { error, code, state }, () =>
      this.oauthService.verifyGitHubCode(code),
    )
  }

  /**
   * Shared provider-callback flow. Both providers run the identical post-profile sequence, so it
   * lives here — in particular the 2FA gate below, which must not be possible to apply to one
   * provider and forget on the other.
   *
   * It starts with the `state` check: the callback is honoured only in the browser that started
   * the sign-in (see oauth-state.ts). Without it, a callback URL prepared with someone else's
   * provider account would sign this browser in to that account.
   */
  private async handleCallback(
    res: Response,
    req: Request,
    provider: OAuthRedirectProvider,
    query: { error: string; code: string; state: string },
    resolveProfile: () => Promise<OAuthUserProfile>,
  ) {
    const { error, code, state } = query
    const siteUrl = this.config.get<string>('siteUrl') || 'http://localhost:4200'

    // Single use: the cookie is read once and cleared whatever happens next, so a callback URL
    // cannot be replayed in this browser.
    const stateCookies = requestCookieValues(req, this.stateCookieName(provider))
    res.clearCookie(this.stateCookieName(provider), this.stateCookieOptions())

    // `error` arrives from the provider redirect and is attacker-influenceable. Build the query
    // string with URLSearchParams so an `&`, `#` or `?` in it cannot append or truncate
    // parameters on the URL we hand back to the browser.
    const errorRedirect = (reason: string) =>
      res.redirect(
        `${siteUrl}/auth/oauth-error?${new URLSearchParams({ provider, error: reason })}`,
      )

    try {
      if (error) {
        return errorRedirect(error)
      }

      if (!oauthStateMatches(this.stateSecret(), provider, state, stateCookies)) {
        if (stateCookies.length === 0) {
          // The usual cause is a setup one, not an attack: the sign-in link does not go through
          // this API's own /authorize route (which sets the cookie), or goes through another
          // host than the callback URL registered with the provider.
          this.logger.warn(
            `${provider} sign-in callback arrived without its state cookie; refused. ` +
              `Sign-in must start at /api/auth/${provider}/authorize on the host the callback returns to.`,
          )
        }
        return errorRedirect('invalid_state')
      }

      if (!code) {
        throw new BadRequestException('No authorization code provided')
      }

      const profile = await resolveProfile()

      // Find or create user. A new account passes the signup checks, keyed by the same client
      // address the signup rate limit uses (req.ip, see GqlThrottlerGuard).
      const user = await this.oauthService.findOrCreateUserFromOAuth(profile, undefined, {
        ipAddress: req.ip ?? req.socket?.remoteAddress,
      })

      // A disabled account cannot sign in by any route, password or provider.
      if (user.isActive === false) {
        return errorRedirect('account_disabled')
      }

      // A new account whose address the provider did not verify verifies it by email first, like
      // a password signup: no session until then. The link goes out again on each attempt (at most
      // once per window).
      if (this.authService.isEmailVerificationRequired() && isAwaitingEmailVerification(user)) {
        await this.authService.resendVerificationForSignInAttempt(user)
        return errorRedirect('email_not_verified')
      }

      // A verified OAuth identity is only the FIRST factor. Users who enabled 2FA must still be
      // challenged for it, exactly as in the password login path — otherwise anyone holding the
      // provider account (or a provider session on a shared machine) gets in with the second
      // factor skipped. Mint the short-lived hand-off token and bounce to the login page's 2FA
      // step; no session row and no auth cookie exist until complete2FALogin succeeds.
      if (user.twoFactorEnabled) {
        const tempToken = this.authService.createTemp2FAToken(user)
        const params = new URLSearchParams({ oauth_2fa: tempToken, provider })
        return res.redirect(`${siteUrl}/login?${params.toString()}`)
      }

      // Extract session info from request
      const sessionInfo = this.sessionService.extractSessionInfo(req)

      // Create session (sign JWT token)
      const authPayload = await this.authService.signUser(user, false, undefined, sessionInfo)

      if (!authPayload.token) {
        throw new BadRequestException('Failed to issue session token')
      }

      // Set auth cookie
      this.authService.setCookie(res, authPayload.token)

      // Redirect to frontend
      return res.redirect(`${siteUrl}/auth/oauth-success`)
    } catch (err) {
      if (err instanceof OAuthSignInRefused) {
        return errorRedirect(err.reason)
      }
      console.error(`${provider} OAuth error:`, err)
      return errorRedirect('authentication_failed')
    }
  }

  /**
   * Get OAuth authorization URL for Google
   * URL: /api/auth/google/authorize
   */
  @Get('google/authorize')
  async googleAuthorize(@Res() res: Response) {
    const apiUrl = this.config.get<string>('apiUrl') || 'http://localhost:3000'
    const redirectUri = `${apiUrl}/api/auth/google/callback`
    // Built before the cookie is set: an unconfigured provider answers 400 and sets nothing.
    const { state, cookieValue } = issueOAuthState(this.stateSecret(), 'google')
    const authUrl = this.oauthService.generateGoogleAuthorizationUrl(redirectUri, {
      state,
      nonce: oauthNonceFor(state),
    })
    this.setStateCookie(res, 'google', cookieValue)

    return res.redirect(authUrl)
  }

  /**
   * Get OAuth authorization URL for GitHub
   * URL: /api/auth/github/authorize
   */
  @Get('github/authorize')
  async githubAuthorize(@Res() res: Response) {
    if (!this.oauthService.isGitHubConfigured()) {
      throw new BadRequestException('GitHub OAuth is not configured')
    }

    const apiUrl = this.config.get<string>('apiUrl') || 'http://localhost:3000'
    const redirectUri = `${apiUrl}/api/auth/github/callback`
    const { state, cookieValue } = issueOAuthState(this.stateSecret(), 'github')
    const authUrl = this.oauthService.generateGitHubAuthorizationUrl(redirectUri, state)
    this.setStateCookie(res, 'github', cookieValue)

    return res.redirect(authUrl)
  }

  private setStateCookie(res: Response, provider: OAuthRedirectProvider, value: string): void {
    res.cookie(this.stateCookieName(provider), value, {
      ...this.stateCookieOptions(),
      maxAge: OAUTH_STATE_TTL_MS,
    })
  }

  /** `secure` follows the session cookie, so the state cookie works wherever sign-in does. */
  private secureCookies(): boolean {
    const session = this.config.get<{ options?: { secure?: boolean } }>('api.cookie')
    return session?.options?.secure === true
  }

  private stateCookieOptions() {
    return oauthStateCookieOptions(this.secureCookies())
  }

  private stateCookieName(provider: OAuthRedirectProvider): string {
    return oauthStateCookieName(provider, this.secureCookies())
  }

  /** The key the state cookie is signed with: the API's signing secret. */
  private stateSecret(): string {
    const secret = this.config.get<string>('JWT_SECRET') ?? process.env['JWT_SECRET']
    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not set')
    }
    return secret
  }
}
