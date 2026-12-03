import { Field, ObjectType } from '@nestjs/graphql'
import { ApiToken } from './api-token.output'

@ObjectType()
export class GenerateApiTokenOutput {
  @Field()
  token!: string

  @Field(() => ApiToken)
  apiToken!: ApiToken
}
