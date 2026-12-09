import { UseGuards } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ModuleRef } from '@nestjs/core'
import { Args, Context, Mutation, Query, Resolver } from '@nestjs/graphql'
import { requestMcpResource } from '@nestledjs/mcp'
import { PublicUrlService } from '@nestled-template/api/config'
import { User } from '@nestled-template/api/core/models'
import {
  AdminOnly,
  CtxUser,
  GqlAuthAdminGuard,
  type NestContextType,
  RequirePlatformPermissionUnderClassGuard,
  RequireVerifiedEmail,
} from '@nestled-template/api/utils'
import {
  ACCOUNT_CONFIRMATION_ARG,
  AccountConfirmationGuard,
} from '../auth/account-confirmation.guard'
import { AuthService } from '../auth/auth.service'
import { AccountConfirmationInput } from '../auth/dto/account-confirmation.input'
import { requireSignedInSession } from '../auth/signed-in-session'
import { ApiTokensService } from './api-tokens.service'
import { GenerateApiTokenOutput, MintAdminDataTokenInput, ApiToken } from './dto'

type RequestUser = User & { authGeneration?: number; isEmulating?: boolean }

// Kept importable from here: the superadmin token operations were its first callers.
export { requireSignedInSession }

/**
 * Superadmin API-token operations: minting tokens for the MCP superadmin data tools, and listing
 * and revoking any user's tokens (ApiToken has no generated CRUD). Every operation is guarded like
 * generated CRUD (a platform superadmin, `platform.data-browser.manage`) and runs only from a
 * signed-in session (requireSignedInSession).
 */
@Resolver(() => ApiToken)
@UseGuards(GqlAuthAdminGuard)
@AdminOnly()
export class AdminDataTokenResolver {
  private readonly publicUrl: PublicUrlService

  constructor(
    private readonly service: ApiTokensService,
    config: ConfigService,
    private readonly moduleRef: ModuleRef,
  ) {
    // Built like McpModule builds it (mcp.module.ts), so the token is bound to the same origin.
    this.publicUrl = new PublicUrlService(config)
  }

  /** Any user's API tokens, newest first (generated CRUD has no ApiToken listing). */
  @Query(() => [ApiToken])
  @RequirePlatformPermissionUnderClassGuard('platform.data-browser.manage')
  async adminApiTokens(
    @CtxUser() user: RequestUser,
    @Context() context: NestContextType,
    @Args('userId') userId: string,
  ): Promise<ApiToken[]> {
    requireSignedInSession(user, context, "Listing another user's API tokens")
    return this.service.listApiTokens(userId)
  }

  /** Revoke any user's API token. One way: a revoked token is never restored. */
  @Mutation(() => ApiToken)
  @RequirePlatformPermissionUnderClassGuard('platform.data-browser.manage')
  async adminRevokeApiToken(
    @CtxUser() user: RequestUser,
    @Context() context: NestContextType,
    @Args('tokenId') tokenId: string,
  ): Promise<ApiToken> {
    requireSignedInSession(user, context, "Revoking another user's API token")
    return this.service.adminRevokeApiToken(user.id, tokenId)
  }

  // The strongest token there is, and it outlives the session that made it: the superadmin
  // confirms with their password (or the mailed code) first, and their address is told.
  @Mutation(() => GenerateApiTokenOutput)
  @UseGuards(AccountConfirmationGuard)
  @RequirePlatformPermissionUnderClassGuard('platform.data-browser.manage')
  @RequireVerifiedEmail()
  async mintAdminDataToken(
    @CtxUser() user: RequestUser,
    @Context() context: NestContextType,
    @Args('input') input: MintAdminDataTokenInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<GenerateApiTokenOutput> {
    const req = requireSignedInSession(user, context, 'Minting an admin data token')
    // The MCP endpoint on the API's public origin, the same one ApiTokenAuthMiddleware checks
    // bound tokens against: the token is accepted at /api/mcp and refused everywhere else.
    const resource = requestMcpResource(req, r => this.publicUrl.origin(r))
    const token = await this.service.mintAdminDataToken(
      user.id,
      { name: input.name, write: input.write ?? false, expiresInDays: input.expiresInDays },
      user.authGeneration,
      resource,
    )
    // AuthService is looked up at call time: AuthModule imports this module.
    await this.moduleRef
      .get(AuthService, { strict: false })
      .sendAccountSecurityNotice(
        user.id,
        'An admin data token was created with your account',
        'An admin data token reads data across the platform without signing in. If you did not do this, revoke the token and change your password.',
      )
    return token
  }
}
