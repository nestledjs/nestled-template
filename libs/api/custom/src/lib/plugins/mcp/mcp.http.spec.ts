import { INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  MCP_AUTHORIZE_LIMIT,
  MCP_REGISTER_LIMIT,
  McpModule,
  mcpRootWellKnownRewrite,
} from '@nestledjs/mcp'
import { PublicUrlService } from '@nestled-template/api/config'
import { GlobalAuthGuard, Public } from '@nestled-template/api/utils'
import * as express from 'express'
import { ApiTokenAuthMiddleware } from '../../middleware/api-token-auth.middleware'
import { createMcpModuleOptions } from './mcp.module'

const VALID_TOKEN = 'ab'.repeat(32)
const REVOKED_TOKEN = 'cd'.repeat(32)
const BOUND_HERE_TOKEN = 'ef'.repeat(32)
const BOUND_ELSEWHERE_TOKEN = '12'.repeat(32)
// A superadmin's tokens: minted for the data tools (bound here, admin scopes), issued by MCP
// OAuth (bound here, no scopes), and created in settings (unbound, no scopes).
const ADMIN_DATA_TOKEN = '34'.repeat(32)
const OAUTH_SUPERADMIN_TOKEN = '56'.repeat(32)
const PLAIN_SUPERADMIN_TOKEN = '78'.repeat(32)
const DATA_TOOLS = [
  'data_models',
  'data_list',
  'data_get',
  'data_count',
  'data_create',
  'data_update',
  'data_delete',
  'data_update_many',
  'data_delete_many',
]

/**
 * The MCP endpoint over real HTTP: Express, the API's `api` prefix, its JSON body parser, the
 * root-level discovery rewrite and the API-token middleware, wired in the order apps/api/src/main.ts
 * and app.module.ts use, with the template's own @nestledjs/mcp options (its tools and host adapter)
 * and its fail-closed GlobalAuthGuard. Only the database and token store are stand-ins.
 */
