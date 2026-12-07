import { Resolver, Query, Mutation, Args } from '@nestjs/graphql'
import { UseGuards } from '@nestjs/common'
import {
  Authenticated,
  CtxUser,
  GqlAuthGuard,
  RequireVerifiedEmail,
} from '@nestled-template/api/utils'
import { User } from '@nestled-template/api/core/models'
import { ApiTokensService } from './api-tokens.service'
import { GenerateApiTokenInput, RotateApiTokenInput, GenerateApiTokenOutput, ApiToken } from './dto'

/** The generation JwtStrategy's row carried for the authenticated user (not a GraphQL field). */
function authGenerationOf(user: User): number | undefined {
  return (user as User & { authGeneration?: number }).authGeneration
}

@Resolver(() => ApiToken)
export class ApiTokensResolver {
  constructor(private readonly service: ApiTokensService) {}

  @Mutation(() => GenerateApiTokenOutput)
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  @RequireVerifiedEmail()
  async generateApiToken(
    @CtxUser() user: User,
    @Args('input') input: GenerateApiTokenInput,
  ): Promise<GenerateApiTokenOutput> {
    return this.service.generateApiToken(user.id, input, authGenerationOf(user))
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
  @UseGuards(GqlAuthGuard)
  @Authenticated()
  @RequireVerifiedEmail()
  async rotateApiToken(
    @CtxUser() user: User,
    @Args('input') input: RotateApiTokenInput,
  ): Promise<GenerateApiTokenOutput> {
    return this.service.rotateApiToken(user.id, input, authGenerationOf(user))
  }
}
