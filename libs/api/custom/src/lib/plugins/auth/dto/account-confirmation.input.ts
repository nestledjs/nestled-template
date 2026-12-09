import { Field, InputType } from '@nestjs/graphql'
import { IsOptional, IsString, MaxLength } from 'class-validator'

/**
 * How the signed-in caller proves they are the account's owner before a change that would let a
 * borrowed session keep the account. See AuthService.confirmAccountAction.
 */
@InputType()
export class AccountConfirmationInput {
  @Field(() => String, {
    nullable: true,
    description: 'The current password. Required for an account that has one.',
  })
  @IsOptional()
  @IsString()
  currentPassword?: string | null

  @Field(() => String, {
    nullable: true,
    description:
      'The code from requestAccountConfirmationCode. Required for an account with no password.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  emailCode?: string | null
}
