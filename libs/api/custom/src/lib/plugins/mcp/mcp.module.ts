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
import { PublicUrlService } from '@nestled-template/api/config'
import type { PrismaClient } from '@nestled-template/api/prisma'
import { Public } from '@nestled-template/api/utils'
import { ApiTokensModule } from '../api-tokens/api-tokens.module'
import { ApiTokensService } from '../api-tokens/api-tokens.service'
import { templateAdminDataTools } from './admin-data'
import { TemplateMcpHost } from './mcp-host'
import { registerOrganizationTools } from './tools/organization'
import { registerProfileTools } from './tools/profile'

/** The identity `initialize` and `server/discover` report. */
export const MCP_SERVER_INFO = { name: 'nestled', version: '1.0.0' } as const

/**
 * The template's tools, in the order the server lists them. Add an app's own registrars here.
 *
 * `adminData` (the superadmin data tools, see ./admin-data.ts) registers nothing unless the
 * caller is a platform superadmin using a minted admin token.
 */
export function templateMcpTools(
  prisma: PrismaClient,
  adminData: McpToolRegistrar | null = null,
): McpToolRegistrar[] {
  return [
    { register: (server, auth) => registerOrganizationTools(server, prisma, auth) },
    { register: (server, auth) => registerProfileTools(server, prisma, auth) },
    ...(adminData ? [adminData] : []),
  ]
}

/** The @nestledjs/mcp options for this API: its tools, and its accounts as the OAuth host. */
export function createMcpModuleOptions(
  data: ApiCoreDataAccessService,
  apiTokens: ApiTokensService,
  jwtService: JwtService,
  config: ConfigService,
): McpModuleOptions {
  // The same public origin every other absolute API URL uses: a public API_URL wins, so a forged
  // Host or X-Forwarded-Host cannot move the issuer, the discovery documents, the 401 challenge or
  // the resource a token is bound to. ApiTokenAuthMiddleware checks bindings against it too.
  const publicUrl = new PublicUrlService(config)
  return {
    serverInfo: MCP_SERVER_INFO,
    resolveBaseUrl: req => publicUrl.origin(req),
    tools: templateMcpTools(
      data as PrismaClient,
      templateAdminDataTools(data, config.get<string>('JWT_SECRET')),
    ),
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
