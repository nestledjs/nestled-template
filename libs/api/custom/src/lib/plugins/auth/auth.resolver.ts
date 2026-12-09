import { AuthService } from './auth.service'
import { requireSignedInSession } from './signed-in-session'
import { OAuthService } from './oauth.service'
import { SessionService } from './session.service'
import {
  Args,
  Context,
  Info,
  Mutation,
  Parent,
  Query,
  ResolveField,
  Resolver,
} from '@nestjs/graphql'
import { Logger, UnauthorizedException, UseGuards } from '@nestjs/common'
import { GraphQLResolveInfo } from 'graphql/type'
import { SkipThrottle } from '@nestjs/throttler'
import {
  AllowUnverifiedEmail,
  Authenticated,
  CtxUser,
  GqlAuthGuard,
  GqlThrottlerGuard,
  GqlUserThrottlerGuard,
  LoginThrottle,
  Public,
  RequirePlatformPermission,
  requestCookieValues,
  selectSessionToken,
} from '@nestled-template/api/utils'
import type { NestContextType } from '@nestled-template/api/utils'
import { isTrappedSignupAnswer, UserToken } from './models'
import { User } from '@nestled-template/api/core/models'
import {
  ChangeEmailInput,
  ChangePasswordInput,
  Disable2FAInput,
  EmulateUserInput,
  Enable2FAOutput,
  ForgotPasswordInput,
  LoginInput,
  RegisterInput,
  RegisterWithInvitationInput,
  ResetPasswordInput,
  Setup2FAOutput,
  VerifyEmailInput,
  VerifyEmailCodeInput,
  Verify2FAInput,
  OAuthProviderInfo,
  LinkOAuthInput,
  AccountConfirmationInput,
  UnlinkOAuthInput,
  OAuthProvider,
  UserSessionOutput,
  ExportUserDataOutput,
  TransferOwnershipInput,
  UpdateMyProfileInput,
  SignupSettings,
  AuthStatus,
} from './dto'
import { ConfigService } from '@nestjs/config'
import { ACCOUNT_CONFIRMATION_ARG, AccountConfirmationGuard } from './account-confirmation.guard'
import { normalizeEmail } from './auth.helper'
import { type AuthTokenClaims, isSessionCredential } from './auth-token-claims'

type EmulatedUser = User & {
  isEmulating?: boolean | null
  originalAdminId?: string | null
}

type SessionTokenPayload = {
  sessionId?: string | null
  userId?: string | null
  isEmulating?: boolean | null
  originalAdminId?: string | null
}

@Resolver(() => UserToken)
export class AuthResolver {
  constructor(
    private readonly service: AuthService,
    private readonly oauthService: OAuthService,
    private readonly sessionService: SessionService,
    private readonly config: ConfigService,
  ) {}

  // Open to an account that has not verified its email: the app shell reads it to show the
  // "verify your email" screen instead of the app.
  @Query(() => User, { nullable: true })
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  @AllowUnverifiedEmail()
  async me(@CtxUser() user: User, @Info() _info: GraphQLResolveInfo) {
    const validatedUser = await this.service.validateUser(user.id)
    // An authenticated caller always gets a user or a 401, never null. The guard has already
    // loaded this row (JwtStrategy), so a missing one means it was deleted mid-request: the session
    // is gone, and saying so as UNAUTHENTICATED lets the web judge it like any other rejected
    // session. A null `me` with no error is not a verdict the web can act on (it keeps the session
    // as unknown), so it must never stand in for "signed out". The field stays nullable in the
    // schema so the generated SDK types do not change.
    if (!validatedUser) throw new UnauthorizedException('User from token not found.')

    // The user object from @CtxUser() already has emulation fields attached by JwtStrategy
    // Preserve them in the validated user
    const userWithEmulation = user as EmulatedUser
    if (userWithEmulation.isEmulating && userWithEmulation.originalAdminId) {
      Logger.log(
        `[ME Query] 🎭 Emulation detected: admin ${userWithEmulation.originalAdminId} emulating user ${user.id}`,
      )
      return {
        ...validatedUser,
        isEmulating: true,
        originalAdminId: userWithEmulation.originalAdminId,
      }
    }

    return validatedUser
  }

