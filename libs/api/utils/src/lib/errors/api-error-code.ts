import { ForbiddenException } from '@nestjs/common'
import type { GraphQLFormattedError } from 'graphql'

/**
 * GraphQL error codes the API sets on its own, beyond the ones `@nestjs/apollo` derives from an
 * HTTP status (`UNAUTHENTICATED` for 401, `FORBIDDEN` for 403, `BAD_REQUEST` for 400, ...).
 *
 * Clients log a user out only on a 401 or `UNAUTHENTICATED`, so anything that is not "this session
 * is missing, invalid or expired" must never be an `UnauthorizedException`. A refusal that a client
 * should handle on its own terms (pick an organization, retry the provider sign-in) is a 403 with
 * one of these codes instead. The web keeps the session for every one of them.
 */
export const API_ERROR_CODES = {
  /** Signed in, but the request has no active organization, or one the user no longer belongs to. */
  ORGANIZATION_CONTEXT_REQUIRED: 'ORGANIZATION_CONTEXT_REQUIRED',
  /** The OAuth provider rejected the token or code it was given. Says nothing about the session. */
  OAUTH_PROVIDER_REJECTED: 'OAUTH_PROVIDER_REJECTED',
  /**
   * A valid organization-scoped API token, sent with an `x-organization-id` for another
   * organization. The token still works for its own organization; the client must keep it.
   */
  API_TOKEN_ORGANIZATION_MISMATCH: 'API_TOKEN_ORGANIZATION_MISMATCH',
  /**
   * A valid API token bound to one resource (RFC 8707: the MCP endpoint), presented anywhere else.
   * The token still works where it is bound; the client must keep it.
   */
  API_TOKEN_RESOURCE_MISMATCH: 'API_TOKEN_RESOURCE_MISMATCH',
  /**
   * The account has not verified its email address yet (REQUIRE_EMAIL_VERIFICATION). Login answers
   * it after a correct password, and every authenticated operation but the verification ones answers
   * it for an existing session or API token. The client shows "verify your email" and keeps the
   * session, so the user can resend the link or sign out.
   */
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  /**
   * The unused-account sweep deactivated this account (it was never verified or used). Login
   * answers it only after a correct password, and emails a fresh "keep my account" link and code;
   * the client asks for that code (or the link), which verifies, reactivates and signs in.
   */
  ACCOUNT_PAUSED_UNUSED: 'ACCOUNT_PAUSED_UNUSED',
  /**
   * The account may use the app but has not verified its email, and this operation needs a
   * verified one (VERIFY_BEFORE_SENSITIVE_ACTIONS, `@RequireVerifiedEmail()`): inviting teammates,
   * creating API or MCP tokens, or an app's own operation. The client offers to resend the link or
   * take the code, and keeps the session.
   */
  EMAIL_VERIFICATION_REQUIRED_FOR_ACTION: 'EMAIL_VERIFICATION_REQUIRED_FOR_ACTION',
  /** Public signup is turned off (PUBLIC_SIGNUP_ENABLED=false). Invitations still work. */
  SIGNUP_DISABLED: 'SIGNUP_DISABLED',
  /**
   * A pending two-factor sign-in used up its code attempts and is void. The client goes back to
   * the first step (password or provider); a new sign-in gets a new, separately limited, attempt.
   */
  TWO_FACTOR_ATTEMPTS_EXCEEDED: 'TWO_FACTOR_ATTEMPTS_EXCEEDED',
  /**
   * A sensitive account change (email, two-factor) needs the account confirmed first: the current
   * password, or for an account with no password a code mailed to its current address.
   */
  REAUTHENTICATION_REQUIRED: 'REAUTHENTICATION_REQUIRED',
} as const

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES]

const ORGANIZATION_CONTEXT_REQUIRED_MESSAGE =
  'Organization context required. Please set X-Organization-ID header or ensure user has an active organization.'

// Upper snake case, like the codes Apollo and Nest use.
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/

/**
 * A 403 whose GraphQL error carries `extensions.code: code` (see `formatApiError`). Over REST it is
 * an ordinary 403 whose JSON body also has `code`. `code` need not be one of `API_ERROR_CODES`:
 * apps throw their own (a workflow state, a plan limit, ...) and `formatApiError` keeps any of
 * them, as long as it is upper snake case and not `UNAUTHENTICATED`.
 */
export function forbiddenWithCode(code: string, message: string): ForbiddenException {
  return new ForbiddenException({ statusCode: 403, error: 'Forbidden', message, code })
}

/** The request has no organization context: a 403 `ORGANIZATION_CONTEXT_REQUIRED`, never a 401. */
export function organizationContextRequired(
  message: string = ORGANIZATION_CONTEXT_REQUIRED_MESSAGE,
): ForbiddenException {
  return forbiddenWithCode(API_ERROR_CODES.ORGANIZATION_CONTEXT_REQUIRED, message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * The GraphQL `formatError`. `@nestjs/apollo` runs first and replaces the code of every HTTP
 * exception with the one for its status, keeping the exception's body as
 * `extensions.originalError`. This puts back the code `forbiddenWithCode` gave the body: any
 * upper-snake-case code, the app's own as well as `API_ERROR_CODES`, so an app's clients see the
 * codes it throws. It never sets a code on a 401, and never sets `UNAUTHENTICATED`: only a real
 * 401 may tell a client the session is dead. An internal failure (a 500 or 503) keeps Nest's
 * `INTERNAL_SERVER_ERROR` and `extensions.status`.
 */
export function formatApiError(formattedError: GraphQLFormattedError): GraphQLFormattedError {
  const originalError = formattedError.extensions?.['originalError']
  if (!isRecord(originalError)) return formattedError

  const { code, statusCode } = originalError
  if (typeof code !== 'string' || !ERROR_CODE_PATTERN.test(code)) return formattedError
  if (statusCode === 401 || code === 'UNAUTHENTICATED') return formattedError

  return { ...formattedError, extensions: { ...formattedError.extensions, code } }
}
