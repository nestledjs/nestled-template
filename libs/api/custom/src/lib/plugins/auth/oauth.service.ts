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
import { timingSafeEqual } from 'node:crypto'
import { OAuth2Client } from 'google-auth-library'
import { OAuthApp } from '@octokit/oauth-app'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { API_ERROR_CODES, forbiddenWithCode } from '@nestled-template/api/utils'
import { OAuthProvider } from './dto'
import { EmailService } from '@nestled-template/api/integrations'
import type { Email as PrismaEmail, User as PrismaUser } from '@nestled-template/api/prisma'
import { recordAuditLog } from '../../shared/audit-log'
import { EmailHygieneService } from './signup-protection'
import {
  claimUnprovenAccount,
  UnprovenAccountChangedError,
  type UnprovenAccountClaimOutcome,
} from './claim-unproven-account'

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
      | 'too_many_attempts'
      | 'invalid_state',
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
    // Optional, so a module (or a spec) that builds OAuthService without a mailer still works; the
    // owner is then simply not mailed the notice claimUnprovenAccount sends.
    @Optional() private readonly emailService?: EmailService,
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

  /**
   * `state` binds the sign-in to the browser that started it (see oauth-state.ts); `nonce` comes
   * back inside the ID token and is checked by verifyGoogleToken.
   */
  generateGoogleAuthorizationUrl(
    redirectUri: string,
    binding: { state?: string; nonce?: string } = {},
  ): string {
    if (!this.googleClient) {
      throw new BadRequestException('Google OAuth is not configured')
    }

    return this.googleClient.generateAuthUrl({
      access_type: 'offline',
      scope: ['openid', 'email', 'profile'],
      redirect_uri: redirectUri,
      ...(binding.state && { state: binding.state }),
      ...(binding.nonce && { nonce: binding.nonce }),
    })
  }

  /** The GitHub authorization URL, carrying `state` (see oauth-state.ts). */
  generateGitHubAuthorizationUrl(redirectUri: string, state: string): string {
    if (!this.githubApp) {
      throw new BadRequestException('GitHub OAuth is not configured')
    }
    const params = new URLSearchParams({
      client_id: this.config.get<string>('oauth.github.clientId') ?? '',
      redirect_uri: redirectUri,
      scope: 'user:email',
      state,
    })
    return `https://github.com/login/oauth/authorize?${params.toString()}`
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
   * Verify Google OAuth token and return user profile. With `expectedNonce` (the sign-in redirect),
   * the token must carry exactly that nonce: it was issued for the sign-in this browser started.
   */
  async verifyGoogleToken(token: string, expectedNonce?: string): Promise<OAuthUserProfile> {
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
      if (expectedNonce !== undefined && !sameText(payload.nonce, expectedNonce)) {
        throw providerRejected('Google token was not issued for this sign-in')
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
  async linkOAuthAccount(
    userId: string,
    provider: OAuthProvider,
    token: string,
    confirmedAuthGeneration?: number,
  ): Promise<void> {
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

    // Create OAuth account link. Only while the account is still at the generation the caller's
    // session was confirmed at: a claim, a password reset or a sign-out everywhere in between moves
    // it on, and a request confirmed before that must not add a way in after it. Taking the User
    // row first serializes this against those writes.
    const account = await this.data.$transaction(async tx => {
      if (confirmedAuthGeneration !== undefined) {
        const current = await tx.user.updateMany({
          where: { id: userId, authGeneration: confirmedAuthGeneration },
          data: { updatedAt: new Date() },
        })
        if (current.count === 0) {
          throw new UnauthorizedException('Your session is no longer valid. Please sign in again.')
        }
      }
      return tx.oAuthAccount.create({
        data: {
          provider,
          providerUserId: profile.providerUserId,
          userId,
        },
      })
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
   * - An address that matches an existing account signs in to it only when the provider verified
   *   the address. What happens then depends on whether THAT ACCOUNT ever proved the address (see
   *   signInToExistingAccount): a proven address links; an unproven primary address is proven now,
   *   by the provider, and whoever set the account up before loses every credential they held.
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

    // The Email row itself, not just its account: whether THIS address was ever proven by the
    // account that holds it decides what a matching provider sign-in may do.
    const existingEmail = await this.data.email.findFirst({
      where: { email: { equals: profile.email, mode: 'insensitive' }, userId: { not: null } },
      include: { user: true },
    })

    if (existingEmail?.user) {
      return this.signInToExistingAccount(profile, existingEmail, existingEmail.user)
    }

    await this.assertProviderSignupAllowed(profile, signIn)
    const user = await this.createUserFromProfile(profile)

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

  /**
   * A provider sign-in whose address matches an existing account that this provider identity is
   * not linked to yet. Returns the account to sign in to, linked.
   *
   * - The provider did not verify the address: refused. It proves nothing about who owns it.
   * - The account proved the address itself (the Email row is verified): linked, as a second way
   *   in for the same owner.
   * - The address is the account's unproven primary, and the account has never proven ANY
   *   address (see hasProvenAnAddress): the provider's verification is the first proof anyone has
   *   given, so the account goes to the provider user. See claimUnprovenAccount.
   * - The address is unproven but the account is an established one (it proved an address once,
   *   holds a verified one, or is in the middle of an email change, which rewrites the primary
   *   address as unverified): refused, and nothing is changed. Its owner verifies the address
   *   from their own session or mailbox first. An email change to a mistyped address must never
   *   hand the account to whoever owns that address.
   * - The address is an unproven secondary one: refused. It says nothing about who owns the
   *   account.
   */
  private async signInToExistingAccount(
    profile: OAuthUserProfile,
    email: PrismaEmail,
    user: PrismaUser,
  ): Promise<PrismaUser> {
    if (!profile.emailVerified) {
      throw new OAuthSignInRefused(
        'email_not_verified',
        `The ${profile.provider} account has not verified this email address`,
      )
    }

    if (email.verified) {
      if (this.emailVerificationRequired() && user.accountVerifiedAt === null) {
        throw new OAuthSignInRefused(
          'account_not_verified',
          'An account with this email exists but has not been verified yet',
        )
      }
      await this.data.oAuthAccount.create({
        data: {
          provider: profile.provider,
          providerUserId: profile.providerUserId,
          userId: user.id,
        },
      })
      return user
    }

    if (!email.primary) {
      throw new OAuthSignInRefused(
        'account_not_verified',
        'An account holds this email address but has not verified it',
      )
    }

    // Deactivated by an admin or by its owner (not by the unused-account sweep, which verifying
    // the address undoes): nothing is changed, and the caller refuses the sign-in.
    if (user.isActive === false && user.unusedAccountDeactivatedAt == null) {
      return user
    }

    if (await this.hasProvenAnAddress(user, email)) {
      this.logger.warn(
        `Provider sign-in refused for user ${user.id}: its primary address is unverified, but the account is an established one`,
      )
      throw new OAuthSignInRefused(
        'account_not_verified',
        'This account has not verified this email address yet. Verify it from the account first.',
      )
    }

    return this.claimUnprovenAccount(profile, email, user)
  }

  /**
   * Whether the account is an established one: it has proven control of some address, now or
   * before. Only an account that never has may be handed to a provider user (claimUnprovenAccount
   * re-checks all three inside its transaction):
   *
   * - `accountVerifiedAt` is set at the account's first verification and never cleared;
   * - a verified Email row, for an account verified before that column recorded it;
   * - a pending email change (`verifyToken`, which only changeEmail sets): changeEmail rewrites
   *   the primary row in place as unverified, so the row alone looks like a never-proven signup.
   */
  private async hasProvenAnAddress(user: PrismaUser, email: PrismaEmail): Promise<boolean> {
    if (user.accountVerifiedAt != null || email.verifyToken != null) return true
    const verified = await this.data.email.count({ where: { userId: user.id, verified: true } })
    return verified > 0
  }

  /**
   * The account's primary address was never proven, and the provider user just proved it: the
   * account becomes theirs alone (claimUnprovenAccount removes every earlier credential and keeps
   * everything else), which is recorded and mailed to the address.
   */
  private async claimUnprovenAccount(
    profile: OAuthUserProfile,
    email: PrismaEmail,
    user: PrismaUser,
  ): Promise<PrismaUser> {
    let outcome: UnprovenAccountClaimOutcome
    try {
      outcome = await claimUnprovenAccount(this.data, {
        userId: user.id,
        emailId: email.id,
        email: email.email,
        provider: profile.provider,
        providerUserId: profile.providerUserId,
      })
    } catch (error) {
      if (error instanceof UnprovenAccountChangedError) {
        throw new OAuthSignInRefused('account_not_verified', error.message)
      }
      throw error
    }

    this.logger.warn(
      `Provider sign-in proved the unverified primary address of user ${user.id}; earlier credentials removed`,
    )
    await recordAuditLog(this.data, {
      actorUserId: user.id,
      entityId: user.id,
      entityType: 'User',
      action: 'ACCOUNT_CLAIMED_BY_VERIFIED_PROVIDER',
      changes: {
        provider: profile.provider,
        passwordRemoved: user.password != null,
        twoFactorDisabled: user.twoFactorEnabled === true,
        revokedSessions: outcome.revokedSessions,
        revokedApiTokens: outcome.revokedApiTokens,
        removedProviders: outcome.removedProviders,
      },
    })
    await this.sendClaimNotice(profile, email.email, outcome.claimed)
    return outcome.claimed
  }

  /** Tells the address what the first provider sign-in did. A delivery failure is only logged. */
  private async sendClaimNotice(
    profile: OAuthUserProfile,
    email: string,
    user: { firstName?: string | null },
  ): Promise<void> {
    if (!this.emailService) return
    const appName = this.config.get<string>('app.name') ?? 'your'
    const provider = profile.provider === OAuthProvider.GOOGLE ? 'Google' : 'GitHub'
    try {
      await this.emailService.sendTemplate(email, {
        templateId: 'account-security-notice',
        variables: {
          userName: user.firstName || 'there',
          appName,
          noticeTitle: `You signed in to ${appName} with ${provider}`,
          noticeBody:
            `An account already existed for this email address, but the address had never been confirmed. ` +
            `Signing in with ${provider} confirmed it is yours, so the account is now yours alone: its earlier ` +
            `password, sessions, API tokens and two-factor setup were removed. Sign in with ${provider}, or use ` +
            `"Forgot your password?" to set a password of your own.`,
          securityUrl: `${this.config.get<string>('siteUrl') ?? ''}/settings/security`,
        },
      })
    } catch (error) {
      this.logger.error(
        `Account claim notice failed to send: ${error instanceof Error ? error.message : 'unknown error'}`,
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

/** Constant-time equality of two strings; false when either is not a string. */
function sameText(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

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
