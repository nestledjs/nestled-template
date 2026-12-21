import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  Optional,
} from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { EmailType, User } from '@nestled-template/api/core/models'
// Credential fields carry @graphqlOmit, so they are absent from the GraphQL User ObjectType by
// design. Server-side code that needs them must use the Prisma row type, which still has them.
import type { Prisma, User as PrismaUser } from '@nestled-template/api/prisma'
import {
  ChangePasswordInput,
  EmulateUserInput,
  LoginInput,
  RegisterInput,
  RegisterWithInvitationInput,
  UserCreateInput,
  Disable2FAInput,
  Enable2FAOutput,
  Setup2FAOutput,
  UserSessionOutput,
  UpdateMyProfileInput,
  AuthStatus,
  SignupSettings,
} from './dto'
import { CookieOptions, Response } from 'express'
import { PrismaClientKnownRequestError } from '@nestled-template/api/prisma'
import { ThrottlerException, ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler'
import { API_ERROR_CODES, forbiddenWithCode } from '@nestled-template/api/utils'
import { trappedSignupAnswer, UserToken } from './models'
import { EmailService } from '@nestled-template/api/integrations'
import {
  generateEmailVerificationToken,
  generateExpireDate,
  generateToken,
  generateUsernameSlug,
  generateUsernameWithSuffix,
  hashPassword,
  isCurrentEmailVerificationToken,
  normalizeEmail,
  validatePassword,
} from './auth.helper'
import { ConfigService } from '@nestjs/config'
import { randomInt, randomUUID } from 'node:crypto'
import { SecurityEventsService } from '../security'
import { SessionService, SessionInfo } from './session.service'
import { EmailHygieneService, SignupFormTrapService, TurnstileService } from './signup-protection'
import {
  generate2FASecret,
  verify2FACode,
  generateQRCode,
  generateBackupCodes,
  encryptSecret,
  hashBackupCode,
} from './twofa.helper'
import { readTwoFactorSecret, storeUnderCurrentKey, twoFactorKeys } from './twofa-key-rotation'
import { PlatformAccessControlService } from '../access-control'
import { recordAuditLog } from '../../shared/audit-log'
import {
  findOrganizationRole,
  lockOrganizationMemberships,
  retryMembershipTransaction,
} from '../../shared/organization-role'
import {
  bootstrapSignupOrganization,
  completeAccountVerification,
  isAwaitingEmailVerification,
} from '../../shared/account-verification'
import { deletionDate, reactivateUnusedAccount } from './unverified-accounts/unverified-accounts'
import {
  KEEP_ACCOUNT_AUDIENCE,
  mailUnusedAccountNotice,
  StaleVerificationAddressError,
  storeForPrimary,
  verificationCodeFields,
} from './unverified-accounts/unused-account-notice'
import {
  EMAIL_VERIFICATION_CODE_ACCOUNT_LIMIT,
  EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS,
  EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT,
  EMAIL_VERIFICATION_CODE_TTL_MINUTES,
  EMAIL_VERIFICATION_CODE_WINDOW_MS,
  generateVerificationCode,
  hashAccountConfirmationCode,
  hashVerificationCode,
  normalizeVerificationCode,
  verificationCodeExpiry,
  verificationCodeHashesMatch,
} from './email-verification-code'
import { TEMP_2FA_TOKEN_TTL_SECONDS, TwoFactorAttemptLimiter } from './two-factor-attempts'
import {
  AuthTokenClaims,
  claimedAuthGeneration,
  isAuthTokenCurrent,
  TEMP_2FA_AUDIENCE,
} from './auth-token-claims'

const authUserRelations = {
  emails: true,
  phoneNumbers: true,
  avatar: true,
  images: true,
} as const

type EmulationTokenPayload = AuthTokenClaims & {
  isEmulating: true
  originalAdminId: string
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** How often a session's `lastActiveAt` is moved forward while it is used. */
const SESSION_ACTIVITY_INTERVAL_MS = HOUR_MS

/**
 * How often an unverified sign-in attempt (a password login or a provider sign-in) may mail a fresh
 * verification link to the account: once per window per account. The attempt is refused either
 * way; this only stops repeated attempts from flooding the inbox.
 */
const VERIFICATION_RESEND_WINDOW_MS = 15 * 60 * 1000

/** The one answer to every failed code: wrong, expired, used up, unknown address or throttled. */
const INVALID_CODE_MESSAGE = 'That code is not valid or has expired. Request a new one.'

/** The one answer to every keep link that does nothing: forged, expired, superseded, stale. */
const INVALID_KEEP_LINK_MESSAGE =
  'This link is not valid or has expired. Sign in, or request a new verification email.'

/** What the "keep my account" link carries: the account, the address mailed, the link's id. */
type KeepAccountClaims = { userId?: unknown; email?: unknown; nonce?: unknown }

/**
 * Written by every way of verifying the signup address (the link, the code, the keep link): the
 * primary is verified, and every outstanding link, code and keep link is spent.
 */
const EMAIL_VERIFIED_FIELDS = {
  emailValidated: true,
  validateEmailToken: null,
  validateEmailTokenExpires: null,
  emailVerificationCodeHash: null,
  emailVerificationCodeExpires: null,
  emailVerificationCodeAttempts: 0,
  keepAccountTokenId: null,
} satisfies Prisma.UserUpdateManyMutationInput

/**
 * Whether nothing about the account is waiting for verification: its primary address is verified,
 * and both flags on the account agree. An account where they disagree can still ask for the email.
 */
function alreadyVerified(user: {
  emailValidated?: boolean | null
  accountVerifiedAt?: Date | null
  emails?: { primary?: boolean | null; verified?: boolean | null }[] | null
}): boolean {
  return (
    user.emailValidated === true &&
    !!user.accountVerifiedAt &&
    user.emails?.find(entry => entry.primary)?.verified === true
  )
}

type VerificationMethod = 'link' | 'code' | 'keep-link'

/**
 * Confirmations of a sensitive account change (a password check or a mailed code, right or wrong)
 * one account may attempt per window, across changeEmail, changePassword and the two-factor
 * settings. Counted before the check, so a signed-in caller can neither guess the password without
 * limit nor queue thousands of bcrypt comparisons in one request.
 */
const ACCOUNT_CONFIRMATION_ATTEMPT_LIMIT = 10
const ACCOUNT_CONFIRMATION_WINDOW_MS = 15 * 60 * 1000
/** Confirmation codes one account may have mailed to it per window, and per day. */
const ACCOUNT_CONFIRMATION_CODE_SEND_LIMIT = 3
const ACCOUNT_CONFIRMATION_CODE_DAILY_SEND_LIMIT = 10

/** What a sensitive change is confirmed with: see AuthService.assertAccountConfirmed. */
type AccountConfirmation = { currentPassword?: string | null; emailCode?: string | null }

const ACCOUNT_PAUSED_UNUSED_MESSAGE =
  'We paused this unused account. Enter the code we just emailed, or click the link in that email, to keep it.'

const EMAIL_NOT_VERIFIED_MESSAGE =
  'Please verify your email address first. We have sent a verification link to your inbox.'

/** What createUser records beyond the input: how the account starts out. */
type CreateUserOptions = {
  /** The organization a password signup asked for, created when it verifies (or now, see register). */
  signupOrganizationName?: string
  /** The address is already proven (an accepted invitation): the account starts out verified. */
  emailVerified?: boolean
}

/** The organization name register stores for the account: the one asked for, or a default. */
function signupOrganizationNameFor(payload: RegisterInput): string {
  const requested = payload.organizationName?.trim()
  if (requested) return requested
  const firstName = payload.firstName?.trim()
  return firstName ? `${firstName}'s Organization` : 'My Organization'
}

/**
 * Session token lifetimes: the JWT `expiresIn`, and the same span for the session row's expiresAt.
 * Emulation is an admin acting as another user, so it is kept short; the admin can start it again.
 */
const TOKEN_LIFETIMES = {
  standard: { expiresIn: '7d', ms: 7 * DAY_MS },
  remembered: { expiresIn: '30d', ms: 30 * DAY_MS },
  emulation: { expiresIn: '1h', ms: HOUR_MS },
} as const

/** Generations to sign with, when the caller read them together with the credential check. */
type SignUserOptions = {
  authGeneration?: number
  adminAuthGeneration?: number
}

@Injectable()
export class AuthService {
  constructor(
    private readonly data: ApiCoreDataAccessService,
    private readonly jwtService: JwtService,
    private readonly emailService: EmailService,
    private readonly config: ConfigService,
    private readonly securityEvents: SecurityEventsService,
    private readonly sessionService: SessionService,
    private readonly turnstile: TurnstileService,
    private readonly emailHygiene: EmailHygieneService,
    private readonly accessControl: PlatformAccessControlService,
    // Optional, so a module (or a spec) that builds AuthService without it still gets the traps.
    @Optional()
    private readonly formTrap: SignupFormTrapService = new SignupFormTrapService(config),
    @Optional()
    @Inject(ThrottlerStorage)
    private readonly throttlerStorage: ThrottlerStorage = new ThrottlerStorageService(),
  ) {
    this.twoFactorAttempts = new TwoFactorAttemptLimiter(this.throttlerStorage)
  }

  private readonly twoFactorAttempts: TwoFactorAttemptLimiter

  /** REQUIRE_EMAIL_VERIFICATION: off unless the installation turned it on. */
  isEmailVerificationRequired(): boolean {
    return this.config.get<boolean>('signupProtection.requireEmailVerification') ?? false
  }

  /** PUBLIC_SIGNUP_ENABLED (or its older alias): on unless the installation turned it off. */
  isPublicSignupEnabled(): boolean {
    return this.config.get<boolean>('signupProtection.publicSignupEnabled') ?? true
  }

  /**
   * The refusal for an account REQUIRE_EMAIL_VERIFICATION holds back, or null when it may go on.
   * JwtStrategy applies it to every session and API token, outside the few operations an
   * unverified account needs (`@AllowUnverifiedEmail()`).
   */
  emailVerificationRefusal(user: object | null | undefined): ForbiddenException | null {
    if (!this.isEmailVerificationRequired() || !isAwaitingEmailVerification(user)) return null
    return forbiddenWithCode(
      API_ERROR_CODES.EMAIL_NOT_VERIFIED,
      'Please verify your email address to continue.',
    )
  }

  /** What the public signup form needs: whether it is open, and a freshly signed form token. */
  signupSettings(): SignupSettings {
    const publicSignupEnabled = this.isPublicSignupEnabled()
    const timing = this.formTrap.timing()
    return {
      publicSignupEnabled,
      requireEmailVerification: this.isEmailVerificationRequired(),
      formToken: publicSignupEnabled ? this.formTrap.issueToken() : null,
      formMinSeconds: timing.minSeconds,
      formMaxAgeSeconds: timing.maxAgeSeconds,
    }
  }

  private assertPublicSignupEnabled(): void {
    if (!this.isPublicSignupEnabled()) {
      throw forbiddenWithCode(
        API_ERROR_CODES.SIGNUP_DISABLED,
        'Public signup is closed. Ask an administrator for an invitation.',
      )
    }
  }

  /** The answer register gives whenever no session is issued: "check your email". */
  private verificationRequired(email: string): UserToken {
    return { status: AuthStatus.VERIFICATION_REQUIRED, email, token: null, user: null }
  }

  /**
   * Every abuse check for the unauthenticated signup surface, in one place.
   *
   * Call this before touching the database or the mailer. Ordering is deliberate: the captcha is
   * the cheapest way to establish there is a human present, and the DNS lookup inside the hygiene
   * check is the only step that costs a network round trip, so it runs last and only for callers
   * that already cleared the captcha.
   */
  private async assertSignupAllowed(email: string, captchaToken?: string): Promise<void> {
    await this.turnstile.assertValid(captchaToken)
    await this.emailHygiene.assertUsableForSignup(email)
  }

  /**
   * Adds a delay to slow down brute force attacks
   * Random delay between 100-200ms makes timing attacks harder
   */
  private async addBruteForceDelay(): Promise<void> {
    const delay = randomInt(100, 201)
    await new Promise(resolve => setTimeout(resolve, delay))
  }

  /**
   * Determines if user should be granted super admin privileges
   * First user to register in an empty database becomes super admin
   */
  private async shouldBecomeSuperAdmin(email: string): Promise<boolean> {
    const userCount = await this.data.user.count()

    if (userCount === 0) {
      const cleanEmail = email?.trim()?.toLowerCase()
      Logger.warn(`🔐 First user registration - granting super admin privileges: ${cleanEmail}`)
      return true
    }

    return false
  }

  async createUser(input: UserCreateInput, options: CreateUserOptions = {}) {
    const password = input.password
    const hashedPassword = hashPassword(password)
    const email = input?.email?.trim()?.toLowerCase()
    const isSuperAdmin = await this.shouldBecomeSuperAdmin(email)

    // Generate unique displayName (username)
    let displayName = generateUsernameSlug(input.firstName, input.lastName)

    // Check if username already exists, add suffix if needed
    const existingUser = await this.data.user.findUnique({
      where: { displayName },
    })

    if (existingUser) {
      // Keep trying with random suffixes until we find a unique one
      let attempts = 0
      const maxAttempts = 10
      while (attempts < maxAttempts) {
        displayName = generateUsernameWithSuffix(
          generateUsernameSlug(input.firstName, input.lastName),
        )
        const check = await this.data.user.findUnique({ where: { displayName } })
        if (!check) break
        attempts++
      }

      if (attempts >= maxAttempts) {
        throw new BadRequestException('Unable to generate unique username. Please try again.')
      }
    }

    const user = await this.data.user
      .create({
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          displayName,
          password: hashedPassword,
          isSuperAdmin,
          ...(options.signupOrganizationName && {
            signupOrganizationName: options.signupOrganizationName,
          }),
          ...(options.emailVerified && { emailValidated: true, accountVerifiedAt: new Date() }),
          emails: {
            create: {
              email,
              primary: true,
              verified: options.emailVerified === true,
              emailType: EmailType.WORK,
            },
          },
        },
      })
      .catch(e => {
        if (e instanceof PrismaClientKnownRequestError) {
          if (e.code === 'P2002') {
            const target = e.meta?.['target'] as string[] | string | undefined
            const targetStr = Array.isArray(target) ? target.join(',') : target || ''
            if (targetStr.includes('email')) {
              throw new BadRequestException('This email is already in use')
            } else if (targetStr.includes('displayName')) {
              throw new BadRequestException('This username is already in use')
            }
            throw new BadRequestException('This information is already in use')
          }
        }
        throw e
      })

    // Save initial password to history
    if (user) {
      await this.data.passwordHistory.create({
        data: {
          userId: user.id,
          passwordHash: hashedPassword,
        },
      })
    }

    return user
  }

  /**
   * Public signup. With REQUIRE_EMAIL_VERIFICATION on (off by default) it creates the account and mails
   * the verification link, and nothing else: no organization, no roles, no session. The account
   * works once the link is followed (verifyEmail creates its organization then), so a bot that gets
   * past the gate is left with an account it cannot use, which the cleanup job later removes.
   *
   * With it off (the default), the account is signed in at once and its organization created now,
   * as before; the verification email is still sent and can be followed later.
   */
  async register(payload: RegisterInput, sessionInfo?: SessionInfo): Promise<UserToken> {
    // Normalize once and reuse. ValidationPipe guarantees a non-empty email by the time we get
    // here, so the gate always receives a real string rather than an optional-chained undefined.
    const primaryEmail = normalizeEmail(payload.email)

    this.assertPublicSignupEnabled()

    // A trapped submission creates nothing and gets no error, so a bot is not told which check it
    // failed. With REQUIRE_EMAIL_VERIFICATION on the answer is exactly a real signup's
    // (VERIFICATION_REQUIRED, no token). With it off a real signup is signed in, and no session can
    // be issued for an account that was never created, so the trapped answer carries the same
    // status (SIGNED_IN) and address but no token and no user: a client that inspects the token can
    // tell, which is accepted, since the trap's job is to create nothing. The `user` field resolver
    // recognises the trapped answer and resolves it to null, so the response carries no error.
    const trap = this.formTrap.check(payload)
    if (trap) {
      Logger.warn(
        `Register refused without saying so (${trap}) from ${sessionInfo?.ipAddress ?? 'an unknown address'}`,
      )
      await this.addBruteForceDelay()
      return this.isEmailVerificationRequired()
        ? this.verificationRequired(primaryEmail)
        : trappedSignupAnswer(primaryEmail)
    }

    // Gate first: nothing below this line should run for a bot. Both the user row and the
    // verification email are side effects we cannot take back.
    await this.assertSignupAllowed(primaryEmail, payload.captchaToken)

    const signupOrganizationName = signupOrganizationNameFor(payload)
    const user = await this.createUser({ ...payload }, { signupOrganizationName })

    if (!this.isEmailVerificationRequired()) {
      // Verification is optional here: the account works now, and its organization is created now.
      await this.data.$transaction(tx =>
        bootstrapSignupOrganization(tx, { ...user, signupOrganizationName }),
      )
      await this.sendInitialVerificationEmail(user, primaryEmail, 'Registration')
      Logger.log(`✓ User registered: ${user.id} (SuperAdmin: ${user.isSuperAdmin})`)
      const signedIn = await this.signUser(user, false, undefined, sessionInfo)
      return { ...signedIn, status: AuthStatus.SIGNED_IN }
    }

    // USER_REGISTERED is written when the account verifies and its organization is created
    // (completeAccountVerification). Until then this row is the only record of the signup.
    await recordAuditLog(this.data, {
      actorUserId: user.id,
      entityId: user.id,
      entityType: 'User',
      action: 'USER_SIGNUP_PENDING_VERIFICATION',
      changes: { isSuperAdmin: user.isSuperAdmin },
    })
    await this.sendInitialVerificationEmail(user, primaryEmail, 'Registration')
    Logger.log(
      `✓ User registered, awaiting email verification: ${user.id} (SuperAdmin: ${user.isSuperAdmin})`,
    )
    return this.verificationRequired(primaryEmail)
  }

  /**
   * The first verification email for a new account, minted through the same guarded path as every
   * resend: the token is stored only while `email` is still the account's primary address.
   */
  private async sendInitialVerificationEmail(
    user: { id: string; firstName?: string | null },
    email: string,
    context: string,
  ): Promise<void> {
    const minted = await this.mintVerificationForPrimary(user.id, email)
    if (!minted) {
      Logger.warn(
        `${context} for user ${user.id}: primary address changed before the verification ` +
          `token was stored; no verification email sent`,
      )
      return
    }
    await this.mailVerification(user, email, minted)
  }

  /**
   * Register a new user via invitation (does not create an organization).
   *
   * The account starts out UNVERIFIED and gets the verification email (link and code), like any
   * signup. The invite token is only ever in the mailed link (no API returns it, not even to the
   * inviter), but holding the link is still not treated as proof of the address. It joins the
   * inviting organization at once; with REQUIRE_EMAIL_VERIFICATION on it gets no session until it
   * verifies, as any other unverified account. Works whether or not public signup is open.
   */
  async registerWithInvitation(
    payload: RegisterWithInvitationInput,
    sessionInfo?: SessionInfo,
  ): Promise<UserToken | null> {
    // First, verify the invitation exists and is valid
    const invite = await this.data.invite.findUnique({
      where: { token: payload.invitationToken },
      include: { organization: true, role: true },
    })

    if (!invite) {
      throw new BadRequestException('Invalid invitation token')
    }

    if (invite.status !== 'PENDING') {
      throw new BadRequestException('This invitation has already been used or expired')
    }

    if (invite.expiresAt < new Date()) {
      await this.data.invite.update({
        where: { id: invite.id },
        data: { status: 'EXPIRED' },
      })
      throw new BadRequestException('This invitation has expired')
    }

    // Verify email matches the invitation
    const cleanEmail = payload.email?.trim()?.toLowerCase()
    if (cleanEmail !== invite.email.toLowerCase()) {
      throw new BadRequestException('Email address does not match the invitation')
    }

    // The invitation's role, only while it belongs to the inviting organization. Checked before
    // the account exists, so a refused invitation leaves nothing behind.
    const role = invite.roleId
      ? await findOrganizationRole(this.data, invite.organizationId, invite.roleId)
      : null
    if (!role) {
      throw new BadRequestException('Invitation is missing a role')
    }

    // Create the user (no organization), unverified: see the doc comment.
    const user = await this.createUser({
      email: payload.email,
      firstName: payload.firstName,
      lastName: payload.lastName,
      password: payload.password,
      phone: payload.phone,
      avatarUrl: payload.avatarUrl,
    })

    if (user) {
      const roleId = role.id

      // One step under the membership lock: the invitation is used exactly once (a cancelled or
      // already used one adds nobody), and the membership and active organization go with it.
      await retryMembershipTransaction(this.data, async tx => {
        await lockOrganizationMemberships(tx, invite.organizationId, [user.id])
        const claimed = await tx.invite.updateMany({
          where: { id: invite.id, status: 'PENDING' },
          data: { status: 'ACCEPTED' },
        })
        if (claimed.count !== 1) {
          throw new BadRequestException('This invitation has already been used or expired')
        }
        const existingMember = await tx.organizationMember.findFirst({
          where: { userId: user.id, organizationId: invite.organizationId },
          select: { id: true },
        })
        if (!existingMember) {
          await tx.organizationMember.create({
            data: {
              userId: user.id,
              organizationId: invite.organizationId,
              roleId,
            },
          })
        }
        await tx.user.update({
          where: { id: user.id },
          data: { activeOrganizationId: invite.organizationId },
        })
      }).catch(async error => {
        // The account exists for this invitation alone and has no session yet. Left behind, it
        // would hold the address and the invitee could not register again.
        await this.data
          .$transaction(async tx => {
            await tx.passwordHistory.deleteMany({ where: { userId: user.id } })
            await tx.email.deleteMany({ where: { userId: user.id } })
            await tx.user.delete({ where: { id: user.id } })
          })
          .catch(cleanupError => {
            Logger.error(
              `Could not remove account ${user.id} after its invitation could not be used`,
              cleanupError instanceof Error ? cleanupError.stack : undefined,
            )
          })
        throw error
      })

      await recordAuditLog(this.data, {
        actorUserId: user.id,
        organizationId: invite.organizationId,
        entityId: user.id,
        entityType: 'User',
        action: 'USER_REGISTERED_WITH_INVITATION',
        changes: { inviteId: invite.id, roleId },
      })

      const primaryEmail = normalizeEmail(cleanEmail)
      await this.sendInitialVerificationEmail(user, primaryEmail, 'Invitation registration')

      Logger.log(
        `✓ User registered via invitation: ${cleanEmail} joined ${invite.organization.name}`,
      )

      if (this.isEmailVerificationRequired()) return this.verificationRequired(primaryEmail)
      const signedIn = await this.signUser(user, false, undefined, sessionInfo)
      return { ...signedIn, status: AuthStatus.SIGNED_IN }
    }
    return null
  }

  async login(input: LoginInput, sessionInfo?: SessionInfo) {
    const email = input?.email?.trim()?.toLowerCase()
    const password = input.password?.trim()
    const authUser = await this.findUserByEmail(email)

    // Use generic error message to prevent email enumeration
    const genericError = 'Invalid email or password'

    if (!authUser) {
      // Log failed attempt even though user doesn't exist (helps detect attacks)
      await this.data.loginAttempt.create({
        data: {
          email,
          success: false,
          reason: 'INVALID_EMAIL',
        },
      })
      // Add delay to slow down brute force attacks
      await this.addBruteForceDelay()
      throw new BadRequestException(genericError)
    }

    // Must stay the Prisma row type: the login path reads user.password, which is @graphqlOmit and
    // therefore absent from the GraphQL User ObjectType.
    const user: PrismaUser = authUser

    // Check if account is locked
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const minutesLeft = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000)
      await this.data.loginAttempt.create({
        data: {
          userId: user.id,
          email,
          success: false,
          reason: 'ACCOUNT_LOCKED',
        },
      })
      // Add delay to slow down brute force attacks
      await this.addBruteForceDelay()
      throw new BadRequestException(
        `Account is locked. Please try again in ${minutesLeft} minutes.`,
      )
    }

    // The unused-account sweep's deactivation is not an admin's: it is told apart only after the
    // password is checked (below), so a guesser learns nothing about the account.
    const pausedUnused = !user.isActive && user.unusedAccountDeactivatedAt != null

    // Check if account is disabled
    if (!user.isActive && !pausedUnused) {
      await this.data.loginAttempt.create({
        data: {
          userId: user.id,
          email,
          success: false,
          reason: 'ACCOUNT_DISABLED',
        },
      })
      // Add delay to slow down brute force attacks
      await this.addBruteForceDelay()
      throw new BadRequestException('Account has been disabled. Please contact support.')
    }

    if (!user?.password) {
      await this.data.loginAttempt.create({
        data: {
          userId: user.id,
          email,
          success: false,
          reason: 'INVALID_PASSWORD',
        },
      })
      // Add delay to slow down brute force attacks
      await this.addBruteForceDelay()
      throw new BadRequestException(genericError)
    }

    const passwordValid = validatePassword(password, user.password)

    if (!passwordValid) {
      // Increment failed login count
      const updatedUser = await this.data.user.update({
        where: { id: user.id },
        data: {
          failedLoginCount: { increment: 1 },
          lastFailedLogin: new Date(),
        },
      })

      // Log failed attempt
      await this.data.loginAttempt.create({
        data: {
          userId: user.id,
          email,
          success: false,
          reason: 'INVALID_PASSWORD',
        },
      })

      // Check if we should lock the account (5 failed attempts)
      if (updatedUser.failedLoginCount >= 5) {
        const lockUntil = new Date(Date.now() + 15 * 60 * 1000) // Lock for 15 minutes
        await this.data.user.update({
          where: { id: user.id },
          data: {
            lockedUntil: lockUntil,
            failedLoginCount: 0, // Reset counter
          },
        })

        // Log account locked event with IP context
        await this.securityEvents.logAccountLocked(user.id, 'Too many failed login attempts', {
          ipAddress: sessionInfo?.ipAddress,
          userAgent: sessionInfo?.userAgent,
        })

        // Add delay to slow down brute force attacks
        await this.addBruteForceDelay()
        throw new BadRequestException(
          'Too many failed login attempts. Account locked for 15 minutes.',
        )
      }

      // Add delay to slow down brute force attacks
      await this.addBruteForceDelay()
      throw new BadRequestException(genericError)
    }

    // Successful password validation - reset counters
    await this.data.user.update({
      where: { id: user.id },
      data: {
        failedLoginCount: 0,
        lockedUntil: null, // Clear any existing lock
      },
    })

    // The password is right, but the sweep paused the account: no session. A fresh keep-account
    // email (link and code) goes out, at most once per resend window; the code or the link
    // verifies, reactivates, and the client signs in again.
    if (pausedUnused) {
      await this.data.loginAttempt.create({
        data: { userId: user.id, email, success: false, reason: 'ACCOUNT_DISABLED' },
      })
      await this.resendKeepAccountForSignInAttempt(user)
      throw forbiddenWithCode(API_ERROR_CODES.ACCOUNT_PAUSED_UNUSED, ACCOUNT_PAUSED_UNUSED_MESSAGE)
    }

    // The password is right, but an account that never verified its email gets no session and no
    // 2FA hand-off. Checked only after the password, so it reveals nothing to a guesser. Not a
    // successful login: lastSuccessfulLogin stays unset, which is what the cleanup job keys on.
    if (this.isEmailVerificationRequired() && isAwaitingEmailVerification(user)) {
      await this.data.loginAttempt.create({
        data: { userId: user.id, email, success: false, reason: 'EMAIL_NOT_VERIFIED' },
      })
      await this.resendVerificationForSignInAttempt(user)
      throw forbiddenWithCode(API_ERROR_CODES.EMAIL_NOT_VERIFIED, EMAIL_NOT_VERIFIED_MESSAGE)
    }

    // Check if 2FA is enabled
    if (user.twoFactorEnabled) {
      const tempToken = this.createTemp2FAToken(user, input.remember || false)

      Logger.log(`2FA required for login: ${email}`)

      return {
        requires2FA: true,
        tempToken,
        user: null, // Don't return user data until 2FA is verified
        token: null,
        status: AuthStatus.TWO_FACTOR_REQUIRED,
      }
    }

    // No 2FA required - complete login
    await this.data.user.update({
      where: { id: user.id },
      data: {
        lastSuccessfulLogin: new Date(),
      },
    })

    // Log successful attempt
    await this.data.loginAttempt.create({
      data: {
        userId: user.id,
        email,
        success: true,
      },
    })

    const signedIn = await this.signUser(user, input.remember, undefined, sessionInfo)
    return { ...signedIn, status: AuthStatus.SIGNED_IN }
  }

  /**
   * Mails a fresh verification link to an unverified account that just tried to sign in (a
   * password login, or a provider sign-in whose address the provider did not verify), at most once
   * per VERIFICATION_RESEND_WINDOW_MS per account. Delivery failures are logged, never surfaced:
   * the sign-in is refused either way.
   */
  async resendVerificationForSignInAttempt(user: { id: string }): Promise<void> {
    const { isBlocked } = await this.throttlerStorage.increment(
      `verification-resend:${user.id}`,
      VERIFICATION_RESEND_WINDOW_MS,
      1,
      VERIFICATION_RESEND_WINDOW_MS,
      'verification-resend',
    )
    if (isBlocked) return

    const account = await this.data.user.findUnique({
      where: { id: user.id },
      include: authUserRelations,
    })
    const primaryEmail = account?.emails?.find(entry => entry.primary)?.email
    if (!account || !primaryEmail) return

    await this.sendWithoutRevealing(async () => {
      await this.sendVerificationEmail(account, normalizeEmail(primaryEmail), { source: 'self' })
    }, `Verification email for sign-in attempt by user ${user.id}`)
  }

  /**
   * A correct sign-in to an account the unused-account sweep paused: mail its keep-account notice
   * again (a new link and code; the old ones stop working), throttled like the verification resend,
   * with the deletion date the sweep already set.
   */
  async resendKeepAccountForSignInAttempt(user: {
    id: string
    createdAt: Date
    unusedAccountDeactivatedAt: Date | null
  }): Promise<void> {
    if (!user.unusedAccountDeactivatedAt) return
    const { isBlocked } = await this.throttlerStorage.increment(
      `verification-resend:${user.id}`,
      VERIFICATION_RESEND_WINDOW_MS,
      1,
      VERIFICATION_RESEND_WINDOW_MS,
      'verification-resend',
    )
    if (isBlocked) return
    const settings = this.config.get<{ deactivateDays: number; deleteDays: number }>(
      'unverifiedAccountCleanup',
    ) ?? { deactivateDays: 7, deleteDays: 30 }
    const deleteOn = deletionDate(user, user.unusedAccountDeactivatedAt, {
      ...settings,
    } as Parameters<typeof deletionDate>[2])
    await this.sendWithoutRevealing(
      () => this.sendUnusedAccountNotice(user.id, deleteOn),
      `Keep-account email for sign-in attempt by user ${user.id}`,
    )
  }

  /**
   * Runs a send whose SUCCESS OR FAILURE must not be observable by the caller.
   *
   * The neutral responses on forgotPassword/resendVerificationEmail are worthless if a broken
   * mailer reintroduces the tell: a registered address would surface "Email send failed" while an
   * unregistered one returns true, which is the enumeration oracle we just closed — and an attacker
   * who can trip the mail provider's rate limit can bring that state about on purpose.
   *
   * The cost is real and accepted: a genuine delivery failure looks like success to the user. It is
   * logged at error level WITH the stack so it is still fully diagnosable by operators, who are the
   * ones who can act on it — swallowing the response must not mean swallowing the evidence.
   */
  private async sendWithoutRevealing(send: () => Promise<unknown>, context: string): Promise<void> {
    try {
      await send()
    } catch (error) {
      Logger.error(
        `${context} failed to send: ${error instanceof Error ? error.message : 'unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      )
    }
  }

  /**
   * Issues a fresh signup verification token and mails it — but only while `email` is still the
   * user's PRIMARY address, because redeeming the token verifies whatever is primary. Returns false,
   * sending nothing, when it is not. Callers remain responsible for authorising the send.
   */
  private async sendVerificationEmail(
    user: User,
    email: string,
    request: { source: 'self' } | { source: 'public'; sessionInfo?: SessionInfo },
  ): Promise<boolean> {
    const minted = await this.mintVerificationForPrimary(user.id, email)
    if (!minted) {
      return false
    }
    // Recorded once the new token is committed, not after delivery: the old link is already dead
    // whether or not the mail goes out, and sendTemplate rethrows. Never includes the token.
    if (request.source === 'self') {
      await recordAuditLog(this.data, {
        actorUserId: user.id,
        entityId: user.id,
        entityType: 'User',
        action: 'EMAIL_VERIFICATION_TOKEN_REISSUED',
        changes: { source: 'self' },
      })
    } else {
      // Unauthenticated: the caller only named an address, so the account is the subject of this
      // event, not its actor. A SecurityEvent says that; an AuditLog row would claim the owner acted.
      await this.securityEvents.logEmailVerificationRequested(user.id, {
        ipAddress: request.sessionInfo?.ipAddress,
        userAgent: request.sessionInfo?.userAgent,
      })
    }
    await this.mailVerification(user, email, minted)
    return true
  }

  /**
   * The verification email: the link (24 hours) and the 6-digit code
   * (EMAIL_VERIFICATION_CODE_TTL_MINUTES), either of which verifies the account.
   */
  private async mailVerification(
    user: { firstName?: string | null },
    email: string,
    minted: { token: string; code: string },
  ): Promise<void> {
    const appName = this.config.get('app.name')
    const siteUrl = this.config.get('siteUrl')
    const verificationUrl = `${siteUrl}/verify-email?token=${minted.token}&type=initial`

    await this.emailService.sendTemplate(email, {
      templateId: 'email-verification',
      variables: {
        userName: user?.firstName || 'there',
        verificationUrl,
        appName,
        expirationHours: 24,
        verificationCode: minted.code,
        codeExpirationMinutes: EMAIL_VERIFICATION_CODE_TTL_MINUTES,
      },
    })
  }

  private signingSecret(): string {
    const secret = this.config.get<string>('JWT_SECRET') ?? process.env['JWT_SECRET']
    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not set')
    }
    return secret
  }

  /**
   * A fresh verification link token and code for the account, stored only while `email` is still
   * its primary address (see storeForPrimary). Returns them, or null when the address changed.
   * Each new pair replaces the last: only the newest email works.
   */
  private async mintVerificationForPrimary(
    userId: string,
    email: string,
  ): Promise<{ token: string; code: string } | null> {
    const token = generateEmailVerificationToken()
    const code = generateVerificationCode()
    const stored = await this.storeForPrimary(userId, email, {
      validateEmailToken: token,
      validateEmailTokenExpires: generateExpireDate(),
      ...verificationCodeFields(this.signingSecret(), userId, email, code),
    })
    return stored ? { token, code } : null
  }

  /** See storeForPrimary in unverified-accounts/unused-account-notice.ts. */
  private storeForPrimary(
    userId: string,
    email: string,
    data: Prisma.UserUpdateInput,
  ): Promise<boolean> {
    return storeForPrimary(this.data, userId, email, data)
  }

  /**
   * Public resend, for someone who never received the original and is not signed in.
   *
   * Unauthenticated and mails an arbitrary address, so it is a mail-bombing primitive aimed at any
   * address an attacker knows. The captcha (plus the rate limit on the resolver) is what makes each
   * send cost something. No hygiene check: this address already cleared one at registration, and a
   * flaky DNS lookup should not lock an existing user out of verifying.
   *
   * ALWAYS returns true. Reporting "no user found" here would confirm whether any address is
   * registered, to anyone, unauthenticated.
   */
  async resendVerificationEmail(
    email: string,
    captchaToken?: string,
    sessionInfo?: SessionInfo,
  ): Promise<boolean> {
    await this.turnstile.assertValid(captchaToken)

    // findUserByEmail normalizes internally, so a raw address with stray whitespace or mixed case
    // still finds the user — but the send below must use the SAME normalized value, or we look up
    // " User@Example.com " successfully and then hand that literal string to the mailer.
    const normalizedEmail = normalizeEmail(email)
    const user = await this.findUserByEmail(normalizedEmail)

    if (!user) {
      Logger.warn(`Verification resend requested for unknown address: ${normalizedEmail}`)
      // Blunt the timing signal between the two branches. It does not erase it — the real path
      // waits on SMTP — but closing that gap properly means moving the send off the request path.
      await this.addBruteForceDelay()
      return true
    }

    // findUserByEmail matches ANY of the user's addresses, but redeeming this token verifies the
    // PRIMARY one, so sendVerificationEmail refuses anything else — otherwise proving control of a
    // secondary address would verify an address nobody proved. Same silent success as the
    // unknown-address branch.
    //
    // A verified account has nothing to verify. Sending anyway would let anyone who knows an
    // address fill its inbox, so this answers like the unknown-address branch too.
    if (alreadyVerified(user)) {
      await this.addBruteForceDelay()
      return true
    }
    let sent = true
    await this.sendWithoutRevealing(async () => {
      sent = await this.sendVerificationEmail(user, normalizedEmail, {
        source: 'public',
        sessionInfo,
      })
    }, `Verification email to ${normalizedEmail}`)
    if (!sent) {
      Logger.warn(`Verification resend requested for non-primary address of user ${user.id}`)
      await this.addBruteForceDelay()
    }
    return true
  }

  /**
   * Resend for a signed-in user, to their own primary address.
   *
   * No captcha: the caller is authenticated and cannot choose the recipient, so this is not a
   * bombing primitive. The settings page uses this — making a logged-in user solve a captcha to
   * re-request their own verification email would be a poor trade.
   */
  async resendMyVerificationEmail(userId: string): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: authUserRelations,
    })

    const primaryEmail = user?.emails?.find(entry => entry.primary)?.email
    if (!user || !primaryEmail) {
      throw new BadRequestException('No primary email found for this account')
    }
    // Verified meanwhile, in another tab for one: there is nothing left to send.
    if (alreadyVerified(user)) return true

    // False only if the primary changed between the read above and the mint — a concurrent
    // changeEmail(), which has already mailed the new address its own link.
    const sent = await this.sendVerificationEmail(user, normalizeEmail(primaryEmail), {
      source: 'self',
    })
    if (!sent) {
      throw new BadRequestException('Your email address just changed. Please try again.')
    }
    return true
  }

  async verifyEmail(token: string) {
    // Tokens minted before verification was bound to the primary address carry no version marker
    // and may verify an address their holder never controlled. Refuse them with the same answer
    // as an unknown token; the user requests a fresh link.
    if (!isCurrentEmailVerificationToken(token)) {
      throw new NotFoundException('Invalid or already used verification token')
    }
    const user = await this.data.user.findFirst({ where: { validateEmailToken: token } })
    if (!user) {
      throw new NotFoundException('Invalid or already used verification token')
    }
    if (!user.validateEmailTokenExpires) {
      throw new BadRequestException('No email verification expiration found')
    }
    if (user.validateEmailTokenExpires.valueOf() < new Date(Date.now()).valueOf()) {
      throw new BadRequestException('Your email verification token has expired')
    }

    // The token is consumed only if it is STILL the one on the account (compare-and-set on the User
    // row, which also takes that row's lock first). changeEmail() clears it in the transaction that
    // rewrites the primary, under the same lock, so a redemption racing an email change either
    // finishes first and verifies the old address, or finds the token gone. The read above cannot
    // stand in for that check: it may be stale by the time this runs.
    const updatedUser = await this.completeEmailVerification(
      user,
      tx =>
        tx.user.updateMany({
          where: {
            id: user.id,
            validateEmailToken: token,
            validateEmailTokenExpires: { gt: new Date() },
          },
          data: EMAIL_VERIFIED_FIELDS,
        }),
      { method: 'link' },
    )
    if (!updatedUser) {
      throw new NotFoundException('Invalid or already used verification token')
    }
    return updatedUser
  }

  /**
   * Verifies the signup address with the 6-digit code from the verification email, for someone who
   * is not signed in (the "check your email" screen, a deactivated unused account). Exactly what the
   * link does (see completeEmailVerification), so it also reactivates an account the unused-account
   * sweep deactivated. The code only works for the primary address it was mailed to.
   *
   * Every failure, an unknown address included, gets the same answer after the same delay, so the
   * form reveals nothing about which addresses have accounts. Limited per address and per account
   * here, and per client IP by the resolver.
   */
  async verifyEmailCode(email: string, code: string): Promise<boolean> {
    const normalizedEmail = normalizeEmail(email)
    const digits = normalizeVerificationCode(code)
    // Counted before the lookup, so an unknown address is limited exactly like a real one.
    if (!digits || (await this.codeAttemptsExhausted(`address:${normalizedEmail}`))) {
      return this.refuseVerificationCode()
    }
    // Only the primary address: the code verifies the primary, and was mailed only to it.
    const primary = await this.data.email.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' }, primary: true },
      select: { user: { select: { id: true, firstName: true } } },
    })
    if (!primary?.user) {
      return this.refuseVerificationCode()
    }
    await this.redeemVerificationCode(primary.user, normalizedEmail, digits)
    return true
  }

  /**
   * The signed-in form of verifyEmailCode: the code for the caller's own primary address. Open to
   * an unverified account (`@AllowUnverifiedEmail()`). Returns the refreshed account.
   */
  async verifyMyEmailCode(userId: string, code: string): Promise<PrismaUser> {
    const digits = normalizeVerificationCode(code)
    if (!digits) return this.refuseVerificationCode()
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: { emails: true },
    })
    const primary = user?.emails.find(entry => entry.primary)?.email
    if (!user || !primary) return this.refuseVerificationCode()
    return this.redeemVerificationCode(user, normalizeEmail(primary), digits)
  }

  /**
   * Checks `code` against the one stored for the account and `email`, and verifies on a match.
   * A wrong code counts against the stored one; at EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS it is
   * thrown away. The match is consumed by a compare-and-set on the stored hash, so a code works once
   * even when two submissions race.
   */
  private async redeemVerificationCode(
    user: { id: string; firstName?: string | null },
    email: string,
    code: string,
  ): Promise<PrismaUser> {
    if (
      (await this.codeAttemptsExhausted(`user:${user.id}`)) ||
      (await this.dailyWrongCodeCapReached(user.id))
    ) {
      return this.refuseVerificationCode()
    }
    const stored = await this.data.user.findUnique({
      where: { id: user.id },
      select: {
        emailVerificationCodeHash: true,
        emailVerificationCodeExpires: true,
        emailVerificationCodeAttempts: true,
      },
    })
    const storedHash = stored?.emailVerificationCodeHash
    const usable =
      !!storedHash &&
      !!stored.emailVerificationCodeExpires &&
      stored.emailVerificationCodeExpires.getTime() > Date.now() &&
      stored.emailVerificationCodeAttempts < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS
    if (!usable) return this.refuseVerificationCode()

    const given = hashVerificationCode(this.signingSecret(), user.id, email, code)
    if (!verificationCodeHashesMatch(storedHash, given)) {
      await this.recordWrongVerificationCode(user.id, storedHash)
      await this.countWrongCodeToday(user.id)
      return this.refuseVerificationCode()
    }

    const verified = await this.completeEmailVerification(
      user,
      tx =>
        tx.user.updateMany({
          where: {
            id: user.id,
            emailVerificationCodeHash: storedHash,
            emailVerificationCodeExpires: { gt: new Date() },
            emailVerificationCodeAttempts: { lt: EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS },
          },
          data: EMAIL_VERIFIED_FIELDS,
        }),
      { method: 'code', expectedEmail: email },
    )
    if (!verified) return this.refuseVerificationCode()
    return verified
  }

  /** One wrong try against the stored code; the code is thrown away at the limit. */
  private async recordWrongVerificationCode(userId: string, storedHash: string): Promise<void> {
    const counted = await this.data.user.updateMany({
      where: { id: userId, emailVerificationCodeHash: storedHash },
      data: { emailVerificationCodeAttempts: { increment: 1 } },
    })
    if (counted.count === 0) return
    await this.data.user.updateMany({
      where: {
        id: userId,
        emailVerificationCodeHash: storedHash,
        emailVerificationCodeAttempts: { gte: EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS },
      },
      data: { emailVerificationCodeHash: null, emailVerificationCodeExpires: null },
    })
  }

  /**
   * Whether the account has used up its EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT for the day. The
   * throttler storage has no read, so the cap is a separate lock key that countWrongCodeToday blocks:
   * asked with an unreachable limit, increment() only reports a block that already exists.
   */
  private async dailyWrongCodeCapReached(userId: string): Promise<boolean> {
    const { isBlocked } = await this.throttlerStorage.increment(
      `verify-code-day-lock:${userId}`,
      DAY_MS,
      Number.MAX_SAFE_INTEGER,
      DAY_MS,
      'verify-code-day',
    )
    return isBlocked
  }

  /** Counts a wrong code against the day; at the limit, locks code entry until the day is over. */
  private async countWrongCodeToday(userId: string): Promise<void> {
    const { totalHits, timeToExpire } = await this.throttlerStorage.increment(
      `verify-code-day:${userId}`,
      DAY_MS,
      EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT,
      DAY_MS,
      'verify-code-day',
    )
    if (totalHits < EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT) return
    // Until the day's count expires (timeToExpire is in seconds), at least a minute.
    const remaining = Math.max(60_000, (timeToExpire || 0) * 1000)
    await this.throttlerStorage.increment(
      `verify-code-day-lock:${userId}`,
      remaining,
      0,
      remaining,
      'verify-code-day',
    )
  }

  /** Counts one code attempt under `key`; true once the per-window limit is used up. */
  private async codeAttemptsExhausted(key: string): Promise<boolean> {
    const { isBlocked } = await this.throttlerStorage.increment(
      `verify-code:${key}`,
      EMAIL_VERIFICATION_CODE_WINDOW_MS,
      EMAIL_VERIFICATION_CODE_ACCOUNT_LIMIT,
      EMAIL_VERIFICATION_CODE_WINDOW_MS,
      'verify-code',
    )
    return isBlocked
  }

  private async refuseVerificationCode(): Promise<never> {
    await this.addBruteForceDelay()
    throw new BadRequestException(INVALID_CODE_MESSAGE)
  }

  /**
   * Mails the unused-account sweep's notice to an account it has just deactivated: "we deactivate
   * unused accounts, click to keep yours", with the date it will be deleted, a signed single-use
   * "keep my account" link (see keepAccount) and a fresh 6-digit code. Returns false, sending
   * nothing, when the account has no primary address or it changed meanwhile; a delivery failure
   * throws. Either way the sweep undoes the deactivation.
   */
  async sendUnusedAccountNotice(userId: string, deleteOn: Date): Promise<boolean> {
    return mailUnusedAccountNotice(
      {
        db: this.data,
        signer: this.jwtService,
        mailer: this.emailService,
        secret: this.signingSecret(),
        siteUrl: this.config.get<string>('siteUrl') ?? '',
        appName: this.config.get<string>('app.name') ?? '',
      },
      userId,
      deleteOn,
    )
  }

  /**
   * The "keep my account" link from the unused-account sweep's notice. Verifies the email exactly
   * like the verification link (the pending organization bootstrap included), which also
   * reactivates the account; works while the account is deactivated. Single use: the first click
   * spends the link. Idempotent: a later click, or one after the account was verified another way,
   * answers true and changes nothing. It never signs anyone in; the web sends them to login.
   */
  async keepAccount(token: string): Promise<boolean> {
    let claims: KeepAccountClaims
    try {
      claims = this.jwtService.verify<KeepAccountClaims & object>(token, {
        audience: KEEP_ACCOUNT_AUDIENCE,
      })
    } catch {
      throw new BadRequestException(INVALID_KEEP_LINK_MESSAGE)
    }
    const { userId, email, nonce } = claims
    if (typeof userId !== 'string' || typeof email !== 'string' || typeof nonce !== 'string') {
      throw new BadRequestException(INVALID_KEEP_LINK_MESSAGE)
    }
    const user = await this.data.user.findUnique({ where: { id: userId } })
    if (!user) throw new BadRequestException(INVALID_KEEP_LINK_MESSAGE)

    if (user.keepAccountTokenId === nonce) {
      const kept = await this.completeEmailVerification(
        user,
        tx =>
          tx.user.updateMany({
            where: { id: userId, keepAccountTokenId: nonce },
            data: EMAIL_VERIFIED_FIELDS,
          }),
        { method: 'keep-link', expectedEmail: email },
      )
      if (kept) return true
    }

    // Already followed (another click won, or the code or the verification link got there first):
    // the account is verified and active, which is all the link would do.
    const current = await this.data.user.findUnique({
      where: { id: userId },
      select: { accountVerifiedAt: true, isActive: true, unusedAccountDeactivatedAt: true },
    })
    if (current?.accountVerifiedAt && current.isActive && !current.unusedAccountDeactivatedAt) {
      return true
    }
    throw new BadRequestException(INVALID_KEEP_LINK_MESSAGE)
  }

  /**
   * What verifying the signup address does, by whichever means (the link, the code, the keep link),
   * in one transaction: `consume` spends the link, code or keep link with a compare-and-set on the
   * User row (which also takes that row's lock); then the primary address is marked verified, the
   * account is verified (creating a password signup's organization the first time, see
   * completeAccountVerification), and an account the unused-account sweep deactivated is
   * reactivated. With `expectedEmail`, the primary address must still be that one, or nothing is
   * written (the code and keep link are bound to the address they were mailed to).
   *
   * Returns the refreshed account, or null when `consume` matched nothing (already used, expired,
   * superseded) or the address changed.
   */
  private async completeEmailVerification(
    user: { id: string; firstName?: string | null },
    consume: (tx: Prisma.TransactionClient) => Promise<{ count: number }>,
    options: { method: VerificationMethod; expectedEmail?: string },
  ): Promise<PrismaUser | null> {
    let result
    try {
      result = await this.data.$transaction(async tx => {
        const consumed = await consume(tx)
        if (consumed.count === 0) {
          return null
        }
        if (options.expectedEmail !== undefined) {
          const primary = await tx.email.findFirst({ where: { userId: user.id, primary: true } })
          if (!primary?.email || normalizeEmail(primary.email) !== options.expectedEmail) {
            throw new StaleVerificationAddressError()
          }
        }
        // The first verification is when a password signup's organization is created, in this same
        // transaction and under the User row lock the compare-and-set above took. A second attempt
        // waits on that lock, then finds the link or code spent; a later verification finds the
        // organization name already claimed. Either way there is only ever one organization.
        const activation = await completeAccountVerification(tx, user.id)
        // The Email row and the User flag must never disagree: `emailValidated` tracks the PRIMARY
        // email's verified state, and queries that filter on `verified: true` (primary promotion,
        // deletion validation, admin filters) read the row.
        const verified = await tx.email.updateMany({
          where: { userId: user.id, primary: true },
          data: { verified: true },
        })
        const reactivated = await reactivateUnusedAccount(tx, user.id)
        const refreshed = await tx.user.findUniqueOrThrow({ where: { id: user.id } })
        return { updatedUser: refreshed, verifiedEmails: verified, activation, reactivated }
      })
    } catch (error) {
      if (error instanceof StaleVerificationAddressError) return null
      throw error
    }
    if (!result) return null
    const { updatedUser, verifiedEmails, activation, reactivated } = result

    // A zero match means the account has no primary Email row at all. Logged rather than rolled
    // back: verification neither caused this state nor can repair it.
    if (verifiedEmails.count === 0) {
      Logger.error(
        `Email verification marked user ${user.id} validated but found no primary Email row to ` +
          `verify. This account's email records are inconsistent and need manual repair.`,
      )
    }

    await recordAuditLog(this.data, {
      actorUserId: user.id,
      entityId: user.id,
      entityType: 'User',
      action: 'EMAIL_VERIFIED',
      changes: {
        method: options.method,
        primaryEmailRowsVerified: verifiedEmails.count,
        ...(activation.organizationId && { organizationId: activation.organizationId }),
        ...(reactivated && { reactivated: true }),
      },
    })

    // Send welcome email after successful verification
    const appName = this.config.get('app.name')
    const siteUrl = this.config.get('siteUrl')
    const primaryEmail = await this.data.email.findFirst({
      where: { userId: user.id, primary: true },
    })

    if (primaryEmail?.email) {
      await this.emailService.sendTemplate(primaryEmail.email, {
        templateId: 'welcome',
        variables: {
          userName: user?.firstName || 'there',
          appName,
          dashboardUrl: `${siteUrl}/dashboard`,
        },
      })
    }

    return updatedUser
  }

  /**
   * Confirms that whoever holds this session is the account's owner, before a change that would
   * otherwise let a borrowed or stolen session keep the account: changing the email address, the
   * password, or the two-factor settings.
   *
   * - An account with a password confirms with that password.
   * - An account without one (it signs in through a provider) confirms with a 6-digit code mailed
   *   to its CURRENT primary address (requestAccountConfirmationCode), single use.
   *
   * Every attempt counts against one per-account limit before anything is checked, so neither the
   * password nor the code can be guessed without limit from inside a session.
   */
  private async assertAccountConfirmed(
    user: PrismaUser,
    confirmation: AccountConfirmation,
    wrongPasswordMessage = 'Current password is incorrect',
  ): Promise<void> {
    const { isBlocked } = await this.throttlerStorage.increment(
      `account-confirmation:${user.id}`,
      ACCOUNT_CONFIRMATION_WINDOW_MS,
      ACCOUNT_CONFIRMATION_ATTEMPT_LIMIT,
      ACCOUNT_CONFIRMATION_WINDOW_MS,
      'account-confirmation',
    )
    if (isBlocked) {
      throw new ThrottlerException(
        'Too many attempts to confirm this account. Please wait a while and try again.',
      )
    }

    if (user.password) {
      if (!confirmation.currentPassword) {
        throw forbiddenWithCode(
          API_ERROR_CODES.REAUTHENTICATION_REQUIRED,
          'Enter your current password to confirm this change.',
        )
      }
      if (!validatePassword(confirmation.currentPassword, user.password)) {
        await this.addBruteForceDelay()
        throw new BadRequestException(wrongPasswordMessage)
      }
      return
    }

    const digits = normalizeVerificationCode(confirmation.emailCode)
    if (!digits) {
      throw forbiddenWithCode(
        API_ERROR_CODES.REAUTHENTICATION_REQUIRED,
        'Enter the confirmation code we emailed to your current address to confirm this change.',
      )
    }
    await this.redeemAccountConfirmationCode(user.id, digits)
  }

  /**
   * assertAccountConfirmed for a caller that has only the account's id: what
   * AccountConfirmationGuard runs before linking or unlinking a sign-in provider, issuing an API
   * token, deleting the account or transferring an organization.
   */
  async confirmAccountAction(userId: string, confirmation: AccountConfirmation): Promise<void> {
    const user = await this.data.user.findUnique({ where: { id: userId } })
    if (!user) {
      throw new NotFoundException('User not found')
    }
    await this.assertAccountConfirmed(user, confirmation)
  }

  /**
   * Tells the account's primary address that a way into the account was added (a sign-in
   * provider, an API token), so an owner whose session someone else used finds out. Never fails
   * the change it reports.
   */
  async sendAccountSecurityNotice(
    userId: string,
    noticeTitle: string,
    noticeBody: string,
  ): Promise<void> {
    try {
      const user = await this.data.user.findUnique({
        where: { id: userId },
        select: { firstName: true, emails: { where: { primary: true }, select: { email: true } } },
      })
      const email = user?.emails?.[0]?.email
      if (!user || !email) return
      await this.sendSecurityNotice(email, user, noticeTitle, noticeBody)
    } catch (error) {
      Logger.warn(
        `Security notice for user ${userId} was not sent: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      )
    }
  }

  /**
   * Mails the signed-in account a 6-digit code that confirms one sensitive change (see
   * assertAccountConfirmed). Only for an account with no password: one that has a password confirms
   * with it, and is never mailed a code that could stand in for it. The code goes to the account's
   * current primary address, never to one the caller names.
   */
  async requestAccountConfirmationCode(userId: string): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: { emails: true },
    })
    const primary = user?.emails.find(entry => entry.primary)?.email
    if (!user || !primary) {
      throw new BadRequestException('No primary email found for this account')
    }
    if (user.password) {
      throw new BadRequestException('This account confirms changes with its password.')
    }
    const { isBlocked } = await this.throttlerStorage.increment(
      `account-confirmation-code:${user.id}`,
      ACCOUNT_CONFIRMATION_WINDOW_MS,
      ACCOUNT_CONFIRMATION_CODE_SEND_LIMIT,
      ACCOUNT_CONFIRMATION_WINDOW_MS,
      'account-confirmation',
    )
    const today = await this.throttlerStorage.increment(
      `account-confirmation-code-day:${user.id}`,
      DAY_MS,
      ACCOUNT_CONFIRMATION_CODE_DAILY_SEND_LIMIT,
      DAY_MS,
      'account-confirmation',
    )
    if (isBlocked || today.isBlocked) {
      throw new ThrottlerException(
        'Too many confirmation codes requested. Please wait a while and try again.',
      )
    }

    const email = normalizeEmail(primary)
    const code = generateVerificationCode()
    const stored = await this.storeForPrimary(user.id, email, {
      confirmationCodeHash: hashAccountConfirmationCode(this.signingSecret(), user.id, email, code),
      confirmationCodeExpires: verificationCodeExpiry(),
      confirmationCodeAttempts: 0,
    })
    if (!stored) {
      throw new BadRequestException('Your email address just changed. Please try again.')
    }
    // Never the code. Recorded once it is stored: the previous code is dead from here on.
    await recordAuditLog(this.data, {
      actorUserId: user.id,
      entityId: user.id,
      entityType: 'User',
      action: 'ACCOUNT_CONFIRMATION_CODE_SENT',
    })
    await this.emailService.sendTemplate(email, {
      templateId: 'account-confirmation-code',
      variables: {
        userName: user.firstName || 'there',
        appName: this.config.get('app.name'),
        confirmationCode: code,
        codeExpirationMinutes: EMAIL_VERIFICATION_CODE_TTL_MINUTES,
      },
    })
    return true
  }

  /**
   * Spends the account's confirmation code. The code is bound to the account and the primary
   * address it was mailed to; a wrong one counts against it, and it is thrown away after
   * EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS. Consumed by compare-and-set, so it confirms one change.
   *
   * Wrong codes also count against the account's day, the cap the verification code has
   * (EMAIL_VERIFICATION_CODE_DAILY_WRONG_LIMIT, shared with it): asking for a new code does not
   * buy a fresh run of guesses. The code has its own columns, so neither code replaces the other.
   */
  private async redeemAccountConfirmationCode(userId: string, code: string): Promise<void> {
    if (await this.dailyWrongCodeCapReached(userId)) return this.refuseVerificationCode()
    const stored = await this.data.user.findUnique({
      where: { id: userId },
      select: {
        confirmationCodeHash: true,
        confirmationCodeExpires: true,
        confirmationCodeAttempts: true,
        emails: { where: { primary: true }, select: { email: true } },
      },
    })
    const storedHash = stored?.confirmationCodeHash
    const primary = stored?.emails?.[0]?.email
    const usable =
      !!storedHash &&
      !!primary &&
      !!stored.confirmationCodeExpires &&
      stored.confirmationCodeExpires.getTime() > Date.now() &&
      stored.confirmationCodeAttempts < EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS
    if (!usable) return this.refuseVerificationCode()

    const given = hashAccountConfirmationCode(
      this.signingSecret(),
      userId,
      normalizeEmail(primary),
      code,
    )
    if (!verificationCodeHashesMatch(storedHash, given)) {
      await this.recordWrongConfirmationCode(userId, storedHash)
      await this.countWrongCodeToday(userId)
      return this.refuseVerificationCode()
    }
    const consumed = await this.data.user.updateMany({
      where: {
        id: userId,
        confirmationCodeHash: storedHash,
        confirmationCodeExpires: { gt: new Date() },
        confirmationCodeAttempts: { lt: EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS },
      },
      data: {
        confirmationCodeHash: null,
        confirmationCodeExpires: null,
        confirmationCodeAttempts: 0,
      },
    })
    if (consumed.count === 0) return this.refuseVerificationCode()
  }

  /** One wrong try against the stored confirmation code, which is thrown away at the limit. */
  private async recordWrongConfirmationCode(userId: string, storedHash: string): Promise<void> {
    const counted = await this.data.user.updateMany({
      where: { id: userId, confirmationCodeHash: storedHash },
      data: { confirmationCodeAttempts: { increment: 1 } },
    })
    if (counted.count === 0) return
    await this.data.user.updateMany({
      where: {
        id: userId,
        confirmationCodeHash: storedHash,
        confirmationCodeAttempts: { gte: EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS },
      },
      data: { confirmationCodeHash: null, confirmationCodeExpires: null },
    })
  }

  /** Tells the account's address about a security-relevant change. Never fails the change. */
  private async sendSecurityNotice(
    email: string,
    user: { firstName?: string | null },
    noticeTitle: string,
    noticeBody: string,
  ): Promise<void> {
    await this.sendWithoutRevealing(
      () =>
        this.emailService.sendTemplate(email, {
          templateId: 'account-security-notice',
          variables: {
            userName: user.firstName || 'there',
            appName: this.config.get('app.name'),
            noticeTitle,
            noticeBody,
            securityUrl: `${this.config.get('siteUrl')}/settings/security`,
          },
        }),
      `Security notice to ${email}`,
    )
  }

  /**
   * Starts an email change. The caller confirms the account first (assertAccountConfirmed): a
   * session alone must not be able to move the account to another address, since whoever controls
   * the address controls password reset. The confirmation runs before anything about the new
   * address is looked up or answered.
   */
  async changeEmail(
    userId: string,
    newEmail: string,
    sessionInfo?: SessionInfo,
    confirmation: AccountConfirmation = {},
  ): Promise<boolean> {
    const cleanEmail = newEmail?.trim()?.toLowerCase()

    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: { emails: true },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    await this.assertAccountConfirmed(user, confirmation)

    // Check if email is already in use
    const existingEmail = await this.data.email.findUnique({
      where: { email: cleanEmail },
    })

    if (existingEmail) {
      throw new BadRequestException('This email is already in use')
    }

    // Generate verification token
    const verifyToken = generateToken()
    const verifyExpires = generateExpireDate()

    // Find the current primary email
    const primaryEmail = user.emails.find(e => e.primary)

    if (!primaryEmail) {
      throw new BadRequestException('No primary email found')
    }

    // One transaction, User row FIRST. Clearing the signup verification token matters because it
    // was minted for the OLD address, yet verifyEmail() verifies whatever is primary at redemption
    // time — left alive, a link sent to the old address would verify the new one. Every token
    // mint and redemption path locks the User row before touching Email, so taking it first here
    // serializes them against this change instead of letting them interleave (or deadlock).
    //
    // Only while the account is still at the generation it was confirmed at: a claim, a password
    // reset or a sign-out everywhere in between moves it on, and a change confirmed before that
    // must not move the account's address after it.
    await this.data.$transaction(async tx => {
      const current = await tx.user.updateMany({
        where: { id: user.id, authGeneration: user.authGeneration },
        // The code is bound to the old address by its hash already; cleared anyway, so nothing
        // minted for the old address survives the change.
        data: {
          emailValidated: false,
          validateEmailToken: null,
          validateEmailTokenExpires: null,
          emailVerificationCodeHash: null,
          emailVerificationCodeExpires: null,
          emailVerificationCodeAttempts: 0,
          confirmationCodeHash: null,
          confirmationCodeExpires: null,
          confirmationCodeAttempts: 0,
        },
      })
      if (current.count === 0) {
        throw new UnauthorizedException('Your session is no longer valid. Please sign in again.')
      }
      await tx.email.update({
        where: { id: primaryEmail.id },
        data: {
          email: cleanEmail,
          verified: false,
          verifyToken,
          verifyExpires,
        },
      })
    })

    // Log security event with IP context
    await this.securityEvents.logEmailChanged(userId, primaryEmail.email, cleanEmail, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    // The address that just stopped being the account's is told, so an owner whose session was
    // used by someone else finds out.
    await this.sendSecurityNotice(
      primaryEmail.email,
      user,
      `Your ${this.config.get('app.name')} email address was changed`,
      `The email address on your account was changed to ${cleanEmail}. This address no longer signs in to the account.`,
    )

    // Send verification email to new address
    const appName = this.config.get('app.name')
    const siteUrl = this.config.get('siteUrl')
    const verificationUrl = `${siteUrl}/verify-email?token=${verifyToken}&type=change`

    await this.emailService.sendTemplate(cleanEmail, {
      templateId: 'email-verification',
      variables: {
        userName: user?.firstName || 'there',
        verificationUrl,
        appName,
        expirationHours: 24,
      },
    })

    Logger.log(`Email change requested for user ${userId}: ${primaryEmail.email} → ${cleanEmail}`)

    return true
  }

  async verifyEmailChange(token: string): Promise<User> {
    const email = await this.data.email.findFirst({
      where: { verifyToken: token },
      include: { user: true },
    })

    if (!email?.user) {
      throw new NotFoundException('Invalid or already used verification token')
    }

    if (!email.verifyExpires) {
      throw new BadRequestException('No verification expiration found')
    }

    if (email.verifyExpires.valueOf() < new Date(Date.now()).valueOf()) {
      throw new BadRequestException('Your verification token has expired')
    }

    const userId = email.userId
    if (!userId) {
      throw new BadRequestException('Email verification record is missing a user')
    }

    // Consume the token only if the row still carries it. A second changeEmail() rewrites this
    // same row with a new address and a new token, so the read above can be stale: without the
    // compare-and-set, a link mailed to address A would verify address B written after it.
    // User row first, matching changeEmail(); throwing rolls the User update back.
    // The expiry is part of the compare-and-set too, so a token that expires after the read above
    // cannot still be redeemed. The user is returned as read after the Email write, with its emails,
    // so the response shows the address verified.
    const updatedUser = await this.data.$transaction(async tx => {
      await tx.user.update({
        where: { id: userId },
        data: { emailValidated: true },
      })
      // An account that changed its address before it ever verified one is verified now.
      await completeAccountVerification(tx, userId)
      const consumed = await tx.email.updateMany({
        where: { id: email.id, verifyToken: token, verifyExpires: { gt: new Date() } },
        data: {
          verified: true,
          verifyToken: null,
          verifyExpires: null,
        },
      })
      if (consumed.count === 0) {
        throw new NotFoundException('Invalid or already used verification token')
      }
      return tx.user.findUniqueOrThrow({ where: { id: userId }, include: authUserRelations })
    })

    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: email.id,
      entityType: 'Email',
      action: 'EMAIL_CHANGE_VERIFIED',
      changes: { email: email.email },
    })

    Logger.log(`Email change verified for user ${email.userId}: ${email.email}`)

    return updatedUser
  }

  async changePassword(
    userId: string,
    input: ChangePasswordInput,
    sessionInfo?: SessionInfo,
    currentSessionId?: string,
  ): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    if (!user.password) {
      throw new BadRequestException('User does not have a password set')
    }

    // Verify current password, under the per-account confirmation limit.
    await this.assertAccountConfirmed(user, { currentPassword: input.currentPassword })

    // Hash new password
    const hashedNewPassword = hashPassword(input.newPassword)

    // Check if new password matches current password
    if (validatePassword(input.newPassword, user.password)) {
      throw new BadRequestException('New password cannot be the same as your current password')
    }

    // Check password history (prevent reuse of last 5 passwords)
    const passwordHistory = await this.data.passwordHistory.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 5,
    })

    for (const historicalPassword of passwordHistory) {
      if (validatePassword(input.newPassword, historicalPassword.passwordHash)) {
        throw new BadRequestException(
          'This password was used recently. Please choose a different password.',
        )
      }
    }

    // Update password
    await this.data.user.update({
      where: { id: userId },
      data: { password: hashedNewPassword },
    })

    // Save current password to history
    await this.data.passwordHistory.create({
      data: {
        userId,
        passwordHash: user.password,
      },
    })

    // Log security event with IP context
    await this.securityEvents.logPasswordChanged(userId, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    // Send password changed notification
    const appName = this.config.get('app.name')
    const primaryEmail = await this.data.email.findFirst({
      where: { userId: user.id, primary: true },
    })

    if (primaryEmail?.email) {
      await this.emailService.sendTemplate(primaryEmail.email, {
        templateId: 'password-changed',
        variables: {
          userName: user?.firstName || 'there',
          appName,
          changeTime: new Date(),
        },
      })
    }

    // Keep the password-changing browser session active, but revoke other sessions.
    await this.sessionService.invalidateAllUserSessions(userId, currentSessionId)
    Logger.log(
      `Password changed for user ${userId} - other sessions invalidated` +
        (currentSessionId ? ` (kept current session ${currentSessionId})` : ''),
    )

    return true
  }

  /**
   * Options:
   * - `adminAuthGeneration`: the admin's generation as read when their own request authenticated
   *   (JwtStrategy's user row). Omitted, it is read here.
   * - `replacedSessionId`: the admin's session whose cookie the emulation token replaces. It is
   *   ended once the emulation token exists, so it is not left valid with nobody holding it.
   *   endEmulation gives the admin a new session. Omit it when the admin's credential is not being
   *   replaced (a bearer-header client keeps its token).
   */
  async emulateUser(
    input: EmulateUserInput,
    adminId: string,
    options: {
      sessionInfo?: SessionInfo
      adminAuthGeneration?: number
      replacedSessionId?: string
    } = {},
  ) {
    Logger.log(`🎭 EmulateUser called: adminId=${adminId}, targetUserId=${input?.userId}`)

    const user = await this.data.user.findUnique({
      where: { id: input?.userId },
      include: { emails: true },
    })
    if (!user) {
      Logger.error(`❌ EmulateUser failed: No user found for id: ${input?.userId}`)
      throw new NotFoundException(`No user found for id: ${input?.userId}`)
    }

    await this.accessControl.assertCanManagePrincipal(adminId, user.id, 'emulate')

    Logger.log(`✅ EmulateUser: User found - ${user.firstName} ${user.lastName}`)

    // Log emulation start to AuditLog
    await this.data.auditLog.create({
      data: {
        entityId: user.id,
        entityType: 'User',
        action: 'EMULATION_STARTED',
        userId: adminId,
        changes: {
          adminId,
          emulatedUserId: user.id,
          emulatedUserEmail: user.emails?.find(e => e.primary)?.email,
        },
      },
    })

    Logger.log(`Admin ${adminId} started emulating user ${user.id}`)

    // Sign user with emulation flag. The token gets a session owned by the admin, so it can be
    // revoked like any other session of theirs.
    const result = await this.signUser(user, false, adminId, options.sessionInfo, {
      adminAuthGeneration: options.adminAuthGeneration,
    })

    if (options.replacedSessionId) {
      await this.data.userSession.updateMany({
        where: { id: options.replacedSessionId, userId: adminId, isValid: true },
        data: { isValid: false },
      })
    }

    Logger.log(`🎭 EmulateUser: Returning token with emulation flag`)
    return result
  }

  async endEmulation(token: string, sessionInfo?: SessionInfo): Promise<UserToken> {
    // Verified, not decoded: the admin this returns to is read from the token, so an unverified
    // token could name any admin.
    const decoded = this.verifyToken<EmulationTokenPayload>(token)

    if (!decoded?.isEmulating || !decoded?.originalAdminId || !decoded?.userId) {
      throw new BadRequestException('Not currently emulating a user')
    }

    const emulatedUserId = decoded.userId
    const adminId = decoded.originalAdminId

    // Get the admin user
    const admin = await this.data.user.findUnique({ where: { id: adminId } })
    if (!admin) {
      throw new NotFoundException('Original admin user not found')
    }

    const adminAuthGeneration = claimedAuthGeneration(decoded.adminAuthGeneration)
    if (admin.authGeneration !== adminAuthGeneration) {
      throw new BadRequestException('Not currently emulating a user')
    }

    // End the emulation session by compare-and-set, so the emulation token stops working and the
    // same token cannot be exchanged for an admin session twice.
    const ended = decoded.sessionId
      ? await this.data.userSession.updateMany({
          where: { id: decoded.sessionId, userId: adminId, isValid: true },
          data: { isValid: false },
        })
      : { count: 0 }
    if (ended.count === 0) {
      throw new BadRequestException('Not currently emulating a user')
    }

    // Log emulation end to AuditLog
    await this.data.auditLog.create({
      data: {
        entityId: emulatedUserId,
        entityType: 'User',
        action: 'EMULATION_ENDED',
        userId: adminId,
        changes: {
          adminId,
          emulatedUserId,
        },
      },
    })

    Logger.log(`Admin ${adminId} ended emulation of user ${emulatedUserId}`)

    // Return admin to a session of their own (no emulation), under the generation the emulation
    // token was issued with.
    return this.signUser(admin, false, undefined, sessionInfo ?? {}, {
      authGeneration: adminAuthGeneration,
    })
  }

  /**
   * The third unauthenticated mail sender, alongside register and resendVerificationEmail, and the
   * same two problems: it mails an attacker-chosen address on every call, and it used to answer
   * `<email> is not a user` — an enumeration oracle that the web form rendered verbatim.
   *
   * ALWAYS returns true now, so a caller learns nothing about whether the address is registered.
   */
  async forgotPassword(
    email: string,
    sessionInfo?: SessionInfo,
    captchaToken?: string,
  ): Promise<boolean> {
    await this.turnstile.assertValid(captchaToken)

    const user = await this.findUserByEmail(email)

    if (!user) {
      Logger.warn(`Password reset requested for non-existing user ${email}`)
      // See resendVerificationEmail: blunts the timing signal without pretending to erase it.
      await this.addBruteForceDelay()
      return true
    }

    const passwordResetToken = generateToken()
    const passwordResetExpires = generateExpireDate()

    await this.data.user.update({
      where: { id: user.id },
      data: { passwordResetToken, passwordResetExpires },
    })

    // Log security event with IP context
    await this.securityEvents.logPasswordResetRequested(user.id, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    const appName = this.config.get('app.name')
    const siteUrl = this.config.get('siteUrl')
    const resetUrl = `${siteUrl}/reset-password?token=${passwordResetToken}`

    await this.sendWithoutRevealing(
      () =>
        this.emailService.sendTemplate(email, {
          templateId: 'password-reset',
          variables: {
            userName: user?.firstName || 'there',
            resetUrl,
            appName,
            expirationMinutes: 30,
          },
        }),
      `Password reset email to ${email}`,
    )
    return true
  }

  async resetPassword(password: string, token: string, sessionInfo?: SessionInfo): Promise<User> {
    const user = await this.data.user.findFirst({ where: { passwordResetToken: token } })

    if (!user) {
      // Never log the token itself: it is a credential until it is used or expires.
      Logger.warn('A password reset was attempted with an unknown or already used token')
      throw new Error(`This token has been used or is invalid.`)
    }

    if (!user?.passwordResetExpires) {
      throw new Error('No password reset expiration date found.')
    }

    if (user?.passwordResetExpires?.valueOf() < new Date(Date.now()).valueOf()) {
      Logger.warn(
        `A password reset token for user ${user.id} expired on ${user.passwordResetExpires.toISOString()}`,
      )
      throw new Error(`Your password reset token has expired.`)
    }

    const hashedPassword = hashPassword(password)

    // Check if new password matches current password
    if (user.password && validatePassword(password, user.password)) {
      throw new BadRequestException('New password cannot be the same as your current password')
    }

    // Check password history (prevent reuse of last 5 passwords)
    const passwordHistory = await this.data.passwordHistory.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: 5,
    })

    for (const historicalPassword of passwordHistory) {
      if (validatePassword(password, historicalPassword.passwordHash)) {
        throw new BadRequestException(
          'This password was used recently. Please choose a different password.',
        )
      }
    }

    // A reset is account recovery: whoever asked for it may be locking out someone holding a
    // stolen session, so every existing session goes. Unlike changePassword there is no current
    // session to spare — the reset flow is unauthenticated and the user signs in afterwards.
    //
    // Sessions are not the only credentials: the auth generation also moves, which retires every
    // token issued under the old one (including 2FA temp tokens and any token still being issued
    // by a login that checked the old password).
    //
    // The revocation commits in the SAME transaction as the new password and the consumed token.
    // Run separately, a failure after the password write would leave the reset done, the token
    // spent, and every stolen session still valid. Logging and mail follow the commit.
    //
    // The token is consumed by compare-and-set: the write matches only while this token is still
    // on the account and unexpired. The read above may be stale — two requests holding the same
    // token can both pass it, and updating by id alone would let the second overwrite the password
    // with a token the first already spent. A zero match writes nothing and the reset fails.
    const result = await this.data.$transaction(async tx => {
      const consumed = await tx.user.updateMany({
        where: {
          id: user.id,
          passwordResetToken: token,
          passwordResetExpires: { gt: new Date(Date.now()) },
        },
        data: {
          passwordResetToken: null,
          passwordResetExpires: null,
          password: hashedPassword,
          authGeneration: { increment: 1 },
        },
      })
      if (consumed.count === 0) {
        return null
      }

      // Save old password to history if it exists
      if (user.password) {
        await tx.passwordHistory.create({
          data: {
            userId: user.id,
            passwordHash: user.password,
          },
        })
      }

      const revoked = await tx.userSession.updateMany({
        where: { userId: user.id, isValid: true },
        data: { isValid: false },
      })
      const updated = await tx.user.findUniqueOrThrow({ where: { id: user.id } })
      return { updatedUser: updated, revokedSessions: revoked.count }
    })
    if (!result) {
      throw new Error(`This token has been used or is invalid.`)
    }
    const { updatedUser, revokedSessions } = result
    Logger.log(`Password reset for user ${user.id} - ${revokedSessions} sessions invalidated`)

    // Log security event with IP context
    await this.securityEvents.logPasswordChanged(user.id, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    // Send password changed notification
    const appName = this.config.get('app.name')
    const primaryEmail = await this.data.email.findFirst({
      where: { userId: user.id, primary: true },
    })

    if (primaryEmail?.email) {
      await this.emailService.sendTemplate(primaryEmail.email, {
        templateId: 'password-changed',
        variables: {
          userName: user?.firstName || 'there',
          appName,
          changeTime: new Date(),
        },
      })
    }

    return updatedUser
  }

  /**
   * Mint the short-lived (5 minute) token that stands in for a completed first factor while the
   * user is challenged for 2FA. It is NOT a session token: it carries no session id, and no
   * session row is created until `complete2FALogin` verifies the second factor.
   *
   * Every login path that authenticates a first factor (password, OAuth, ...) must route
   * 2FA-enabled users through this instead of `signUser`, otherwise the second factor is skipped.
   * Pass the user row the first factor was checked against: its `authGeneration` goes in the
   * token, and complete2FALogin refuses the token once that generation has moved on.
   *
   * `jti` makes every token distinct, also two issued in the same second: the attempts at the code
   * are counted per token (TwoFactorAttemptLimiter), so each sign-in must have its own.
   */
  createTemp2FAToken(user: { id: string; authGeneration: number }, rememberMe = false): string {
    return this.jwtService.sign(
      {
        userId: user.id,
        temp2FA: true,
        remember: rememberMe,
        authGeneration: user.authGeneration,
        jti: randomUUID(),
      },
      { expiresIn: TEMP_2FA_TOKEN_TTL_SECONDS, audience: TEMP_2FA_AUDIENCE },
    )
  }

  /**
   * Sign a session token. The token carries the user's auth generation as read together with the
   * credential check: `options.authGeneration` when given, else `user.authGeneration`. Re-reading it
   * here would let a token issued during a concurrent revocation outlive it, so the row is read only
   * when the caller's object does not have it.
   *
   * An emulation token's session is owned by the admin and also carries the admin's generation.
   */
  async signUser(
    user: User & { authGeneration?: number },
    rememberMe = false,
    emulatingAdminId?: string,
    sessionInfo?: SessionInfo,
    options: SignUserOptions = {},
  ): Promise<UserToken> {
    // Emulation: 1 hour. Otherwise Remember Me: 30 days, else 7 days.
    let lifetime: (typeof TOKEN_LIFETIMES)[keyof typeof TOKEN_LIFETIMES] = TOKEN_LIFETIMES.standard
    if (emulatingAdminId) {
      lifetime = TOKEN_LIFETIMES.emulation
    } else if (rememberMe) {
      lifetime = TOKEN_LIFETIMES.remembered
    }

    const payload: AuthTokenClaims = {
      userId: user.id,
      authGeneration: options.authGeneration ?? (await this.authGenerationOf(user)),
    }

    // If emulating, add emulation data to JWT
    Logger.log(`🔍 signUser called with emulatingAdminId: ${emulatingAdminId}`)
    if (emulatingAdminId) {
      payload.isEmulating = true
      payload.originalAdminId = emulatingAdminId
      payload.adminAuthGeneration =
        options.adminAuthGeneration ?? (await this.authGenerationOf({ id: emulatingAdminId }))
      Logger.log(`🎭 Emulation JWT created: userId=${user?.id}, adminId=${emulatingAdminId}`)
    } else {
      Logger.log(`⚠️ No emulatingAdminId provided - creating normal JWT`)
    }

    // Create session if session info is provided. Emulation always gets one, owned by the admin:
    // JwtStrategy refuses emulation tokens without a session, since nothing could revoke them.
    if (sessionInfo || emulatingAdminId) {
      const sessionId = await this.sessionService.createSession(
        emulatingAdminId ?? user.id,
        sessionInfo ?? {},
        false, // 2FA verification status - will be updated later if needed
        new Date(Date.now() + lifetime.ms),
      )
      payload.sessionId = sessionId
    }

    // Claim names only: the payload holds the session id and user identifiers.
    Logger.debug(`Signing JWT with claims: ${Object.keys(payload).join(', ')}`)
    const token = this.jwtService.sign(payload, { expiresIn: lifetime.expiresIn })
    return { token, user }
  }

  validateUser(userId: string) {
    return this.data.user.findUnique({
      where: { id: userId },
      include: authUserRelations,
    })
  }

  /**
   * Whether a verified token's claims still hold for `user`, the row JwtStrategy loaded for it:
   * same auth generation, a valid session owned by the right user, and for emulation the admin's
   * generation too. See isAuthTokenCurrent.
   */
  isTokenCurrent(
    claims: AuthTokenClaims,
    user: { id: string; authGeneration: number },
  ): Promise<boolean> {
    return isAuthTokenCurrent(this.data, claims, user)
  }

  /**
   * Moves the session's `lastActiveAt` forward, at most once per SESSION_ACTIVITY_INTERVAL_MS, so
   * "used after the signup day" (the unused-account sweep) sees an account kept in use from the
   * session register gave it. One conditional write; never fails the request. Emulation sessions
   * belong to the admin and are not the account's activity.
   */
  async recordSessionActivity(claims: AuthTokenClaims): Promise<void> {
    if (!claims.sessionId || claims.isEmulating) return
    const now = Date.now()
    try {
      await this.data.userSession.updateMany({
        where: {
          id: claims.sessionId,
          lastActiveAt: { lt: new Date(now - SESSION_ACTIVITY_INTERVAL_MS) },
        },
        data: { lastActiveAt: new Date(now) },
      })
    } catch (error) {
      Logger.warn(
        `Session activity not recorded: ${error instanceof Error ? error.message : 'unknown error'}`,
      )
    }
  }

  private async authGenerationOf(user: { id: string; authGeneration?: number }): Promise<number> {
    if (typeof user.authGeneration === 'number') {
      return user.authGeneration
    }
    const row = await this.data.user.findUnique({
      where: { id: user.id },
      select: { authGeneration: true },
    })
    // No row means no user, and JwtStrategy refuses a token whose user does not exist.
    return row?.authGeneration ?? 0
  }

  async updateMyProfile(userId: string, input: UpdateMyProfileInput): Promise<User> {
    const updated = await this.data.user.update({
      where: { id: userId },
      data: {
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: input.displayName,
      },
      include: authUserRelations,
    })

    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: userId,
      entityType: 'User',
      action: 'PROFILE_UPDATED',
      changes: {
        ...(input.firstName !== undefined && { firstName: input.firstName }),
        ...(input.lastName !== undefined && { lastName: input.lastName }),
        ...(input.displayName !== undefined && { displayName: input.displayName }),
      },
    })

    return updated
  }

  getUserFromToken(token: string) {
    const userId = this.jwtService.decode(token)['userId']
    return this.data.user.findUnique({
      where: { id: userId },
      include: authUserRelations,
    })
  }

  findUserByEmail(email: string): Promise<PrismaUser | null> {
    const cleanEmail = email?.trim()?.toLowerCase()
    return this.data.user.findFirst({
      where: {
        emails: {
          some: {
            email: {
              equals: cleanEmail,
              mode: 'insensitive',
            },
          },
        },
      },
      include: authUserRelations,
    })
  }

  public setCookie(res: Response, token: string): Response {
    const cookie = this.config.getOrThrow<{ name: string; options: CookieOptions }>('api.cookie')
    return res?.cookie(cookie.name, token, cookie.options)
  }

  public clearCookie(res: Response): Response {
    const cookie = this.config.getOrThrow<{ name: string; options: CookieOptions }>('api.cookie')
    const response = res.clearCookie(cookie.name, cookie.options)

    // A deployment may have changed from an API-host-only cookie to a shared parent-domain
    // cookie. Browsers retain both because they have different scopes, so clear the legacy
    // host-only variant as well whenever the configured cookie has a domain.
    if (cookie.options.domain) {
      const hostOnlyOptions = { ...cookie.options }
      delete hostOnlyOptions.domain
      response.clearCookie(cookie.name, hostOnlyOptions)
    }

    return response
  }

  public getCookieName(): string {
    return this.config.getOrThrow<{ name: string }>('api.cookie').name
  }

  /**
   * The token's claims, or null when its signature does not verify against JWT_SECRET. Never act
   * on a token's claims without this: `decode()` checks nothing, so anyone can write a token naming
   * any user, session or admin. `ignoreExpiration` is for logout only, where an expired but genuine
   * token may still end its own session.
   */
  public verifyToken<TPayload extends object = Record<string, unknown>>(
    token: string,
    options: { ignoreExpiration?: boolean } = {},
  ): TPayload | null {
    try {
      const verified: unknown = this.jwtService.verify(token, {
        ignoreExpiration: options.ignoreExpiration ?? false,
      })
      return verified && typeof verified === 'object' ? (verified as TPayload) : null
    } catch {
      return null
    }
  }

  /**
   * Unlock a locked user account (admin function)
   */
  async unlockAccount(userId: string, sessionInfo?: SessionInfo): Promise<User> {
    const user = await this.data.user.findUnique({ where: { id: userId } })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    const updatedUser = await this.data.user.update({
      where: { id: userId },
      data: {
        lockedUntil: null,
        failedLoginCount: 0,
        // The second-factor attempt limits are keyed by this stamp (TwoFactorAttemptLimiter), so
        // a new one gives the account clean counts: the support path for an owner locked out of
        // code entry by someone who knows their password.
        twoFactorLimitsResetAt: new Date(),
      },
    })

    // Log security event with IP context
    await this.securityEvents.logAccountUnlocked(userId, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    Logger.log(`Account unlocked for user ${userId}`)

    return updatedUser
  }

  /**
   * Setup 2FA - Generate secret and QR code
   */
  async setup2FA(userId: string): Promise<Setup2FAOutput> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: { emails: { where: { primary: true } } },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    if (user.twoFactorEnabled) {
      throw new BadRequestException('2FA is already enabled for this account')
    }

    const primaryEmail = user.emails[0]?.email || user.id
    const issuer = this.config.get('twoFactor.issuer')

    const { secret, otpauthUrl } = generate2FASecret(issuer, primaryEmail)

    if (!otpauthUrl) {
      throw new BadRequestException('Failed to generate 2FA URL')
    }

    const qrCode = await generateQRCode(otpauthUrl)

    // Store secret temporarily (encrypted) - user must verify before it's fully enabled
    const encryptionKey = this.config.get('twoFactor.encryptionKey')
    const encryptedSecret = encryptSecret(secret, encryptionKey)

    await this.data.user.update({
      where: { id: userId },
      data: {
        twoFactorSecret: encryptedSecret,
        twoFactorEnabled: false, // Not enabled until verified
      },
    })

    // Never the secret, QR code or otpauth URL: any of them is the second factor itself.
    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: userId,
      entityType: 'User',
      action: 'TWO_FACTOR_SETUP_STARTED',
    })

    Logger.log(`2FA setup initiated for user ${userId}`)

    return {
      secret,
      qrCode,
      otpauthUrl,
    }
  }

  /**
   * Verify 2FA code and enable 2FA
   */
  async enable2FA(
    userId: string,
    code: string,
    sessionInfo?: SessionInfo,
    confirmation: AccountConfirmation = {},
  ): Promise<Enable2FAOutput> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: { emails: true },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    if (!user.twoFactorSecret) {
      throw new BadRequestException('2FA setup not initiated. Please call setup2FA first.')
    }

    if (user.twoFactorEnabled) {
      throw new BadRequestException('2FA is already enabled')
    }

    // The authenticator code first: it is checked against the secret this caller was just shown
    // (setup2FA), so it proves nothing and guards nothing, and a typo here must not use up the
    // single-use mailed confirmation code checked next.
    const stored = readTwoFactorSecret(user.twoFactorSecret, twoFactorKeys(this.config))
    if (!stored) throw new Error('The stored 2FA secret could not be decrypted')
    const window = this.config.get('twoFactor.window')

    const isValid = verify2FACode(stored.secret, code, window)

    if (!isValid) {
      throw new BadRequestException('Invalid 2FA code')
    }

    // A session alone must not be able to enrol an authenticator: whoever enrols it owns the
    // account's second factor, and the owner is locked out.
    await this.assertAccountConfirmed(user, confirmation)
    await storeUnderCurrentKey(this.data, user, stored)

    // Generate backup codes
    const backupCodes = generateBackupCodes(10)
    const hashedBackupCodes = backupCodes.map(hashBackupCode)

    // Enable 2FA and store backup codes
    await this.data.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: true,
        twoFactorMethod: 'AUTHENTICATOR',
        twoFactorRecoveryCodes: hashedBackupCodes,
      },
    })

    // Log security event with IP context
    await this.securityEvents.log2FAEnabled(userId, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    // Send 2FA enabled notification email
    const primaryEmail = user.emails?.find(e => e.primary)?.email
    if (primaryEmail) {
      const appName = this.config.get('app.name')
      const siteUrl = this.config.get('siteUrl')
      const securityUrl = `${siteUrl}/settings/security`

      await this.emailService.sendTemplate(primaryEmail, {
        templateId: 'twofa-enabled',
        variables: {
          userName: user.firstName || 'there',
          appName,
          securityUrl,
          backupCodesCount: backupCodes.length,
        },
      })
    }

    Logger.log(`2FA enabled for user ${userId}`)

    return {
      success: true,
      backupCodes, // Return plain codes once - user must save them
    }
  }

  /**
   * Disable 2FA
   */
  async disable2FA(
    userId: string,
    input: Disable2FAInput,
    sessionInfo?: SessionInfo,
  ): Promise<boolean> {
    const user = await this.data.user.findUnique({ where: { id: userId } })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    if (!user.twoFactorEnabled) {
      throw new BadRequestException('2FA is not enabled')
    }

    // The password before disabling 2FA; for an account with no password, the code mailed to its
    // current address. Limited per account either way.
    await this.assertAccountConfirmed(
      user,
      { currentPassword: input.password, emailCode: input.emailCode },
      'Invalid password',
    )

    // Disable 2FA and clear secrets
    await this.data.user.update({
      where: { id: userId },
      data: {
        twoFactorEnabled: false,
        twoFactorSecret: null,
        twoFactorRecoveryCodes: [],
        twoFactorMethod: 'NONE',
      },
    })

    // Log security event with IP context
    await this.securityEvents.log2FADisabled(userId, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })

    Logger.log(`2FA disabled for user ${userId}`)

    return true
  }

  /**
   * Verify 2FA code during login
   */
  async verify2FALogin(
    userId: string,
    code: string,
    sessionInfo?: SessionInfo,
    pendingLoginToken?: string,
  ): Promise<boolean> {
    const user = await this.data.user.findUnique({ where: { id: userId } })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      throw new BadRequestException('2FA is not enabled for this account')
    }

    // Counted before the code is looked at, authenticator and backup codes alike, so the limits
    // hold for any number of attempts sent at once. Past a limit every code is refused, the right
    // one included, without being checked.
    const account = {
      id: user.id,
      authGeneration: user.authGeneration ?? 0,
      limitsResetAt: user.twoFactorLimitsResetAt,
    }
    const attempt = await this.twoFactorAttempts.countAttempt(account, pendingLoginToken)
    if (attempt !== 'allowed') {
      await this.securityEvents.logTwoFactorCodeRejected(userId, {
        ipAddress: sessionInfo?.ipAddress,
        userAgent: sessionInfo?.userAgent,
        metadata: { reason: attempt },
      })
      await this.addBruteForceDelay()
      throw attempt === 'pending-login-void'
        ? forbiddenWithCode(
            API_ERROR_CODES.TWO_FACTOR_ATTEMPTS_EXCEEDED,
            'Too many incorrect codes. Please sign in again.',
          )
        : new BadRequestException(
            'Too many incorrect codes for this account. Please wait a while and try again.',
          )
    }

    // Decrypt secret and verify code. A secret no key reads (undefined) fails the authenticator
    // check only: a backup code still works below.
    const stored = readTwoFactorSecret(user.twoFactorSecret, twoFactorKeys(this.config))
    const window = this.config.get('twoFactor.window')

    const isValid = stored !== undefined && verify2FACode(stored.secret, code, window)

    if (isValid) {
      await storeUnderCurrentKey(this.data, user, stored)
      await this.recordTwoFactorVerification(userId, 'totp')
      return true
    }

    // Check if it's a backup code — consume it ATOMICALLY.
    //
    // The previous read-modify-write (read array → splice in memory → write back) had two races:
    // (1) two concurrent logins with the SAME code both read it as present and both succeed
    //     (a single-use code authenticates two sessions); (2) two concurrent logins with DIFFERENT
    //     codes clobber each other's write-back, resurrecting an already-used code.
    //
    // `array_remove` operates on the live column value inside a single UPDATE, and the
    // `= ANY(...)` guard makes the removal conditional on the code still being present. The row is
    // locked for the duration, so a concurrent UPDATE re-evaluates the guard against the committed
    // post-update value. The affected-row count is therefore 1 for exactly one winner and 0 for any
    // loser — the login only succeeds when this consume removed exactly one code.
    const hashedCode = hashBackupCode(code)
    // Bump "updatedAt" in the same statement: raw $executeRaw bypasses Prisma's @updatedAt, so
    // without this a consumed recovery code would leave User.updatedAt stale (breaking anything that
    // keys off it — audit/debug/cache invalidation).
    const affected = await this.data.$executeRaw`
      UPDATE "User"
      SET "twoFactorRecoveryCodes" = array_remove("twoFactorRecoveryCodes", ${hashedCode}),
          "updatedAt" = NOW()
      WHERE "id" = ${userId} AND ${hashedCode} = ANY("twoFactorRecoveryCodes")
    `

    if (affected === 1) {
      await storeUnderCurrentKey(this.data, user, stored)
      Logger.log(`Backup code used for 2FA login by user ${userId}`)
      await this.recordTwoFactorVerification(userId, 'backup_code')
      return true
    }

    if (stored === undefined) {
      // No configured key reads the stored secret, so no authenticator code can ever be right:
      // that is the server's fault, not a wrong guess. It does not count toward the day's lock and
      // the owner is not told that someone knows their password. The caller gets the same answer
      // as for a wrong code; the attempt limits above still held.
      Logger.error(
        `2FA secret of user ${userId} cannot be read with any configured key: authenticator codes cannot be checked until the key is restored (see the 2FA key rotation docs)`,
      )
      return false
    }

    // A rejected code is a SecurityEvent on the account, not an AuditLog row with the owner as
    // actor: at sign-in the caller has only passed the password step, so the account is the subject
    // of this event, not the one acting.
    const lockedForTheDay = await this.twoFactorAttempts.countWrongCode(account)
    await this.securityEvents.logTwoFactorCodeRejected(userId, {
      ipAddress: sessionInfo?.ipAddress,
      userAgent: sessionInfo?.userAgent,
    })
    if (lockedForTheDay) {
      // Once per day and auth generation: countWrongCode says so only for the code that trips it.
      await this.sendAccountSecurityNotice(
        userId,
        `Sign-in codes for your ${this.config.get('app.name')} account are locked for today`,
        'Too many wrong two-factor codes were entered for your account, so no code is accepted until tomorrow. ' +
          'Sign-in asks for a code only after the correct password, so if this was not you, someone most likely knows your password: ' +
          'reset it with "Forgot your password?" on the sign-in page. Resetting it also lifts this lock at once. ' +
          'If it was you, you can wait until tomorrow or ask support to unlock your account.',
      )
    }
    return false
  }

  /** Never records the code itself. */
  private recordTwoFactorVerification(
    userId: string,
    method: 'totp' | 'backup_code',
  ): Promise<void> {
    return recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: userId,
      entityType: 'User',
      action: 'TWO_FACTOR_CODE_VERIFIED',
      changes: { method },
    })
  }

  /**
   * Complete 2FA login - verify code and return full session token
   */
  async complete2FALogin(
    tempToken: string,
    code: string,
    sessionInfo?: SessionInfo,
  ): Promise<UserToken> {
    // Verify (not just decode) the temp token: check the signature and expiry against JWT_SECRET.
    // `decode()` performs neither, so a client could forge `{ temp2FA, userId }` for any victim and
    // drop the password factor entirely, as well as bypass the intended 5-minute lifetime.
    let decoded: {
      temp2FA?: boolean
      userId?: string
      remember?: boolean
      authGeneration?: number
    } | null
    try {
      // The audience keeps a session token, or any other token signed with this secret, from
      // standing in for the hand-off.
      decoded = this.jwtService.verify(tempToken, { audience: TEMP_2FA_AUDIENCE })
    } catch {
      throw new BadRequestException('Invalid or expired 2FA token')
    }

    if (!decoded?.temp2FA || !decoded?.userId) {
      throw new BadRequestException('Invalid or expired 2FA token')
    }

    const userId = decoded.userId
    const rememberMe = decoded.remember || false
    const authGeneration = claimedAuthGeneration(decoded.authGeneration)

    // The first factor this token stands for was checked under the user's generation at the time.
    // Once it has moved on (a password reset, say), the token no longer proves anything.
    const current = await this.data.user.findUnique({
      where: { id: userId },
      select: { authGeneration: true, isActive: true },
    })
    if (current?.authGeneration !== authGeneration) {
      throw new BadRequestException('Invalid or expired 2FA token')
    }
    if (current.isActive === false) {
      throw new BadRequestException('Account has been disabled. Please contact support.')
    }

    // Verify the 2FA code
    const isValid = await this.verify2FALogin(userId, code, sessionInfo, tempToken)

    if (!isValid) {
      throw new BadRequestException('Invalid 2FA code. Please try again.')
    }

    // Get full user data
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: authUserRelations,
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    // Update login success
    await this.data.user.update({
      where: { id: userId },
      data: {
        lastSuccessfulLogin: new Date(),
      },
    })

    // Log successful login
    const primaryEmail = user.emails?.find(e => e.primary)?.email || 'unknown'
    await this.data.loginAttempt.create({
      data: {
        userId: user.id,
        email: primaryEmail,
        success: true,
      },
    })

    // Return full session token. Recorded only once the session exists and the token is signed,
    // so a failure in either does not leave a completed login in the trail.
    // Signed under the temp token's generation, not a fresh read, so a revocation that lands
    // while this login completes still applies to the session it issues.
    const userToken = await this.signUser(user, rememberMe, undefined, sessionInfo, {
      authGeneration,
    })

    await recordAuditLog(this.data, {
      actorUserId: user.id,
      entityId: user.id,
      entityType: 'User',
      action: 'LOGIN_2FA_COMPLETED',
      changes: { rememberMe },
    })

    Logger.log(`2FA login completed for user ${userId}`)

    return userToken
  }

  /**
   * Get all active sessions for current user
   */
  async getUserSessions(userId: string, currentSessionId?: string): Promise<UserSessionOutput[]> {
    const sessions = await this.sessionService.getUserActiveSessions(userId)

    // Map to output format and mark current session
    return sessions.map(session => ({
      ...session,
      deviceInfo: session.deviceInfo ?? undefined,
      ipAddress: session.ipAddress ?? undefined,
      isCurrent: session.id === currentSessionId,
    }))
  }

  /**
   * Invalidate a specific session
   */
  async invalidateSession(userId: string, sessionId: string): Promise<boolean> {
    // Verify the session belongs to the user
    const session = await this.data.userSession.findFirst({
      where: {
        id: sessionId,
        userId,
      },
    })

    if (!session) {
      throw new NotFoundException('Session not found or does not belong to this user')
    }

    await this.sessionService.invalidateSession(sessionId)
    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: sessionId,
      entityType: 'UserSession',
      action: 'SESSION_INVALIDATED',
    })
    Logger.log(`Session ${sessionId} invalidated by user ${userId}`)
    return true
  }

  /**
   * End the session a logout presented. Attributed to the session's owner; a session id that
   * resolves to no session has nobody to attribute it to, so nothing is recorded.
   */
  async logout(sessionId: string, userId: string): Promise<void> {
    // Only the token's own session: a verified token naming a session that belongs to someone else
    // ends nothing and records nothing.
    const session = await this.data.userSession.findUnique({
      where: { id: sessionId },
      select: { userId: true },
    })
    if (!session || session.userId !== userId) {
      Logger.warn(`Logout presented session ${sessionId}, which does not belong to user ${userId}`)
      return
    }
    await this.sessionService.invalidateSession(sessionId)
    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: sessionId,
      entityType: 'UserSession',
      action: 'LOGOUT',
    })
  }

  /**
   * Invalidate all sessions except the current one
   */
  async invalidateAllSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const count = await this.sessionService.invalidateAllUserSessions(userId, exceptSessionId)
    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: userId,
      entityType: 'User',
      action: 'ALL_SESSIONS_INVALIDATED',
      changes: { count, keptCurrentSession: Boolean(exceptSessionId) },
    })
    Logger.log(
      `User ${userId} invalidated ${count} sessions` +
        (exceptSessionId ? ` (kept current session)` : ''),
    )
    return count
  }

  /**
   * Export all user data (GDPR compliance)
   */
  async exportUserData(userId: string) {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: {
        emails: true,
        phoneNumbers: true,
        addresses: true,
        links: true,
        images: true,
        organizations: {
          include: {
            organization: true,
            role: {
              include: {
                permissions: true,
              },
            },
          },
        },
        UserPreference: true,
        activeSessions: true,
        SecurityEvent: {
          orderBy: { createdAt: 'desc' },
          take: 100, // Last 100 security events
        },
        loginAttempts: {
          orderBy: { createdAt: 'desc' },
          take: 50, // Last 50 login attempts
        },
      },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    // Remove sensitive data
    const {
      password,
      passwordResetToken,
      passwordResetExpires,
      validateEmailToken,
      validateEmailTokenExpires,
      twoFactorSecret,
      twoFactorRecoveryCodes,
      ...safeUserData
    } = user

    const exportData = {
      personalInformation: {
        id: safeUserData.id,
        firstName: safeUserData.firstName,
        lastName: safeUserData.lastName,
        displayName: safeUserData.displayName,
        bio: safeUserData.bio,
        isSuperAdmin: safeUserData.isSuperAdmin,
        createdAt: safeUserData.createdAt,
        updatedAt: safeUserData.updatedAt,
      },
      emails: safeUserData.emails.map(e => ({
        email: e.email,
        emailType: e.emailType,
        primary: e.primary,
        verified: e.verified,
        createdAt: e.createdAt,
      })),
      phoneNumbers: safeUserData.phoneNumbers.map(p => ({
        phone: p.phone,
        phoneType: p.phoneType,
        primary: p.primary,
        createdAt: p.createdAt,
      })),
      addresses: safeUserData.addresses.map(a => ({
        address1: a.address1,
        address2: a.address2,
        city: a.city,
        region: a.region,
        postalCode: a.postalCode,
        addressType: a.addressType,
        isPrimary: a.isPrimary,
        createdAt: a.createdAt,
      })),
      links: safeUserData.links,
      preferences: safeUserData.UserPreference,
      organizations: safeUserData.organizations.map(om => ({
        organizationName: om.organization.name,
        roleName: om.role.name,
        permissions: om.role.permissions.map(p => `${p.subject}:${p.action}`),
        joinedAt: om.createdAt,
      })),
      securityInformation: {
        emailValidated: safeUserData.emailValidated,
        twoFactorEnabled: safeUserData.twoFactorEnabled,
        twoFactorMethod: safeUserData.twoFactorMethod,
        lastSuccessfulLogin: safeUserData.lastSuccessfulLogin,
        lastFailedLogin: safeUserData.lastFailedLogin,
        isActive: safeUserData.isActive,
        deactivatedAt: safeUserData.deactivatedAt,
        termsAcceptedAt: safeUserData.termsAcceptedAt,
        privacyPolicyAcceptedAt: safeUserData.privacyPolicyAcceptedAt,
      },
      activeSessions: safeUserData.activeSessions.map(s => ({
        deviceInfo: s.deviceInfo,
        ipAddress: s.ipAddress,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
        twoFactorVerified: s.twoFactorVerified,
      })),
      securityEvents: safeUserData.SecurityEvent.map(e => ({
        eventType: e.eventType,
        ipAddress: e.ipAddress,
        userAgent: e.userAgent,
        metadata: e.metadata,
        createdAt: e.createdAt,
      })),
      loginHistory: safeUserData.loginAttempts.map(l => ({
        email: l.email,
        success: l.success,
        reason: l.reason,
        ipAddress: l.ipAddress,
        userAgent: l.userAgent,
        location: l.location,
        createdAt: l.createdAt,
      })),
    }

    Logger.log(`User data exported for user ${userId}`)

    return {
      userData: exportData,
      exportedAt: new Date(),
      userId,
    }
  }

  /**
   * Delete user account (soft delete)
   */
  async deleteUserAccount(userId: string): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      include: {
        organizations: {
          include: {
            role: true,
            organization: {
              include: {
                members: true,
              },
            },
          },
        },
      },
    })

    if (!user) {
      throw new NotFoundException('User not found')
    }

    // Check if user is the sole owner of any organizations
    const ownedOrganizations = user.organizations.filter(
      om => om.role.name === 'Owner' && om.organization.members.length === 1,
    )

    if (ownedOrganizations.length > 0) {
      throw new BadRequestException(
        'You are the sole owner of one or more organizations. Please transfer ownership or delete the organizations before deleting your account.',
      )
    }

    // Soft delete: deactivate account instead of hard delete
    await this.data.user.update({
      where: { id: userId },
      data: {
        isActive: false,
        deactivatedAt: new Date(),
        // The owner's own choice: verifying the email must never bring the account back.
        unusedAccountDeactivatedAt: null,
        keepAccountTokenId: null,
        // Retire every token issued to the account, not only those tied to a session
        authGeneration: { increment: 1 },
        // Invalidate all sessions
        activeSessions: {
          updateMany: {
            where: { userId },
            data: { isValid: false },
          },
        },
      },
    })

    await recordAuditLog(this.data, {
      actorUserId: userId,
      entityId: userId,
      entityType: 'User',
      action: 'ACCOUNT_DELETED',
      changes: { softDelete: true },
    })

    Logger.warn(`User account deleted (soft delete): ${userId}`)

    return true
  }

  /**
   * Transfer organization ownership to another member
   */
  async transferOrganizationOwnership(
    currentOwnerId: string,
    organizationId: string,
    newOwnerUserId: string,
  ): Promise<boolean> {
    // Read and written under the membership lock: two transfers, or a transfer racing a removal
    // or a role change, run one after the other and the later one sees the earlier one's result.
    await retryMembershipTransaction(this.data, async tx => {
      await lockOrganizationMemberships(tx, organizationId, [currentOwnerId, newOwnerUserId])

      // Verify current owner: this organization's own Owner role, not any role with that name
      const currentOwnerMembership = await tx.organizationMember.findFirst({
        where: {
          userId: currentOwnerId,
          organizationId,
          role: {
            name: 'Owner',
            organizationId,
          },
        },
        select: { id: true },
      })

      if (!currentOwnerMembership) {
        throw new BadRequestException('You are not the owner of this organization')
      }

      // Verify new owner is a member
      const newOwnerMembership = await tx.organizationMember.findFirst({
        where: {
          userId: newOwnerUserId,
          organizationId,
        },
        select: { id: true },
      })

      if (!newOwnerMembership) {
        throw new BadRequestException('New owner must be a member of the organization')
      }

      // Get Owner and Admin roles
      const ownerRole = await tx.role.findFirst({
        where: {
          name: 'Owner',
          organizationId,
        },
      })

      const adminRole = await tx.role.findFirst({
        where: {
          name: 'Admin',
          organizationId,
        },
      })

      if (!ownerRole || !adminRole) {
        throw new Error('Organization roles not properly configured')
      }

      // Every row of each user, so a duplicated membership cannot keep a stale role. Promote
      // after demoting, so a transfer to oneself leaves the owner in place.
      await tx.organizationMember.updateMany({
        where: { userId: currentOwnerId, organizationId },
        data: { roleId: adminRole.id },
      })
      await tx.organizationMember.updateMany({
        where: { userId: newOwnerUserId, organizationId },
        data: { roleId: ownerRole.id },
      })
      await tx.auditLog.create({
        data: {
          userId: currentOwnerId,
          organizationId,
          entityId: organizationId,
          entityType: 'Organization',
          action: 'ORGANIZATION_OWNERSHIP_TRANSFERRED',
          changes: {
            previousOwnerUserId: currentOwnerId,
            newOwnerUserId,
            previousOwnerNewRoleId: adminRole.id,
          },
        },
      })
    })

    Logger.log(
      `Organization ${organizationId} ownership transferred from ${currentOwnerId} to ${newOwnerUserId}`,
    )

    return true
  }

  /**
   * Whether the session exists and has not been invalidated. A failed lookup throws rather than
   * answering false: "invalid" would log the user out over an outage.
   */
  async isSessionValid(sessionId: string): Promise<boolean> {
    const session = await this.data.userSession.findUnique({
      where: { id: sessionId },
      select: { isValid: true },
    })
    return session?.isValid ?? false
  }
}