  @Mutation(() => User)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  updateMyProfile(
    @CtxUser() user: User,
    @Args('input') input: UpdateMyProfileInput,
  ): Promise<User> {
    return this.service.updateMyProfile(user.id, input)
  }

  // Rate limited per client IP (LOGIN_THROTTLE_LIMIT per LOGIN_THROTTLE_TTL), separately from the
  // per-account lockout, and not against the signup limit. See GqlThrottlerGuard on TRUST_PROXY_HOPS.
  @Mutation(() => UserToken, { nullable: true })
  @UseGuards(GqlThrottlerGuard)
  @SkipThrottle({ signup: true })
  @LoginThrottle()
  @Public()
  async login(
    @Context() context: NestContextType,
    @Args('input') input: LoginInput,
  ): Promise<UserToken> {
    // Extract session info from request
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)

    const userToken = await this.service.login(input, sessionInfo)

    // If 2FA is required, return temp token without setting cookie
    if (userToken.requires2FA) {
      console.log('[Login] 2FA required - returning temp token')
      return userToken
    }

    // Normal login - set cookie
    if (!userToken?.token) {
      throw new Error('Unable to create login token')
    }

    // Set the JWT token cookie - this is all we need for authentication
    // The browser will automatically include this httpOnly cookie with all requests
    this.service.setCookie(context.res, userToken.token)

    console.log('[Login] Set JWT cookie for user:', {
      userId: userToken.user?.id,
      isSuperAdmin: userToken.user?.isSuperAdmin,
      tokenLength: userToken.token?.length,
    })