describe('MCP over HTTP', () => {
  let app: INestApplication
  let origin: string

  // Whether admin-1 is a superadmin right now: the data tools read it again on every call.
  let adminIsSuperAdmin = true
  const tx = {
    user: {
      findUnique: jest.fn(async () => ({ id: 'user-123', firstName: 'Ada' })),
      update: jest.fn(async ({ data: changes }: any) => ({ id: 'user-123', ...changes })),
    },
    auditLog: { createMany: jest.fn(async () => ({ count: 1 })) },
  }
  const data = {
    user: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'admin-1'
          ? { id: 'admin-1', isSuperAdmin: adminIsSuperAdmin, isActive: true, organizations: [] }
          : { id: 'user-123', organizations: [] },
      ),
      findMany: jest.fn(async () => [{ id: 'user-123', firstName: 'Ada' }]),
    },
    $transaction: jest.fn(async (fn: (client: unknown) => unknown) => fn(tx)),
    organization: {
      findFirst: jest.fn().mockResolvedValue({ id: 'org-123', name: 'Example Org', members: [] }),
    },
    organizationMember: { count: jest.fn(), findFirst: jest.fn() },
    mcpOAuthClient: {
      create: jest.fn(async ({ data }: any) => data),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  }
  const apiTokens = {
    validateApiToken: jest.fn(async (token: string) => {
      const base = { tokenId: 'token-1', userId: 'user-123', organizationId: 'org-123' }
      if (token === VALID_TOKEN) return { ...base, resource: null }
      if (token === BOUND_HERE_TOKEN) return { ...base, resource: `${origin}/api/mcp` }
      if (token === BOUND_ELSEWHERE_TOKEN) {
        return { ...base, resource: 'https://other.example.com/api/mcp' }
      }
      const admin = { tokenId: 'admin-token', userId: 'admin-1', organizationId: null }
      if (token === ADMIN_DATA_TOKEN) {
        return {
          ...admin,
          resource: `${origin}/api/mcp`,
          scopes: ['admin:data', 'admin:data:write'],
        }
      }
      if (token === OAUTH_SUPERADMIN_TOKEN) {
        return { ...admin, resource: `${origin}/api/mcp`, scopes: [] }
      }
      if (token === PLAIN_SUPERADMIN_TOKEN) return { ...admin, resource: null, scopes: [] }
      return null
    }),
    generateApiToken: jest.fn(),
    recordTokenUse: jest.fn(),
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      // As AuthModule configures it in the API: the `signup` throttler /register's guard uses.
      imports: [
        ThrottlerModule.forRoot({ throttlers: [{ name: 'signup', ttl: 3_600_000, limit: 3 }] }),
        McpModule.forRoot({
          ...createMcpModuleOptions(
            data as any,
            apiTokens as any,
            { verify: jest.fn() } as any,
            {
              get: jest.fn((key: string) => (key === 'JWT_SECRET' ? 'spec-jwt-secret' : undefined)),
            } as any,
          ),
          // As McpModule (./mcp.module.ts) passes it: GlobalAuthGuard must let every MCP route in.
          classDecorators: [Public()],
        }),
      ],
      // The API's fail-closed default (apps/api/src/app.module.ts).
      providers: [{ provide: APP_GUARD, useClass: GlobalAuthGuard }],
    }).compile()

    app = moduleRef.createNestApplication({ bodyParser: false, logger: false })
    // No public API_URL here, so the request's own origin is the MCP origin (local development).
    const tokenMiddleware = new ApiTokenAuthMiddleware(
      apiTokens as any,
      data as any,
      new PublicUrlService({ get: jest.fn() } as never),
    )
    app.use(mcpRootWellKnownRewrite)
    app.use(express.json())
    app.use('/api/mcp', (req: express.Request, res: express.Response, next: express.NextFunction) =>
      tokenMiddleware.use(req, res, next),
    )
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    origin = (await app.getUrl()).replace('[::1]', '127.0.0.1')
  })

  afterAll(async () => {
    await app.close()
  })

  const connect = async (token: string, mode?: 'auto') => {
    const client = new Client(
      { name: 'http-spec', version: '1.0.0' },
      mode ? { versionNegotiation: { mode } } : {},
    )
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )
    return client
  }

  it('serves protected resource metadata at the URL the 401 challenge names', async () => {
    const challenge = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(challenge.status).toBe(401)
    const header = challenge.headers.get('www-authenticate') ?? ''
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(header)?.[1] ?? ''
    expect(new URL(metadataUrl).pathname).toBe('/.well-known/oauth-protected-resource/api/mcp')

    const metadata = await fetch(`${origin}${new URL(metadataUrl).pathname}`)
    expect(metadata.status).toBe(200)
    expect(await metadata.json()).toEqual({
      resource: `${origin}/api/mcp`,
      authorization_servers: [`${origin}/api/mcp`],
      bearer_methods_supported: ['header'],
    })
  })

  it.each([
    '/.well-known/oauth-authorization-server/api/mcp',
    '/.well-known/openid-configuration/api/mcp',
    '/api/mcp/.well-known/openid-configuration',
    '/api/mcp/.well-known/oauth-authorization-server',
  ])('serves authorization server metadata at %s', async path => {
    const response = await fetch(`${origin}${path}`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        issuer: `${origin}/api/mcp`,
        registration_endpoint: `${origin}/api/mcp/register`,
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      }),
    )
  })

  it('rate limits dynamic client registration per client IP', async () => {
    const register = () =>
      fetch(`${origin}/api/mcp/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Spec', redirect_uris: ['https://c.example.com/cb'] }),
      })

    for (let i = 0; i < MCP_REGISTER_LIMIT; i += 1) {
      expect((await register()).status).toBe(201)
    }
    const refused = await register()

    expect(refused.status).toBe(429)
    expect(data.mcpOAuthClient.create).toHaveBeenCalledTimes(MCP_REGISTER_LIMIT)
  })

  it('rate limits GET /authorize per client IP', async () => {
    const authorize = () => fetch(`${origin}/api/mcp/authorize?client_id=x`, { redirect: 'manual' })

    for (let i = 0; i < MCP_AUTHORIZE_LIMIT; i += 1) {
      expect((await authorize()).status).not.toBe(429)
    }
    expect((await authorize()).status).toBe(429)
  })

  // resolveBaseUrl (PublicUrlService) only takes a forwarded host that forms a reachable origin;
  // anything else falls back to the API's own, so a malformed header changes nothing. (Without
  // resolveBaseUrl the package answers such a host 400; its own spec pins that.)
  it('serves a request whose forwarded host cannot form a URL from the API origin, not the header', async () => {
    const response = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${VALID_TOKEN}`,
        'x-forwarded-host': 'bad host:99999',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(
      expect.objectContaining({ jsonrpc: '2.0', id: 1, result: expect.anything() }),
    )
  })

  it('answers a revoked or unknown token with 401 invalid_token', async () => {
    const response = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${REVOKED_TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })

    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('accepts a token bound to this MCP endpoint, and refuses one bound elsewhere', async () => {
    const call = (token: string) =>
      fetch(`${origin}/api/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })

    expect((await call(BOUND_HERE_TOKEN)).status).toBe(200)
    const elsewhere = await call(BOUND_ELSEWHERE_TOKEN)
    expect(elsewhere.status).toBe(401)
    expect(elsewhere.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('negotiates 2026-07-28 with server/discover and calls a tool', async () => {
    const client = await connect(VALID_TOKEN, 'auto')

    expect(client.getProtocolEra()).toBe('modern')
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toEqual(['get_organization', 'get_profile'])
    const result = await client.callTool({ name: 'get_organization', arguments: {} })
    expect(result.isError).toBeFalsy()
    await client.close()
  })

  it('still serves a 2025-era client through initialize', async () => {
    const client = await connect(VALID_TOKEN)

    expect(client.getProtocolEra()).toBe('legacy')
    expect(client.getServerVersion()).toEqual({ name: 'nestled', version: '1.0.0' })
    const { tools } = await client.listTools()
    expect(tools).toHaveLength(2)
    await client.close()
  })

  it('answers a hand-rolled initialize with plain JSON, as before', async () => {
    const response = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'curl', version: '1' },
        },
      }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'nestled', version: '1.0.0' },
      },
    })
  })

  describe('the superadmin data tools', () => {
    afterEach(() => {
      adminIsSuperAdmin = true
    })

    it('are listed for a minted admin data token only', async () => {
      const names = async (token: string) => {
        const client = await connect(token)
        const { tools } = await client.listTools()
        await client.close()
        return tools.map(tool => tool.name)
      }

      expect(await names(ADMIN_DATA_TOKEN)).toEqual(expect.arrayContaining(DATA_TOOLS))
      for (const token of [OAUTH_SUPERADMIN_TOKEN, PLAIN_SUPERADMIN_TOKEN, VALID_TOKEN]) {
        expect((await names(token)).filter(name => name.startsWith('data_'))).toEqual([])
      }
    })

    it('read through explicit selects and write with an AuditLog row in the same transaction', async () => {
      const client = await connect(ADMIN_DATA_TOKEN)
      const list = await client.callTool({
        name: 'data_list',
        arguments: { model: 'User', take: 1 },
      })
      expect(list.isError).toBeFalsy()
      const select = (data.user.findMany.mock.calls as unknown as [{ select: object }][])[0][0]
        .select
      expect(select).not.toHaveProperty('password')
      expect(select).not.toHaveProperty('twoFactorSecret')

      const update = await client.callTool({
        name: 'data_update',
        arguments: { model: 'User', id: 'user-123', data: { firstName: 'Grace' } },
      })
      expect(update.isError).toBeFalsy()
      expect(tx.auditLog.createMany).toHaveBeenCalledWith({
        data: [
          {
            entityType: 'User',
            entityId: 'user-123',
            action: 'mcp-admin.update',
            userId: 'admin-1',
            organizationId: null,
            changes: {
              source: 'mcp-admin',
              tokenId: 'admin-token',
              fields: ['firstName'],
              before: { firstName: 'Ada' },
            },
          },
        ],
      })
      await client.close()
    })

    it('refuse the next call once the user is no longer a superadmin, without a query', async () => {
      const client = await connect(ADMIN_DATA_TOKEN)
      expect((await client.listTools()).tools.map(tool => tool.name)).toContain('data_list')
      data.user.findMany.mockClear()
      adminIsSuperAdmin = false

      // Each request resolves the caller again, so the demoted user's next request has no data
      // tools at all (and the package checks once more inside every call it does serve).
      await expect(
        client.callTool({ name: 'data_list', arguments: { model: 'User' } }),
      ).rejects.toThrow(/data_list not found/)
      expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain('data_list')
      expect(data.user.findMany).not.toHaveBeenCalled()
      await client.close()
    })
  })
})
