import { Parent, ResolveField, Resolver } from '@nestjs/graphql'
import { User } from '@nestled-template/api/core/models'
import {
  Authenticated,
  GqlAuthGuard,
  InheritedParentAuthorization,
  Public,
} from '@nestled-template/api/utils'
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
   */
  @ResolveField(() => Boolean)
  @Public()
  @InheritedParentAuthorization()
  emailVerificationPending(@Parent() user: User): boolean {
    return this.auth.emailVerificationRefusal(user) !== null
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
