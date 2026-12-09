import { Resolver, Query, Mutation, Args } from '@nestjs/graphql'
import { UseGuards } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import {
  Authenticated,
  CtxUser,
  GqlAuthGuard,
  RequireVerifiedEmail,
} from '@nestled-template/api/utils'
import { User } from '@nestled-template/api/core/models'
import { ApiTokensService } from './api-tokens.service'
import { GenerateApiTokenInput, RotateApiTokenInput, GenerateApiTokenOutput, ApiToken } from './dto'
import {
  ACCOUNT_CONFIRMATION_ARG,
  AccountConfirmationGuard,
} from '../auth/account-confirmation.guard'
import { AccountConfirmationInput } from '../auth/dto/account-confirmation.input'
import { AuthService } from '../auth/auth.service'

/** The generation JwtStrategy's row carried for the authenticated user (not a GraphQL field). */
function authGenerationOf(user: User): number | undefined {
  return (user as User & { authGeneration?: number }).authGeneration
}

@Resolver(() => ApiToken)
export class ApiTokensResolver {
  constructor(
    private readonly service: ApiTokensService,
    private readonly moduleRef: ModuleRef,
  ) {}

  // An API token outlives the session that made it, so making one (or swapping one for a fresh
  // secret) asks for the password or the mailed code first, and the account's address is told.
  @Mutation(() => GenerateApiTokenOutput)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  @RequireVerifiedEmail()
  async generateApiToken(
    @CtxUser() user: User,
    @Args('input') input: GenerateApiTokenInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<GenerateApiTokenOutput> {
    const token = await this.service.generateApiToken(user.id, input, authGenerationOf(user))
    await this.notifyOwner(user.id, 'An API token was created for your account')
    return token
  }

  /**
   * Mails the account's address about a new token secret. AuthService is looked up at call time:
   * AuthModule imports this module, so it cannot be injected here.
   */
  private async notifyOwner(userId: string, title: string): Promise<void> {
    await this.moduleRef
      .get(AuthService, { strict: false })
      .sendAccountSecurityNotice(
        userId,
        title,
        'An API token gives access to your account without signing in. If you did not do this, revoke the token in your settings and change your password.',
      )
  }

  @Query(() => [ApiToken])
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async listApiTokens(@CtxUser() user: User): Promise<ApiToken[]> {
    return this.service.listApiTokens(user.id)
  }

  @Mutation(() => ApiToken)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  async revokeApiToken(@CtxUser() user: User, @Args('tokenId') tokenId: string): Promise<ApiToken> {
    return this.service.revokeApiToken(user.id, tokenId)
  }

  @Mutation(() => GenerateApiTokenOutput)
  @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
  @Authenticated()
  @RequireVerifiedEmail()
  async rotateApiToken(
    @CtxUser() user: User,
    @Args('input') input: RotateApiTokenInput,
    @Args(ACCOUNT_CONFIRMATION_ARG, { nullable: true }) _confirmation?: AccountConfirmationInput,
  ): Promise<GenerateApiTokenOutput> {
    const token = await this.service.rotateApiToken(user.id, input, authGenerationOf(user))
    await this.notifyOwner(user.id, 'An API token of your account was replaced with a new one')
    return token
  }
}
