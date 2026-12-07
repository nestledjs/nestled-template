import {
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common'
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler'
import { ConfigService } from '@nestjs/config'
import { OAuth2Client } from 'google-auth-library'
import { OAuthApp } from '@octokit/oauth-app'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { API_ERROR_CODES, forbiddenWithCode } from '@nestled-template/api/utils'
import { OAuthProvider } from './dto'
import { recordAuditLog } from '../../shared/audit-log'
import { EmailHygieneService } from './signup-protection'

export interface OAuthUserProfile {
  provider: OAuthProvider
  providerUserId: string
  email: string
  /** The provider says the address is verified (Google's `email_verified`, GitHub's `verified`). */
  emailVerified: boolean
  name?: string
  picture?: string
}

/** Where a provider sign-in came from, for the signup checks on a new account. */
export interface OAuthSignInContext {
  ipAddress?: string
}

/**
 * A provider sign-in refused for a reason the user can act on. `reason` goes to the web's OAuth
 * error page as its `error` parameter.
 */
export class OAuthSignInRefused extends Error {
  constructor(
    readonly reason:
      | 'email_not_verified'
      | 'account_not_verified'
      | 'signup_disabled'
      | 'email_not_accepted'
      | 'too_many_attempts',
    message: string,
  ) {
    super(message)
    this.name = 'OAuthSignInRefused'
  }
}

type ThrottleSettings = { enabled: boolean; ttlSeconds: number; limit: number }

/**
 * The provider refused the token or code it was given. A 403 `OAUTH_PROVIDER_REJECTED`, never a 401:
 * `linkOAuthAccount` runs inside a signed-in session, and a 401 there would log the user out over a
 * failed provider check. (The sign-in callback catches every error and redirects to the OAuth error
 * page, so the type does not reach it.)
 */
function providerRejected(message: string): ForbiddenException {
  return forbiddenWithCode(API_ERROR_CODES.OAUTH_PROVIDER_REJECTED, message)
}

@Injectable()
export class OAuthService {
  private googleClient: OAuth2Client | null = null
  private githubApp: OAuthApp | null = null

  private readonly logger = new Logger(OAuthService.name)

  constructor(
    private readonly config: ConfigService,
    private readonly data: ApiCoreDataAccessService,
    @Optional() private readonly emailHygiene?: EmailHygieneService,
    @Optional()
    @Inject(ThrottlerStorage)
    private readonly throttlerStorage: ThrottlerStorage = new ThrottlerStorageService(),
  ) {
    this.initializeProviders()
  }

  private initializeProviders() {
    // Gate on the computed `enabled` flag (which rejects `.env.example` placeholder values like
    // `your-google-client-id`) rather than raw presence, so an uncommented placeholder does not
    // build a junk OAuth client that then fails at runtime.
    const googleClientId = this.config.get<string>('oauth.google.clientId')
    const googleClientSecret = this.config.get<string>('oauth.google.clientSecret')
    if (this.config.get<boolean>('oauth.google.enabled') && googleClientId && googleClientSecret) {
      this.googleClient = new OAuth2Client(googleClientId, googleClientSecret)
    }

    // Initialize GitHub OAuth
    const githubClientId = this.config.get<string>('oauth.github.clientId')
    const githubClientSecret = this.config.get<string>('oauth.github.clientSecret')
    if (this.config.get<boolean>('oauth.github.enabled') && githubClientId && githubClientSecret) {
      this.githubApp = new OAuthApp({
        clientType: 'oauth-app',
        clientId: githubClientId,
        clientSecret: githubClientSecret,
      })
    }
  }

  generateGoogleAuthorizationUrl(redirectUri: string): string {
    if (!this.googleClient) {
      throw new BadRequestException('Google OAuth is not configured')
    }

    return this.googleClient.generateAuthUrl({
      access_type: 'offline',
      scope: ['openid', 'email', 'profile'],
      redirect_uri: redirectUri,
    })
  }

  async exchangeGoogleCodeForIdToken(code: string): Promise<string> {
    if (!this.googleClient) {
      throw new BadRequestException('Google OAuth is not configured')
    }

    const { tokens } = await this.googleClient.getToken(code)
    if (!tokens.id_token) {
      throw new BadRequestException('No ID token received from Google')
    }

    return tokens.id_token
  }

  isGitHubConfigured(): boolean {
    return this.githubApp !== null
  }

  /**
   * Verify Google OAuth token and return user profile
   */
  async verifyGoogleToken(token: string): Promise<OAuthUserProfile> {
    if (!this.googleClient) {
      throw new BadRequestException('Google OAuth is not configured')
    }

    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken: token,
        audience: this.config.get<string>('oauth.google.clientId'),
      })

      const payload = ticket.getPayload()
      if (!payload?.sub || !payload.email) {
        throw providerRejected('Invalid Google token payload')
      }

      return {
        provider: OAuthProvider.GOOGLE,
        providerUserId: payload.sub,
        email: payload.email,
        // Only an explicit true: Google omits the claim, or sends false, for an address it has not
        // verified (a Workspace account can set any address).
        emailVerified: payload.email_verified === true,
        name: payload.name,
        picture: payload.picture,
      }
    } catch (error) {
      if (error instanceof ForbiddenException) throw error
      throw providerRejected('Invalid Google token')
    }
  }

  /**
   * Exchange GitHub code for access token and fetch user profile
   */
  async verifyGitHubCode(code: string): Promise<OAuthUserProfile> {
    if (!this.githubApp) {
      throw new BadRequestException('GitHub OAuth is not configured')
    }

    try {
      // Exchange code for token
      const { authentication } = await this.githubApp.createToken({
        code,
      })

      // Fetch user profile
      const response = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${authentication.token}`,
          Accept: 'application/json',
        },
      })

      if (!response.ok) {
        throw providerRejected('Failed to fetch GitHub user profile')
      }

      const githubUser = (await response.json()) as {
        id: number
        email?: string
        name?: string
        avatar_url?: string
        login: string
      }

      // The profile's `email` is the public one, which says nothing about verification. The emails
      // endpoint (the `user:email` scope) does: it is the only source of `verified`.
      const emails = await this.fetchGitHubEmails(authentication.token)
      const chosen = chooseGitHubEmail(githubUser.email, emails)

      if (!chosen) {
        throw providerRejected('GitHub account must have a verified email address')
      }

      return {
        provider: OAuthProvider.GITHUB,
        providerUserId: githubUser.id.toString(),
        email: chosen.email,
        emailVerified: chosen.verified,
        name: githubUser.name || githubUser.login,
        picture: githubUser.avatar_url,
      }
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) {
        throw error
      }
      throw providerRejected('Invalid GitHub authorization code')
    }
  }

  /** The account's addresses as GitHub reports them, or none when the request fails. */
  private async fetchGitHubEmails(accessToken: string): Promise<GitHubEmail[]> {
    const response = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    })
    if (!response.ok) return []
    const emails: unknown = await response.json()
    return Array.isArray(emails) ? (emails as GitHubEmail[]) : []
  }

  /**
   * Link OAuth account to existing user
   */
  async linkOAuthAccount(userId: string, provider: OAuthProvider, token: string): Promise<void> {
    let profile: OAuthUserProfile

    // Verify token and get profile
    if (provider === OAuthProvider.GOOGLE) {
      profile = await this.verifyGoogleToken(token)
    } else if (provider === OAuthProvider.GITHUB) {
      profile = await this.verifyGitHubCode(token)
    } else {
      throw new BadRequestException('Unsupported OAuth provider')
    }

    // Check if this OAuth account is already linked to another user
    const existingAccount = await this.data.oAuthAccount.findUnique({
      where: {
        provider_providerUserId: {
          provider,
          providerUserId: profile.providerUserId,
        },
      },
    })

    if (existingAccount) {
      if (existingAccount.userId === userId) {
        throw new ConflictException('This OAuth account is already linked to your account')
      }
      throw new ConflictException('This OAuth account is already linked to another user')
    }

    // Create OAuth account link
    const account = await this.data.oAuthAccount.create({
      data: {
        provider,
        providerUserId: profile.providerUserId,
        userId,
      },
    })

    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: account?.id ?? userId,
      entityType: 'OAuthAccount',
      action: 'OAUTH_ACCOUNT_LINKED',
      changes: { provider },
    })
  }

  /**
   * Unlink OAuth account from user
   */
  async unlinkOAuthAccount(userId: string, provider: OAuthProvider): Promise<void> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: {
        oAuthAccounts: true,
      },
    })

    if (!user) {
      throw new UnauthorizedException('User not found')
    }

    // Ensure user has a password or another OAuth provider before unlinking
    if (!user.password && user.oAuthAccounts.length <= 1) {
      throw new BadRequestException(
        'Cannot unlink the only authentication method. Please set a password first.',
      )
    }

    const account = user.oAuthAccounts.find(acc => acc.provider === provider)
    if (!account) {
      throw new BadRequestException('OAuth account not linked')
    }

    await this.data.oAuthAccount.delete({
      where: {
        id: account.id,
      },
    })

    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: account.id,
      entityType: 'OAuthAccount',
      action: 'OAUTH_ACCOUNT_UNLINKED',
      changes: { provider },
    })
  }

  /**
   * Find or create user from OAuth profile
   * Used during OAuth login flow
   *
   * - A known provider account signs in its user.
   * - An address that matches an existing account links to it only when the provider verified the
   *   address, and (with REQUIRE_EMAIL_VERIFICATION) only when that account has verified an email
   *   itself: otherwise whoever registered the address first, without proving it, would gain the
   *   provider sign-in, or the provider user would gain their account.
   * - A new account passes the signup checks a password signup does (public signup open, email
   *   hygiene, the per-IP signup limit); the provider's redirect stands in for the captcha. It
   *   starts out verified only when the provider verified the address.
   */
  async findOrCreateUserFromOAuth(
    profile: OAuthUserProfile,
    organizationId?: string,
    signIn: OAuthSignInContext = {},
  ) {
    // Check if OAuth account already exists
    const oAuthAccount = await this.data.oAuthAccount.findUnique({
      where: {
        provider_providerUserId: {
          provider: profile.provider,
          providerUserId: profile.providerUserId,
        },
      },
      include: {
        user: true,
      },
    })

    // If OAuth account exists, return the user
    if (oAuthAccount) {
      return oAuthAccount.user
    }

    // Check if user exists with this email
    let user = await this.data.user.findFirst({
      where: {
        emails: {
          some: {
            email: {
              equals: profile.email,
              mode: 'insensitive',
            },
          },
        },
      },
    })

    if (user) {
      this.assertMayLinkExistingAccount(profile, user)
    } else {
      await this.assertProviderSignupAllowed(profile, signIn)
      user = await this.createUserFromProfile(profile)

      // Create organization membership if organizationId provided
      if (organizationId) {
        // Get the default "Member" role for this organization
        const memberRole = await this.data.role.findFirst({
          where: {
            name: 'Member',
            organizationId,
          },
        })

        if (memberRole) {
          await this.data.organizationMember.create({
            data: {
              userId: user.id,
              organizationId,
              roleId: memberRole.id,
            },
          })
        }
      }
    }

    // Link OAuth account to user
    await this.data.oAuthAccount.create({
      data: {
        provider: profile.provider,
        providerUserId: profile.providerUserId,
        userId: user.id,
      },
    })

    return user
  }

  private emailVerificationRequired(): boolean {
    return this.config.get<boolean>('signupProtection.requireEmailVerification') ?? false
  }

  /** See findOrCreateUserFromOAuth: when an address match may sign in to an existing account. */
  private assertMayLinkExistingAccount(
    profile: OAuthUserProfile,
    user: { id: string; accountVerifiedAt?: Date | null },
  ): void {
    if (!profile.emailVerified) {
      throw new OAuthSignInRefused(
        'email_not_verified',
        `The ${profile.provider} account has not verified this email address`,
      )
    }
    if (this.emailVerificationRequired() && user.accountVerifiedAt === null) {
      throw new OAuthSignInRefused(
        'account_not_verified',
        'An account with this email exists but has not been verified yet',
      )
    }
  }

  /** The signup checks for a new account made by a provider sign-in. */
  private async assertProviderSignupAllowed(
    profile: OAuthUserProfile,
    signIn: OAuthSignInContext,
  ): Promise<void> {
    if (this.config.get<boolean>('signupProtection.publicSignupEnabled') === false) {
      throw new OAuthSignInRefused('signup_disabled', 'Public signup is closed')
    }

    const throttle = this.config.get<ThrottleSettings>('signupProtection.throttle')
    if (throttle?.enabled) {
      const ttl = throttle.ttlSeconds * 1000
      const { isBlocked } = await this.throttlerStorage.increment(
        `oauth-signup:${signIn.ipAddress ?? 'unknown'}`,
        ttl,
        throttle.limit,
        ttl,
        'signup',
      )
      if (isBlocked) {
        throw new OAuthSignInRefused('too_many_attempts', 'Too many signups from this address')
      }
    }

    try {
      await this.emailHygiene?.assertUsableForSignup(profile.email.trim().toLowerCase())
    } catch (error) {
      this.logger.warn(
        `Provider signup refused by the email checks: ${error instanceof Error ? error.message : 'unknown error'}`,
      )
      throw new OAuthSignInRefused(
        'email_not_accepted',
        error instanceof Error ? error.message : 'This email address is not accepted',
      )
    }
  }

  private async createUserFromProfile(profile: OAuthUserProfile) {
    // Generate unique display name from email
    const baseDisplayName = profile.name || profile.email.split('@')[0]
    let displayName = baseDisplayName
    let counter = 1

    // Ensure display name is unique
    while (await this.data.user.findUnique({ where: { displayName } })) {
      displayName = `${baseDisplayName}${counter}`
      counter++
    }

    const verified = profile.emailVerified
    return this.data.user.create({
      data: {
        displayName,
        // Verified only on the provider's word; otherwise the account verifies by email like any
        // other signup before it gets a session.
        emailValidated: verified,
        ...(verified && { accountVerifiedAt: new Date() }),
        emails: {
          create: {
            email: profile.email,
            primary: true,
            verified,
            emailType: 'PERSONAL',
          },
        },
        // No password for OAuth-only users
      },
    })
  }
}

type GitHubEmail = { email: string; primary: boolean; verified: boolean }

/**
 * The address a GitHub sign-in uses, and whether GitHub verified it: the profile's public address
 * when it is in the list, else the primary verified one, else the first listed. With no list, the
 * public address, unverified.
 */
export function chooseGitHubEmail(
  profileEmail: string | null | undefined,
  emails: GitHubEmail[],
): { email: string; verified: boolean } | null {
  const lower = profileEmail?.toLowerCase()
  const listed = lower ? emails.find(entry => entry.email.toLowerCase() === lower) : undefined
  const chosen =
    listed ?? emails.find(entry => entry.primary && entry.verified) ?? emails[0] ?? undefined
  if (chosen) return { email: chosen.email, verified: chosen.verified === true }
  return profileEmail ? { email: profileEmail, verified: false } : null
}
