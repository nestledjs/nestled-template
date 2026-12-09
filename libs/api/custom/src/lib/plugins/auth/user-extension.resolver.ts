import { Context, Parent, ResolveField, Resolver } from '@nestjs/graphql'
import { User } from '@nestled-template/api/core/models'
import {
  Authenticated,
  GqlAuthGuard,
  InheritedParentAuthorization,
  Public,
} from '@nestled-template/api/utils'
import type { NestContextType } from '@nestled-template/api/utils'
import { UseGuards } from '@nestjs/common'
import { AuthService } from './auth.service'

/**
 * Extends the User GraphQL type with additional runtime fields
 * These fields are not stored in the database but are added dynamically
 */
@Resolver(() => User)
export class UserExtensionResolver {
  constructor(private readonly auth: AuthService) {}

  /**
   * Whether this account must verify its email before it can use the app
   * (REQUIRE_EMAIL_VERIFICATION and no verified email yet). The web shows the "verify your email"
   * screen instead of the app when it is true. A projection of the parent row and one setting, so
   * it adds nothing to what the parent operation authorized.
   *
   * Null when the parent did not load `accountVerifiedAt` (a colleague in a member list, whose
   * verification state is not shown): unknown is not the same as "not pending".
   */
  @ResolveField(() => Boolean, { nullable: true })
  @Public()
  @InheritedParentAuthorization()
  emailVerificationPending(@Parent() user: User & { isEmulating?: boolean }): boolean | null {
    if (user.accountVerifiedAt === undefined && !user.isEmulating) return null
    return this.auth.emailVerificationRefusal(user) !== null
  }

  /**
   * Whether the signed-in account has a password, so its settings pages know how a sensitive
   * change is confirmed: with the password, or (an account that signs in through a provider only)
   * with a code mailed to its address. Answered for the caller's own account only, and only from a
   * row that carries the credential column; null for anyone else's and in the sign-in response.
   * Never the hash.
   */
  @ResolveField(() => Boolean, { nullable: true })
  @Public()
  @InheritedParentAuthorization()
  hasPassword(
    @Parent() user: User & { password?: string | null },
    @Context() context: NestContextType,
  ): boolean | null {
    const callerId = context?.req?.user?.id
    if (!callerId || callerId !== user.id || !('password' in user)) return null
    return typeof user.password === 'string' && user.password.length > 0
  }

  /**
   * Indicates if the current session is an admin emulating this user
   */
  @ResolveField(() => Boolean, { nullable: true })
  @Authenticated()
  @UseGuards(GqlAuthGuard)
  @InheritedParentAuthorization()
  isEmulating(@Parent() user: User & { isEmulating?: boolean }): boolean | null {
    return user.isEmulating ?? null
  }

  /**
   * The admin user ID who is emulating this user (if in emulation mode)
   */
  @ResolveField(() => String, { nullable: true })
  @Authenticated()
  @UseGuards(GqlAuthGuard)
  @InheritedParentAuthorization()
  originalAdminId(@Parent() user: User & { originalAdminId?: string }): string | null {
    return user.originalAdminId ?? null
  }
}
