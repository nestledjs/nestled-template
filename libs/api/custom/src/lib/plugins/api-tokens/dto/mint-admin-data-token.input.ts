import { Field, InputType, Int } from '@nestjs/graphql'
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator'

/** A token for the MCP superadmin data tools (see ApiTokensService.mintAdminDataToken). */
@InputType()
export class MintAdminDataTokenInput {
  @Field()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string

  /** Also grant `admin:data:write` (create, update and delete). Read-only when false. */
  @Field({ nullable: true, defaultValue: false })
  @IsOptional()
  @IsBoolean()
  write?: boolean

  /** Lifetime in days, 1 to 90. */
  @Field(() => Int, { nullable: true, defaultValue: 30 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  expiresInDays?: number
}
