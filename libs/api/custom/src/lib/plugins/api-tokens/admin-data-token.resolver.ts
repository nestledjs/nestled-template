import { ForbiddenException, UseGuards } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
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
import { ApiTokensService } from './api-tokens.service'
import { GenerateApiTokenOutput, MintAdminDataTokenInput, ApiToken } from './dto'

type RequestUser = User & { authGeneration?: number; isEmulating?: boolean }

type TokenRequest = NestContextType['req'] & { apiTokenId?: string }

/**
 * Superadmin token operations run only from a signed-in session: never with an API token (a token
 * must not mint a stronger one, list or revoke others) and never while emulating another user.
 * Returns the request for the caller's use.
 */
export function requireSignedInSession(
  user: RequestUser,
  context: NestContextType,
  action: string,
): TokenRequest {
  const req = context.req as TokenRequest
  if (req.apiTokenId) {
    throw new ForbiddenException(`${action} needs a signed-in session, not an API token`)
  }
  if (user.isEmulating) {
    throw new ForbiddenException(`${action} is not allowed while emulating a user`)
  }
  return req
}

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

  @Mutation(() => GenerateApiTokenOutput)
  @RequirePlatformPermissionUnderClassGuard('platform.data-browser.manage')
  @RequireVerifiedEmail()
  async mintAdminDataToken(
    @CtxUser() user: RequestUser,
    @Context() context: NestContextType,
    @Args('input') input: MintAdminDataTokenInput,
  ): Promise<GenerateApiTokenOutput> {
    const req = requireSignedInSession(user, context, 'Minting an admin data token')
    // The MCP endpoint on the API's public origin, the same one ApiTokenAuthMiddleware checks
    // bound tokens against: the token is accepted at /api/mcp and refused everywhere else.
    const resource = requestMcpResource(req, r => this.publicUrl.origin(r))
    return this.service.mintAdminDataToken(
      user.id,
      { name: input.name, write: input.write ?? false, expiresInDays: input.expiresInDays },
      user.authGeneration,
      resource,
    )
  }
}
