import { Field, InputType } from '@nestjs/graphql'
import { IsNotEmpty, IsOptional, IsString, Length, MaxLength } from 'class-validator'

@InputType()
export class Verify2FAInput {
  @Field()
  @IsNotEmpty()
  @Length(6, 6)
  code!: string

  // The two fields below confirm the account when the code enrols an authenticator (enable2FA).
  // verify2FACode ignores them.
  @Field(() => String, {
    nullable: true,
    description: 'enable2FA: the current password. Required for an account that has one.',
  })
  @IsOptional()
  @IsString()
  currentPassword?: string | null

  @Field(() => String, {
    nullable: true,
    description:
      'enable2FA: the code from requestAccountConfirmationCode. Required for an account with no password.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  emailCode?: string | null
}
