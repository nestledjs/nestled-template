import { INestApplication, RequestMethod } from '@nestjs/common'
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants'
import { ConfigModule } from '@nestjs/config'
import { APP_GUARD, ModulesContainer } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import { MCP_MODULE_OPTIONS, McpController, McpOAuthController } from '@nestledjs/mcp'
import type { McpModuleOptions } from '@nestledjs/mcp'
import { ApiCoreDataAccessService, apiCorePubSub } from '@nestled-template/api/core/data-access'
import { AUTH_LEVEL_KEY, GlobalAuthGuard } from '@nestled-template/api/utils'
import { TemplateMcpHost } from './mcp-host'
import { createMcpModuleOptions, McpModule, MCP_SERVER_INFO } from './mcp.module'

/**
 * The MCP routes as this API wires them, pinned.
 *
 * The controllers live in @nestledjs/mcp, outside the source nestled-doctor scans, so they are no
 * longer in .nestled-updates/security/guard-baseline.json or public-operations.json. This spec is
 * that inventory instead: it fails when a route is added or removed, when a guard, throttle or
 * status code on one changes, or when the app stops marking the controllers public through
 * `classDecorators: [Public()]` (GlobalAuthGuard would then refuse every MCP route).
 */

type RouteInventory = Record<string, { route: string; metadata: Record<string, unknown> }>

/** Every route handler on a controller: `METHOD path` and the decorator metadata it carries. */
function inventory(controller: { prototype: object }): RouteInventory {
  const routes: RouteInventory = {}
  for (const name of Object.getOwnPropertyNames(controller.prototype)) {
    if (name === 'constructor') continue
    const handler = (controller.prototype as Record<string, unknown>)[name]
    if (typeof handler !== 'function') continue
    const method = Reflect.getMetadata(METHOD_METADATA, handler)
    if (method === undefined) continue
    const metadata: Record<string, unknown> = {}
    for (const key of Reflect.getMetadataKeys(handler).map(String).sort()) {
      if (key === PATH_METADATA || key === METHOD_METADATA) continue
      const value = Reflect.getMetadata(key, handler)
      // @nestjs/throttler 6.8+ also records the options a decorator leaves unset, as undefined.
      if (value !== undefined) metadata[key] = value
    }
    routes[name] = {
      route: `${RequestMethod[method]} ${Reflect.getMetadata(PATH_METADATA, handler)}`,
      metadata,
    }
  }
  return routes
}

