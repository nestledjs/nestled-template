import { Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { JwtModule, JwtService } from '@nestjs/jwt'
import {
  McpModule as McpServerModule,
  type McpModuleOptions,
  type McpToolRegistrar,
} from '@nestledjs/mcp'
import {
  ApiCoreDataAccessModule,
  ApiCoreDataAccessService,
} from '@nestled-template/api/core/data-access'
import type { PrismaClient } from '@nestled-template/api/prisma'
import { Public } from '@nestled-template/api/utils'
import { ApiTokensModule } from '../api-tokens/api-tokens.module'
import { ApiTokensService } from '../api-tokens/api-tokens.service'
import { TemplateMcpHost } from './mcp-host'
import { registerOrganizationTools } from './tools/organization'
import { registerProfileTools } from './tools/profile'

/** The identity `initialize` and `server/discover` report. */
export const MCP_SERVER_INFO = { name: 'nestled', version: '1.0.0' } as const

/** The template's tools, in the order the server lists them. Add an app's own registrars here. */
export function templateMcpTools(prisma: PrismaClient): McpToolRegistrar[] {
  return [
    { register: (server, auth) => registerOrganizationTools(server, prisma, auth) },
    { register: (server, auth) => registerProfileTools(server, prisma, auth) },
  ]
}

/** The @nestledjs/mcp options for this API: its tools, and its accounts as the OAuth host. */
export function createMcpModuleOptions(
  data: ApiCoreDataAccessService,
  apiTokens: ApiTokensService,
  jwtService: JwtService,
  config: ConfigService,
): McpModuleOptions {
  return {
    serverInfo: MCP_SERVER_INFO,
    tools: templateMcpTools(data as PrismaClient),
    oauth: new TemplateMcpHost(data, apiTokens, jwtService, config),
    // MCP_TOKEN_TTL_DAYS (default 90), read for each token issued.
    accessTokenTtlDays: () => config.get<number>('mcp.tokenTtlDays') ?? 90,
    // MCP_RATE_LIMIT_PER_MINUTE: per user, per API instance; unset or 0 means no limit.
    rateLimitPerMinute: config.get<number>('mcp.rateLimitPerMinute'),
  }
}

/**
 * The MCP endpoint and its OAuth authorization server, from @nestledjs/mcp. See README.md here for
 * operating it, and libs/mcp/README.md for the package's options.
 */
@Module({
  imports: [
    McpServerModule.forRootAsync({
      imports: [
        ApiCoreDataAccessModule,
        ApiTokensModule,
        JwtModule.register({ secret: process.env['JWT_SECRET'] }),
      ],
      inject: [ApiCoreDataAccessService, ApiTokensService, JwtService, ConfigService],
      useFactory: createMcpModuleOptions,
      // The endpoint authenticates bearer tokens itself, and the OAuth routes are
      // pre-authentication by definition (the consent routes check the session cookie
      // themselves), so GlobalAuthGuard must let them through.
      classDecorators: [Public()],
    }),
  ],
})
export class McpModule {}
