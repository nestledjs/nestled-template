import { ExecutionContext, SetMetadata } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { GqlExecutionContext } from '@nestjs/graphql'
import type { GraphQLResolveInfo } from 'graphql'

export const ALLOW_UNVERIFIED_EMAIL_KEY = 'nestled:allowUnverifiedEmail'

/**
 * The authenticate option a guard passes to the `jwt` strategy when the operation is open to an
 * account that has not verified its email yet. The strategy refuses such an account everywhere
 * else, so a guard that does not know about this option fails closed.
 */
export const ALLOW_UNVERIFIED_EMAIL_OPTION = 'allowUnverifiedEmail'

/**
 * Opens an authenticated operation to an account that has not verified its email yet
 * (REQUIRE_EMAIL_VERIFICATION). Only the operations that account needs to finish verifying belong
 * here: `me` (the app shell shows the "verify your email" screen from it) and the signed-in resend.
 * Public operations (verifyEmail, resendVerificationEmail, logout) need nothing: they do not
 * authenticate.
 *
 * On a GraphQL root field it also opens the fields nested under it, such as `me { isEmulating }`,
 * which run their own auth guard.
 */
export const AllowUnverifiedEmail = () => SetMetadata(ALLOW_UNVERIFIED_EMAIL_KEY, true)

const reflector = new Reflector()

// Root-field response keys (aliases) whose operation allowed an unverified account, per request.
// A WeakMap, so nothing is written onto the request object and nothing outlives it.
const allowedRootKeys = new WeakMap<object, Set<string>>()

function rootResponseKey(info: GraphQLResolveInfo): string | undefined {
  let path: GraphQLResolveInfo['path'] | undefined = info.path
  while (path?.prev) path = path.prev
  return path ? String(path.key) : undefined
}

/**
 * Whether the operation `context` is running is open to an account with an unverified email: the
 * handler (or its class) carries `@AllowUnverifiedEmail()`, or it is a GraphQL field nested under a
 * root field that does. Root fields resolve before their children, so the root marks its response
 * key on the request and the children find it there. Response keys are unique per selection set,
 * so another root field cannot borrow the mark by alias.
 */
export function allowsUnverifiedEmail(context: ExecutionContext): boolean {
  // Not an execution context Nest built (a hand-made one): nothing declares anything.
  if (typeof context?.getHandler !== 'function') return false
  const declared =
    reflector.getAllAndOverride<boolean | undefined>(ALLOW_UNVERIFIED_EMAIL_KEY, [
      context.getHandler(),
      context.getClass(),
    ]) === true

  if (context.getType<string>() !== 'graphql') return declared

  const gqlContext = GqlExecutionContext.create(context)
  const info = gqlContext.getInfo<GraphQLResolveInfo | undefined>()
  const req = gqlContext.getContext<{ req?: object }>()?.req
  if (!info || !req) return declared

  const isRootField = !info.path?.prev
  const key = rootResponseKey(info)
  if (key === undefined) return declared

  if (declared && isRootField) {
    const keys = allowedRootKeys.get(req) ?? new Set<string>()
    keys.add(key)
    allowedRootKeys.set(req, keys)
    return true
  }
  if (declared) return true
  return !isRootField && (allowedRootKeys.get(req)?.has(key) ?? false)
}
