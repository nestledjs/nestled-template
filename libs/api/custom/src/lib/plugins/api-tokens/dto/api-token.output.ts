import { Field, GraphQLISODateTime, ObjectType } from '@nestjs/graphql'
import { ApiTokenStatus } from './api-token-status'

/**
 * An API token as the API returns it. Hand-written because ApiToken is `@skipCrud` (generated CRUD
 * must not change a token's owner, lifetime, revocation or scope); keeps the GraphQL name
 * `ApiToken` and the fields the generated type had. Never the hash, auth generation or resource.
 */
@ObjectType('ApiToken')
export class ApiToken {
  @Field()
  id!: string

  @Field(() => GraphQLISODateTime)
  createdAt!: Date

  @Field(() => GraphQLISODateTime)
  updatedAt!: Date

  @Field()
  userId!: string

  @Field()
  name!: string

  @Field(() => GraphQLISODateTime, { nullable: true })
  expiresAt?: Date | null

  @Field(() => GraphQLISODateTime, { nullable: true })
  lastUsedAt?: Date | null

  @Field()
  revoked!: boolean

  /** Whether the token is accepted right now; read this, not `revoked`, to call a token active. */
  @Field(() => ApiTokenStatus)
  status!: ApiTokenStatus

  @Field(() => String, { nullable: true })
  organizationId?: string | null

  @Field(() => [String])
  scopes!: string[]
}
