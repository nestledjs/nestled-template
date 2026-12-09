import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { GqlExecutionContext } from '@nestjs/graphql'
import type { NestContextType } from '@nestled-template/api/utils'
import { AuthService } from './auth.service'
import { requireSignedInSession } from './signed-in-session'

/** The GraphQL argument a mutation under AccountConfirmationGuard declares. */
export const ACCOUNT_CONFIRMATION_ARG = 'confirmation'

const MAX_CODE_LENGTH = 16

/** Guards run before the validation pipe, so the argument is read as untrusted input. */
function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length <= maxLength ? value : undefined
}

/**
 * No length limit on the password: sign-in sets none, and password change and reset can store one
 * longer than registration allows, so a limit here would lock those accounts out of confirming.
 */
function passwordString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Confirms that the request's signed-in user is the account's owner, with what the request gave
 * as its `confirmation` argument. What AccountConfirmationGuard runs; also called directly by a
 * mutation that needs the confirmation only for some inputs (granting an organization's Owner
 * role), after it has checked that this is such a request.
 */
export async function confirmAccountOwner(
  moduleRef: ModuleRef,
  req: NestContextType['req'] | undefined,
  given: unknown,
): Promise<void> {
  const user = req?.user as { id?: string; isEmulating?: boolean } | undefined
  const userId = user?.id
  if (!req || !user || !userId) {
    throw new UnauthorizedException()
  }
  // Refused before an attempt is counted or a code looked at: an API token or staff emulating
  // the account can never confirm as its owner, whatever they send.
  requireSignedInSession(user, { req }, 'Confirming this change')
  const fields = given && typeof given === 'object' ? (given as Record<string, unknown>) : {}
  await moduleRef.get(AuthService, { strict: false }).confirmAccountAction(userId, {
    currentPassword: passwordString(fields['currentPassword']),
    emailCode: boundedString(fields['emailCode'], MAX_CODE_LENGTH),
  })
}

/**
 * Makes a mutation ask "is this really the account's owner?" before it runs: the current password,
 * or for an account with no password the code mailed to its current address (see
 * AuthService.confirmAccountAction). For the mutations that would let a borrowed or stolen session
 * keep the account or hand it on: adding or removing a way to sign in, issuing an API token,
 * deleting the account, transferring an organization.
 *
 * Put it AFTER the guard that authenticates the request, and declare the argument:
 *
 *   @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
 *   ...(@Args('confirmation', { nullable: true }) _confirmation?: AccountConfirmationInput)
 *
 * Only a signed-in session can confirm: an API-token request and an emulated session are refused
 * outright (requireSignedInSession).
 *
 * AuthService is looked up at request time, so a module can use the guard without importing
 * AuthModule (which itself imports some of them).
 */
@Injectable()
export class AccountConfirmationGuard implements CanActivate {
  constructor(private readonly moduleRef: ModuleRef) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const gql = GqlExecutionContext.create(context)
    await confirmAccountOwner(
      this.moduleRef,
      gql.getContext<{ req?: NestContextType['req'] }>().req,
      gql.getArgs<Record<string, unknown>>()[ACCOUNT_CONFIRMATION_ARG],
    )
    return true
  }
}
