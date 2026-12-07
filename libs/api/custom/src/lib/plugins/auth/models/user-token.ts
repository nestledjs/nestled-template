import { Field, ObjectType } from '@nestjs/graphql'
import { User } from '@nestled-template/api/core/models'
import { AuthStatus } from '../dto/auth-status.enum'

@ObjectType()
export class UserToken {
  @Field({ description: 'JWT Bearer token', nullable: true })
  token?: string | null

  @Field(() => User, { nullable: true })
  user?: User | null

  @Field({ description: 'Indicates if 2FA verification is required', nullable: true })
  requires2FA?: boolean

  @Field({ description: 'Temporary token for 2FA verification', nullable: true })
  tempToken?: string

  @Field(() => AuthStatus, {
    nullable: true,
    description:
      'What the mutation did. VERIFICATION_REQUIRED: no session until the email is verified.',
  })
  status?: AuthStatus

  @Field(() => String, {
    nullable: true,
    description:
      'The address a verification link was sent to, when status is VERIFICATION_REQUIRED',
  })
  email?: string | null
}
