import { ForbiddenException } from '@nestjs/common'
import type { NestContextType } from '@nestled-template/api/utils'

export type SignedInRequest = NestContextType['req'] & { apiTokenId?: string }

/**
 * For operations that run only from a signed-in session: never with an API token (a token must not
 * mint a stronger one, nor confirm a change as the account's owner) and never while emulating
 * another user (staff looking at an account are not its owner). Returns the request for the
 * caller's use.
 */
export function requireSignedInSession(
  user: { isEmulating?: boolean },
  context: Pick<NestContextType, 'req'>,
  action: string,
): SignedInRequest {
  const req = context.req as SignedInRequest
  if (req.apiTokenId) {
    throw new ForbiddenException(`${action} needs a signed-in session, not an API token`)
  }
  if (user.isEmulating) {
    throw new ForbiddenException(`${action} is not allowed while emulating a user`)
  }
  return req
}
