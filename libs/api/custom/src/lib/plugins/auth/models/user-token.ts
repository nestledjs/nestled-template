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

// The answers register gave to submissions its form traps refused. Kept here rather than on the
// object, so nothing about it reaches the GraphQL response: the `user` field resolver alone reads
// it, and answers null for these exactly as it does for a real VERIFICATION_REQUIRED.
const trappedSignupAnswers = new WeakSet<UserToken>()

/**
 * The answer to a register submission the form traps refused with REQUIRE_EMAIL_VERIFICATION off:
 * a real signup's status (SIGNED_IN) and address, with no session and no user, since no account
 * was created. Its `user` field resolves to null rather than an error.
 */
export function trappedSignupAnswer(email: string): UserToken {
  const answer: UserToken = { status: AuthStatus.SIGNED_IN, email, token: null, user: null }
  trappedSignupAnswers.add(answer)
  return answer
}

/** Whether this is an answer `trappedSignupAnswer` built. */
export function isTrappedSignupAnswer(answer: UserToken | null | undefined): boolean {
  return answer != null && trappedSignupAnswers.has(answer)
}