    return userToken
  }

  // The second factor is a 6-digit code, so it is limited like the password step: per client IP
  // and account here (the account the hand-off token names), and per pending sign-in, per account
  // and per day in the service (see TwoFactorAttemptLimiter). Guards run once per field, so every
  // aliased complete2FALogin in one document counts as its own attempt.
  @Mutation(() => UserToken, { nullable: true })
  @UseGuards(GqlThrottlerGuard)
  @SkipThrottle({ signup: true })
  @LoginThrottle()
  @Public()
  async complete2FALogin(
    @Context() context: NestContextType,
    @Args('tempToken') tempToken: string,
    @Args('code') code: string,
  ): Promise<UserToken> {
    // Extract session info from request
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)

    const userToken = await this.service.complete2FALogin(tempToken, code, sessionInfo)

    if (!userToken?.token) {
      throw new Error('Unable to complete 2FA login')
    }

    // Set the JWT token cookie
    this.service.setCookie(context.res, userToken.token)

    console.log('[2FA Login] Set JWT cookie for user:', {
      userId: userToken.user?.id,
      tokenLength: userToken.token?.length,
    })

    return userToken
  }

  @Mutation(() => Boolean, { nullable: true })
  @Public()
  async logout(@Context() context: NestContextType) {
    Logger.log('LOGOUT ++++++++')

    // Get session ID from JWT and invalidate it
    // Check both cookie and Authorization header
    let token = this.sessionCookieToken(context, { ignoreExpiration: true })

    // If no cookie token, check Authorization header
    if (!token) {
      const authHeader = context.req.headers?.authorization
      if (authHeader?.startsWith('Bearer ')) {
        token = authHeader.substring(7)
      }
    }

    // The cookie is cleared even when invalidation throws (e.g. a session already removed by
    // cleanup): leaving a dead credential in the browser helps nobody. The error still propagates.
    try {
      if (token) {
        const session = this.getSessionFromToken(token)
        if (session) {
          await this.service.logout(session.sessionId, session.userId)
          Logger.log(`Session ${session.sessionId} invalidated during logout`)
        }
      }
    } finally {
      this.service.clearCookie(context.res)
    }
    return true
  }

  // Unauthenticated and sends mail on every call, so it is rate limited per client IP. See
  // GqlThrottlerGuard for why this depends on TRUST_PROXY_HOPS being set correctly.
  //
  // With REQUIRE_EMAIL_VERIFICATION on, the answer is `status: VERIFICATION_REQUIRED` with no token
  // and no cookie: the account has no session until its email is verified.
  @Mutation(() => UserToken, { nullable: true })
  @UseGuards(GqlThrottlerGuard)
  @Public()
  async register(@Context() context: NestContextType, @Args('input') input: RegisterInput) {
    // Extract session info from request
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)

    const userToken = await this.service.register(input, sessionInfo)
    // REQUIRE_EMAIL_VERIFICATION: no session until the email is verified, so no cookie. A trapped
    // submission answers SIGNED_IN without a token (see AuthService.register): no cookie either, and
    // no error, which would tell the bot it was caught.
    if (
      userToken.status === AuthStatus.VERIFICATION_REQUIRED ||
      (!userToken.token && !userToken.user)
    ) {
      return userToken
    }
    if (!userToken.token) {
      throw new Error('Unable to register')
    }
    this.service.setCookie(context.res, userToken.token)
    return userToken
  }

  // What the public register form needs before it is shown: whether signup is open, and the signed
  // form token register checks the minimum time-to-submit against.
  @Query(() => SignupSettings)
  @Public()
  signupSettings(): SignupSettings {
    return this.service.signupSettings()
  }

  @Mutation(() => UserToken, { nullable: true })
  @Public()
  async registerWithInvitation(
    @Context() context: NestContextType,
    @Args('input') input: RegisterWithInvitationInput,
  ) {
    // Extract session info from request
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)

    const userToken = await this.service.registerWithInvitation(input, sessionInfo)
    if (!userToken) {
      throw new Error('Unable to register with invitation')
    }
    // VERIFICATION_REQUIRED (REQUIRE_EMAIL_VERIFICATION): no token, so no cookie.
    if (userToken.token) this.service.setCookie(context.res, userToken.token)
    return userToken
  }

  // Unauthenticated and mails an attacker-chosen address, exactly like register — same gate, plus
  // the login limit (whichever is stricter applies).
  @Mutation(() => Boolean, { nullable: true })
  @UseGuards(GqlThrottlerGuard)
  @LoginThrottle()
  @Public()
  forgotPassword(
    @Context() context: NestContextType,
    @Args('input') input: ForgotPasswordInput,
  ): Promise<boolean> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.forgotPassword(
      normalizeEmail(input?.email),
      sessionInfo,
      input?.captchaToken,
    )
  }

  @Mutation(() => User, { nullable: true })
  @Public()
  resetPassword(
    @Context() context: NestContextType,
    @Args('input') input: ResetPasswordInput,
  ): Promise<User> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.resetPassword(input.password, input.token, sessionInfo)
  }

  // Public resend for someone who is not signed in. Captcha'd and throttled because it mails an
  // arbitrary address. Signed-in users should use resendMyVerificationEmail below instead.
  @Mutation(() => Boolean)
  @UseGuards(GqlThrottlerGuard)
  @Public()
  resendVerificationEmail(
    @Context() context: NestContextType,
    @Args('email') email: string,
    @Args('captchaToken', { nullable: true }) captchaToken?: string,
  ) {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.resendVerificationEmail(email, captchaToken, sessionInfo)
  }

  // Resend to the signed-in user's own primary address. No captcha: the caller is authenticated
  // and cannot choose the recipient. It is open to an unverified account (the "verify your email"
  // screen uses it), and an account created before verification was required may carry someone
  // else's address, so it is rate limited per account (the signup limit, keyed by user).
  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard, GqlUserThrottlerGuard)
  @Authenticated()
  @AllowUnverifiedEmail()
  resendMyVerificationEmail(@CtxUser() user: User) {
    return this.service.resendMyVerificationEmail(user.id)
  }

  @Mutation(() => User)
  @Public()
  verifyEmail(@Args('input') input: VerifyEmailInput) {
    return this.service.verifyEmail(input.token)
  }

  // The 6-digit code from the verification email, signed out: same effect as the link. Limited per
  // client IP here (the login limit) and per address and account in the service; every failure
  // gets one answer, so it reveals nothing about which addresses have accounts.
  @Mutation(() => Boolean)
  @UseGuards(GqlThrottlerGuard)
  @SkipThrottle({ signup: true })
  @LoginThrottle()
  @Public()
  verifyEmailCode(@Args('input') input: VerifyEmailCodeInput): Promise<boolean> {
    return this.service.verifyEmailCode(input.email, input.code)
  }

  // The same code for the signed-in account's own address (the "verify your email" screen and
  // prompt). Open to an unverified account; limited per account.
  @Mutation(() => User)
  @UseGuards(GqlAuthGuard, GqlUserThrottlerGuard)
  @SkipThrottle({ signup: true })
  @LoginThrottle()
  @Authenticated()
  @AllowUnverifiedEmail()
  verifyMyEmailCode(@CtxUser() user: User, @Args('code') code: string) {
    return this.service.verifyMyEmailCode(user.id, code)
  }

  // The "keep my account" link from the unused-account sweep's notice: verifies the email and
  // reactivates the account. Signed, single use, idempotent; signs no one in.
  @Mutation(() => Boolean)
  @Public()
  keepAccount(@Args('token') token: string): Promise<boolean> {
    return this.service.keepAccount(token)
  }

  @Mutation(() => UserToken, { nullable: true })
  @RequirePlatformPermission('platform.users.emulate')
  async emulateUser(
    @Context() context: NestContextType,
    @CtxUser() admin: User,
    @Args('input') input: EmulateUserInput,
  ): Promise<UserToken> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    // The admin row JwtStrategy loaded for this request, so the emulation token is bound to the
    // generation the admin's own credentials were checked under.
    const { authGeneration } = admin as User & { authGeneration?: number }
    const userToken = await this.service.emulateUser(input, admin.id, {
      sessionInfo,
      adminAuthGeneration: authGeneration,
      replacedSessionId: this.getReplacedCookieSessionId(context, admin.id),
    })
    if (!userToken?.token) {
      throw new Error('Unable to emulate user')
    }
    this.service.setCookie(context.res, userToken?.token)
    return userToken
  }

  // Confirmed with the current password, or for an account with no password a code mailed to its
  // current address (requestAccountConfirmationCode). The service limits the attempts per account.
  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async changeEmail(
    @Context() context: NestContextType,
    @CtxUser() user: User,
    @Args('input') input: ChangeEmailInput,
  ): Promise<boolean> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.changeEmail(user.id, input.newEmail, sessionInfo, {
      currentPassword: input.currentPassword,
      emailCode: input.emailCode,
    })
  }

  // Mails the signed-in account, when it has no password, the code that confirms one sensitive
  // change (changeEmail, enable2FA, disable2FA). The recipient is the account's own current
  // address; the service limits how many are sent.
  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async requestAccountConfirmationCode(
    @CtxUser() user: User,
    @Context() context: NestContextType,
  ): Promise<boolean> {
    // No code is mailed for a request that could not use one (AccountConfirmationGuard).
    requireSignedInSession(user as User & { isEmulating?: boolean }, context, 'Requesting a code')
    return this.service.requestAccountConfirmationCode(user.id)
  }

  @Mutation(() => User)
  @Public()
  async verifyEmailChange(@Args('token') token: string): Promise<User> {
    return this.service.verifyEmailChange(token)
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async changePassword(
    @Context() context: NestContextType,
    @CtxUser() user: User,
    @Args('input') input: ChangePasswordInput,
  ): Promise<boolean> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    const token = this.sessionCookieToken(context)
    const currentSessionId = this.getSessionIdFromToken(token)

    return this.service.changePassword(user.id, input, sessionInfo, currentSessionId)
  }

  @Mutation(() => UserToken, { nullable: true })
  @UseGuards(GqlAuthGuard) // Changed from GqlAuthAdminGuard - we need to check JWT payload instead
  @Authenticated()
  async endEmulation(
    @CtxUser() user: User,
    @Context() context: NestContextType,
  ): Promise<UserToken> {
    // Check if current session is actually an emulation
    const userWithEmulation = user as EmulatedUser
    if (!userWithEmulation.isEmulating || !userWithEmulation.originalAdminId) {
      throw new Error('Not currently emulating a user')
    }

    Logger.log(
      `[EndEmulation] Admin ${userWithEmulation.originalAdminId} ending emulation of user ${user.id}`,
    )

    // Get token from cookie
    const token = this.sessionCookieToken(context)
    if (!token) {
      throw new Error('No authentication token found')
    }

    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    const userToken = await this.service.endEmulation(token, sessionInfo)
    if (!userToken?.token) {
      throw new Error('Unable to end emulation')
    }

    // Set new cookie with admin's session
    this.service.setCookie(context.res, userToken.token)
    return userToken
  }

  // RequirePlatformPermission already applies @Authenticated() and
  // @UseGuards(GqlAuthGuard, AccessPolicyGuard) — see access-policy.decorator.
  @Mutation(() => User)
  @RequirePlatformPermission('platform.users.manage')
  async unlockAccount(
    @Context() context: NestContextType,
    @Args('userId') userId: string,
  ): Promise<User> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.unlockAccount(userId, sessionInfo)
  }

  @Mutation(() => Setup2FAOutput)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async setup2FA(@CtxUser() user: User): Promise<Setup2FAOutput> {
    return this.service.setup2FA(user.id)
  }

  @Mutation(() => Enable2FAOutput)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async enable2FA(
    @Context() context: NestContextType,
    @CtxUser() user: User,
    @Args('input') input: Verify2FAInput,
  ): Promise<Enable2FAOutput> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.enable2FA(user.id, input.code, sessionInfo, {
      currentPassword: input.currentPassword,
      emailCode: input.emailCode,
    })
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async disable2FA(
    @Context() context: NestContextType,
    @CtxUser() user: User,
    @Args('input') input: Disable2FAInput,
  ): Promise<boolean> {
    const sessionInfo = this.sessionService.extractSessionInfo(context.req)
    return this.service.disable2FA(user.id, input, sessionInfo)
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async verify2FACode(
    @CtxUser() user: User,
    @Args('input') input: Verify2FAInput,
  ): Promise<boolean> {
    return this.service.verify2FALogin(user.id, input.code)
  }

  @Query(() => [OAuthProviderInfo])
  @Public()
  availableOAuthProviders(): OAuthProviderInfo[] {
    const providers: OAuthProviderInfo[] = []

    if (this.config.get<boolean>('oauth.google.enabled')) {
      providers.push({
        provider: OAuthProvider.GOOGLE,
        enabled: true,
        name: 'Google',
      })
    }

    if (this.config.get<boolean>('oauth.github.enabled')) {
      providers.push({
        provider: OAuthProvider.GITHUB,
        enabled: true,
        name: 'GitHub',
      })
    }

    return providers
  }

  // The four mutations under AccountConfirmationGuard would each let a borrowed session keep the
  // account or hand it on, so each asks for the password (or the mailed code) first.
  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  async linkOAuthAccount(
    @CtxUser() user: User,
    @Args('input') input: LinkOAuthInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<boolean> {
    await this.oauthService.linkOAuthAccount(
      user.id,
      input.provider,
      input.token,
      (user as User & { authGeneration?: number }).authGeneration,
    )
    const provider = input.provider === OAuthProvider.GOOGLE ? 'Google' : 'GitHub'
    await this.service.sendAccountSecurityNotice(
      user.id,
      `A ${provider} account can now sign in to your account`,
      `A ${provider} account was linked to your account, and can sign in to it from now on. If you did not do this, unlink it in your security settings and change your password.`,
    )
    return true
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  async unlinkOAuthAccount(
    @CtxUser() user: User,
    @Args('input') input: UnlinkOAuthInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<boolean> {
    await this.oauthService.unlinkOAuthAccount(user.id, input.provider)
    return true
  }

  @Query(() => [UserSessionOutput])
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async getUserSessions(
    @Context() context: NestContextType,
    @CtxUser() user: User,
  ): Promise<UserSessionOutput[]> {
    // Get current session ID from JWT
    const token = this.sessionCookieToken(context)
    const currentSessionId = this.getSessionIdFromToken(token)

    return this.service.getUserSessions(user.id, currentSessionId)
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async invalidateSession(
    @CtxUser() user: User,
    @Args('sessionId') sessionId: string,
  ): Promise<boolean> {
    return this.service.invalidateSession(user.id, sessionId)
  }

  @Mutation(() => Number)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async invalidateAllSessions(
    @Context() context: NestContextType,
    @CtxUser() user: User,
  ): Promise<number> {
    // Get current session ID from JWT to exclude it
    const token = this.sessionCookieToken(context)
    const currentSessionId = this.getSessionIdFromToken(token)

    return this.service.invalidateAllSessions(user.id, currentSessionId)
  }

  // Resolved as part of the login response, which is itself public. Reaching this field at all
  // requires already holding the UserToken that a successful login just issued.
  @ResolveField('user')
  @Public()
  user(@Parent() auth: UserToken) {
    // No session, no user: 2FA still pending, the email not yet verified (register answers
    // VERIFICATION_REQUIRED with no token), or a register the form traps refused (SIGNED_IN with no
    // token, which must look like a signup, not an error). Any other token-less answer is a bug.
    const noSessionYet =
      auth?.requires2FA ||
      auth?.status === AuthStatus.VERIFICATION_REQUIRED ||
      isTrappedSignupAnswer(auth)
    if (noSessionYet && !auth?.token) {
      return null
    }
    if (!auth?.token) {
      throw new Error('No AuthToken for resolved user')
    }
    return this.service.getUserFromToken(auth.token)
  }

  @Query(() => ExportUserDataOutput)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async exportUserData(@CtxUser() user: User): Promise<ExportUserDataOutput> {
    return this.service.exportUserData(user.id)
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  async deleteUserAccount(
    @CtxUser() user: User,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<boolean> {
    return this.service.deleteUserAccount(user.id)
  }

  @Mutation(() => Boolean)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  async transferOrganizationOwnership(
    @CtxUser() user: User,
    @Args('input') input: TransferOwnershipInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<boolean> {
    return this.service.transferOrganizationOwnership(
      user.id,
      input.organizationId,
      input.newOwnerUserId,
    )
  }

  /** The current session's id, from a token whose signature verifies. */
  /**
   * The admin's own cookie session that setting a new cookie is about to replace, if this request
   * authenticated with it. A request that authenticated with a bearer header keeps its token, so
   * nothing is replaced.
   */
  private getReplacedCookieSessionId(
    context: NestContextType,
    adminId: string,
  ): string | undefined {
    if (context.req.headers?.authorization?.startsWith('Bearer ')) {
      return undefined
    }
    const token = this.sessionCookieToken(context)
    const claims = token ? this.service.verifyToken<SessionTokenPayload>(token) : null
    if (!claims?.sessionId || claims.isEmulating || claims.userId !== adminId) {
      return undefined
    }
    return claims.sessionId
  }

  /**
   * The session cookie this request carries. With several same-name session cookies (host-only and
   * parent-domain, say) the newest one whose signature verifies is used, the same choice JwtStrategy
   * made when it authenticated the request; cookie-parser's `req.cookies` keeps only the first.
   */
  private sessionCookieToken(
    context: NestContextType,
    options: { ignoreExpiration?: boolean } = {},
  ): string | undefined {
    const values = requestCookieValues(context.req, this.service.getCookieName())
    return selectSessionToken(values, token => {
      const claims = this.service.verifyToken<AuthTokenClaims>(token, options)
      // Only a session can be the session cookie (see isSessionCredential).
      return claims && isSessionCredential(claims) ? claims : null
    })
  }

  private getSessionIdFromToken(token?: string): string | undefined {
    if (!token) {
      return undefined
    }
    return this.service.verifyToken<SessionTokenPayload>(token)?.sessionId ?? undefined
  }

  /**
   * The session a logout may end. Logout is public, so the token's signature must verify before its
   * claims are believed; a forged token naming someone else's session would otherwise end it. An
   * expired but genuine token still ends its own session. An emulation token's session belongs to
   * the emulating admin, so that is whose session it ends.
   */
  private getSessionFromToken(token?: string): { sessionId: string; userId: string } | undefined {
    if (!token) {
      return undefined
    }

    const verified = this.service.verifyToken<SessionTokenPayload>(token, {
      ignoreExpiration: true,
    })
    const ownerId = verified?.isEmulating ? verified.originalAdminId : verified?.userId
    if (!verified?.sessionId || !ownerId) {
      return undefined
    }
    return { sessionId: verified.sessionId, userId: ownerId }
  }
}
