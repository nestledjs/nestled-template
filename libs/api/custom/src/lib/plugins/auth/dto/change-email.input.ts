import { Field, InputType } from '@nestjs/graphql'
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator'

@InputType()
export class ChangeEmailInput {
  @Field()
  @IsNotEmpty()
  @IsEmail()
  newEmail!: string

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
