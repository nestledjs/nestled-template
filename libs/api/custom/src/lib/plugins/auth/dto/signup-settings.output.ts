import { Field, Int, ObjectType } from '@nestjs/graphql'

/** What the public signup form needs to know before it is shown. */
@ObjectType()
export class SignupSettings {
  @Field({
    description: 'Whether anyone may register (PUBLIC_SIGNUP_ENABLED). Invitations always work.',
  })
  publicSignupEnabled!: boolean

  @Field({
    description:
      'Whether a new account must verify its email before it can sign in (REQUIRE_EMAIL_VERIFICATION)',
  })
  requireEmailVerification!: boolean

  @Field(() => String, {
    nullable: true,
    description:
      'Signed form token for register(input.formToken). Submit it no sooner than a few seconds after fetching it. Null when public signup is off.',
  })
  formToken?: string | null

  @Field(() => Int, {
    description:
      'Seconds formToken must age before register accepts it. A client waits this long after fetching it.',
  })
  formMinSeconds!: number

  @Field(() => Int, {
    nullable: true,
    description:
      'Seconds formToken stays valid. A client fetches a new one before then. Null when it does not expire.',
  })
  formMaxAgeSeconds?: number | null
}
