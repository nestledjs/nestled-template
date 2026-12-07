import {
  applyDecorators,
  type CallHandler,
  type ExecutionContext,
  type ForbiddenException,
  Injectable,
  type NestInterceptor,
  Optional,
  SetMetadata,
  UseInterceptors,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { GqlExecutionContext } from '@nestjs/graphql'
import type { Observable } from 'rxjs'
import { API_ERROR_CODES, forbiddenWithCode } from '../errors/api-error-code'

export const REQUIRE_VERIFIED_EMAIL_KEY = 'nestled:requireVerifiedEmail'

/** The setting that turns `@RequireVerifiedEmail()` on (VERIFY_BEFORE_SENSITIVE_ACTIONS). */
export const VERIFY_BEFORE_SENSITIVE_ACTIONS_SETTING =
  'signupProtection.verifyBeforeSensitiveActions'

type VerifiableUser = {
  accountVerifiedAt?: Date | string | null
  isEmulating?: boolean | null
}

/**
 * Whether this account has never verified an email. Only an explicit null counts: a row read
 * before the column existed (a cached user, a mock) carries no field at all and is not treated as
 * unverified. An admin emulating the account is acting as themselves, so emulation passes.
 */
export function isAwaitingEmailVerification(user: object | null | undefined): boolean {
  if (!user) return false
  const { accountVerifiedAt, isEmulating } = user as VerifiableUser
  if (isEmulating) return false
  return accountVerifiedAt === null
}

/**
 * The refusal for `user` on an operation that needs a verified email, or null when it may go on:
 * VERIFY_BEFORE_SENSITIVE_ACTIONS is off, the account is verified, or there is no user (the
 * operation's auth guard decides about that). A 403 with `EMAIL_VERIFICATION_REQUIRED_FOR_ACTION`,
 * never a 401, so the client keeps the session and offers verification instead.
 *
 * For code that is not a resolver or controller method (a service another path calls, an OAuth
 * host): call it with the setting read from ConfigService and throw what it returns.
 */
export function verifiedEmailRefusal(
  enabled: boolean,
  user: object | null | undefined,
): ForbiddenException | null {
  if (!enabled || !isAwaitingEmailVerification(user)) return null
  return forbiddenWithCode(
    API_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED_FOR_ACTION,
    'Please verify your email address to do this.',
  )
}

function requestUser(context: ExecutionContext): object | undefined {
  if (context.getType<string>() === 'graphql') {
    const req = GqlExecutionContext.create(context).getContext<{ req?: { user?: object } }>()?.req
    return req?.user
  }
  return context.switchToHttp().getRequest<{ user?: object }>()?.user
}

/**
 * Applies `@RequireVerifiedEmail()`. An interceptor, not a guard, so it always runs after every
 * guard (the auth guard has set `req.user` by then) whatever order the decorators are listed in.
 */
@Injectable()
export class RequireVerifiedEmailInterceptor implements NestInterceptor {
  constructor(@Optional() private readonly config?: ConfigService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const enabled = this.config?.get<boolean>(VERIFY_BEFORE_SENSITIVE_ACTIONS_SETTING) === true
    const refusal = verifiedEmailRefusal(enabled, requestUser(context))
    if (refusal) throw refusal
    return next.handle()
  }
}

/**
 * Marks an authenticated operation that an account must have verified its email for, when
 * VERIFY_BEFORE_SENSITIVE_ACTIONS is on: an unverified account (one REQUIRE_EMAIL_VERIFICATION
 * lets use the app, because it is off) is refused with `EMAIL_VERIFICATION_REQUIRED_FOR_ACTION`.
 * With the setting off it changes nothing.
 *
 * The template puts it on inviting teammates and on creating API, MCP and admin data tokens. Put it
 * on the app's own operations that cost money or reach other people: checkout, sending email,
 * exports. It needs an authenticated operation (any guard that sets `req.user`); it does not
 * authenticate by itself.
 */
export const RequireVerifiedEmail = () =>
  applyDecorators(
    SetMetadata(REQUIRE_VERIFIED_EMAIL_KEY, true),
    UseInterceptors(RequireVerifiedEmailInterceptor),
  )
