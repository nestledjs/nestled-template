import { Field, InputType } from '@nestjs/graphql'
import { IsOptional, IsString, MaxLength } from 'class-validator'

@InputType()
export class Disable2FAInput {
  @Field(() => String, {
    nullable: true,
    description: 'The current password. Required for an account that has one.',
  })
  @IsOptional()
  @IsString()
  password?: string | null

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
