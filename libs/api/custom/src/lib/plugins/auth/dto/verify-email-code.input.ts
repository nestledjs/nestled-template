import { Field, InputType } from '@nestjs/graphql'
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator'

/** The 6-digit code from a verification email, for someone who is not signed in. */
@InputType()
export class VerifyEmailCodeInput {
  @Field()
  @IsNotEmpty()
  @IsString()
  @MaxLength(254) // RFC 5321 §4.5.3.1.3 maximum path length
  @IsEmail()
  email!: string

  // Six digits; spaces and dashes are ignored, anything else gets the same "not valid" answer.
  @Field()
  @IsNotEmpty()
  @IsString()
  @MaxLength(16)
  code!: string
}