describe('McpModule (the API wiring of @nestledjs/mcp)', () => {
  describe('route inventory', () => {
    it('McpController serves exactly the endpoint, with no guard of its own', () => {
      expect(Reflect.getMetadata(PATH_METADATA, McpController)).toBe('mcp')
      expect(inventory(McpController)).toEqual({
        handle: { route: 'ALL /', metadata: {} },
      })
    })

    it('McpOAuthController serves exactly the OAuth routes, with their guards and throttle', () => {
      expect(Reflect.getMetadata(PATH_METADATA, McpOAuthController)).toBe('mcp')
      expect(inventory(McpOAuthController)).toEqual({
        getOidcConfig: { route: 'GET .well-known/openid-configuration', metadata: {} },
        getOAuthServerMetadata: {
          route: 'GET .well-known/oauth-authorization-server',
          metadata: {},
        },
        getProtectedResourceMetadata: {
          route: 'GET .well-known/oauth-protected-resource',
          metadata: {},
        },
        getJwks: { route: 'GET jwks', metadata: {} },
        register: {
          route: 'POST register',
          metadata: {
            [GUARDS_METADATA]: [ThrottlerGuard],
            [HTTP_CODE_METADATA]: 201,
            'THROTTLER:LIMITsignup': 10,
            'THROTTLER:TTLsignup': 60 * 60 * 1000,
          },
        },
        authorize: {
          route: 'GET authorize',
          metadata: {
            [GUARDS_METADATA]: [ThrottlerGuard],
            'THROTTLER:LIMITsignup': 30,
            'THROTTLER:TTLsignup': 60 * 1000,
          },
        },
        getPendingAuthorization: { route: 'GET authorize/pending', metadata: {} },
        // Since @nestledjs/mcp 0.3.0 the decision is limited per signed-in user by the package
        // (oauthRateLimits.consentDecision), not per IP by the `signup` throttler: the web app's
        // consent page posts every user's decision from its own server.
        decideAuthorization: {
          route: 'POST authorize/decision',
          metadata: { [HTTP_CODE_METADATA]: 200 },
        },
        token: { route: 'POST token', metadata: { [HTTP_CODE_METADATA]: 200 } },
      })
    })

    it('marks both controllers public at the class level, and nothing else', () => {
      expect(Reflect.getMetadata(AUTH_LEVEL_KEY, McpController)).toBe('public')
      expect(Reflect.getMetadata(AUTH_LEVEL_KEY, McpOAuthController)).toBe('public')
      // Per handler nothing overrides the class (GlobalAuthGuard reads handler first).
      for (const controller of [McpController, McpOAuthController]) {
        for (const { metadata } of Object.values(inventory(controller))) {
          expect(metadata[AUTH_LEVEL_KEY]).toBeUndefined()
        }
      }
    })
  })

  describe('resolveBaseUrl', () => {
    const forged = {
      protocol: 'http',
      get: (name: string) =>
        ({ host: 'evil.example.net', 'x-forwarded-host': 'evil.example.net' })[name],
    }
    const optionsWith = (config: Record<string, unknown>) =>
      createMcpModuleOptions(
        {} as never,
        {} as never,
        {} as never,
        {
          get: (key: string) => config[key],
        } as never,
      )

    it('is the configured public API_URL, whatever Host and X-Forwarded-Host say', () => {
      const options = optionsWith({ apiUrl: 'https://api.example.com' })
      expect(options.resolveBaseUrl?.(forged as never)).toBe('https://api.example.com')
    })

    it("falls back to the request's origin when API_URL is not public (local development)", () => {
      const options = optionsWith({ apiUrl: 'http://localhost:3000' })
      expect(options.resolveBaseUrl?.(forged as never)).toBe('http://evil.example.net')
    })
  })

  describe('compiled with its real imports', () => {
    let app: INestApplication
    let origin: string
    const redisEnv = ['REDIS_URL', 'REDIS_PRIVATE_URL'] as const
    const savedRedisEnv: Partial<Record<(typeof redisEnv)[number], string>> = {}
    const data = {
      user: { findUnique: jest.fn() },
      userSession: { findUnique: jest.fn() },
      organization: { findFirst: jest.fn() },
      organizationMember: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
      mcpOAuthClient: {
        create: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      // The admin data tools need a Prisma-shaped client (they refuse anything without one).
      $transaction: jest.fn(),
    }

    beforeAll(async () => {
      // A developer shell or CI job with REDIS_URL set would otherwise have AuthCacheService open a
      // Redis client while the module compiles, and an in-band Jest run would wait on it.
      for (const name of redisEnv) {
        savedRedisEnv[name] = process.env[name]
        delete process.env[name]
      }
      const moduleRef = await Test.createTestingModule({
        imports: [
          // As apps/api/src/app.module.ts and AuthModule provide them.
          // JWT_SECRET from config, not the shell's: with it the admin data tools are wired.
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [() => ({ JWT_SECRET: 'mcp-module-spec-jwt-secret-000000000000' })],
          }),
          ThrottlerModule.forRoot({ throttlers: [{ name: 'signup', ttl: 3_600_000, limit: 3 }] }),
          McpModule,
        ],
        providers: [{ provide: APP_GUARD, useClass: GlobalAuthGuard }],
      })
        // Only the database is a stand-in, as in the other api-custom specs.
        .overrideProvider(ApiCoreDataAccessService)
        .useValue(data)
        .compile()

      app = moduleRef.createNestApplication({ logger: false })
      app.setGlobalPrefix('api')
      await app.listen(0, '127.0.0.1')
      origin = (await app.getUrl()).replace('[::1]', '127.0.0.1')
    })

    afterAll(async () => {
      await app?.close()
      // The GraphQL pub/sub is created when its module is imported, from the environment at that
      // moment, and has no shutdown hook: drop its Redis sockets (if it has any) without a network
      // round trip, so nothing keeps Jest alive.
      const redisPubSub = apiCorePubSub as Partial<{
        getPublisher(): { disconnect(): void }
        getSubscriber(): { disconnect(): void }
      }>
      redisPubSub.getPublisher?.().disconnect()
      redisPubSub.getSubscriber?.().disconnect()
      for (const name of redisEnv) {
        if (savedRedisEnv[name] === undefined) delete process.env[name]
        else process.env[name] = savedRedisEnv[name]
      }
    })

    it('resolves the options factory: the template identity, its tools and its host', () => {
      const options = app.get<McpModuleOptions>(MCP_MODULE_OPTIONS)
      expect(options.serverInfo).toBe(MCP_SERVER_INFO)
      expect(options.oauth).toBeInstanceOf(TemplateMcpHost)
      // Organization and profile tools, then the superadmin data tools.
      expect(options.tools).toHaveLength(3)
      expect(options.resolveCaller).toBeUndefined()
      // The public origin comes from PublicUrlService, never only from the request's headers.
      expect(options.resolveBaseUrl).toEqual(expect.any(Function))
    })

    it('registers no public controller other than the two MCP controllers', () => {
      const publicControllers: unknown[] = []
      for (const module of app.get(ModulesContainer).values()) {
        for (const wrapper of module.controllers.values()) {
          if (Reflect.getMetadata(AUTH_LEVEL_KEY, wrapper.metatype as object) === 'public') {
            publicControllers.push(wrapper.metatype)
          }
        }
      }
      expect(publicControllers).toEqual(expect.arrayContaining([McpController, McpOAuthController]))
      expect(publicControllers).toHaveLength(2)
    })

    it('answers an unauthenticated POST /api/mcp with the 401 challenge, past GlobalAuthGuard', async () => {
      const response = await fetch(`${origin}/api/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })

      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer realm="MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`,
      )
    })

    it('serves the OAuth discovery document past GlobalAuthGuard', async () => {
      const response = await fetch(`${origin}/api/mcp/.well-known/oauth-protected-resource`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(
        expect.objectContaining({ resource: `${origin}/api/mcp` }),
      )
    })
  })
})
