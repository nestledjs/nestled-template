import { ServiceUnavailableException } from '@nestjs/common'
import { PublicUrlService } from '@nestled-template/api/config'
import { ApiTokenAuthMiddleware } from './api-token-auth.middleware'

// The middleware runs in front of McpController (apps/api/src/app.module.ts) and is what turns an
// MCP bearer token — an API token, including one issued by the MCP OAuth token endpoint — into
// `req.user`. These tests pin that behaviour, which the MCP v2 migration leaves unchanged.
describe('ApiTokenAuthMiddleware', () => {
  const token = 'a1'.repeat(32)
  const user = { id: 'user-123', organizations: [] }
  let apiTokensService: { validateApiToken: jest.Mock; recordTokenUse: jest.Mock }
  let data: { user: { findUnique: jest.Mock } }
  let middleware: ApiTokenAuthMiddleware
  /** API_URL as configured; unset (the default here) falls back to the request's origin. */
  let apiUrl: string | undefined

  const run = async (
    authorization?: string,
    host = 'api.example.com',
    forwarded: Record<string, string> = {},
  ) => {
    const req: any = {
      headers: authorization ? { authorization } : {},
      protocol: 'https',
      get: (name: string) => forwarded[name] ?? (name === 'host' ? host : undefined),
    }
    const next = jest.fn()
    await middleware.use(req, {} as any, next)
    return { req, next }
  }

  beforeEach(() => {
    apiTokensService = {
      validateApiToken: jest.fn().mockResolvedValue({
        tokenId: 'token-1',
        userId: 'user-123',
        organizationId: 'org-123',
      }),
      recordTokenUse: jest.fn(),
    }
    data = { user: { findUnique: jest.fn().mockResolvedValue(user) } }
    apiUrl = undefined
    const publicUrl = new PublicUrlService({
      get: (key: string) => (key === 'apiUrl' ? apiUrl : undefined),
    } as never)
    middleware = new ApiTokenAuthMiddleware(apiTokensService as any, data as any, publicUrl)
  })

  it('attaches the token user and its organization scope for a valid token', async () => {
    const { req, next } = await run(`Bearer ${token}`)

    expect(apiTokensService.validateApiToken).toHaveBeenCalledWith(token)
    expect(data.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'user-123' } }),
    )
    expect(req.user).toBe(user)
    expect(req.apiTokenId).toBe('token-1')
    expect(req.apiTokenOrganizationId).toBe('org-123')
    expect(next).toHaveBeenCalledTimes(1)
    expect(apiTokensService.recordTokenUse).toHaveBeenCalledWith('token-1')
  })

  it("attaches the token's scopes (an admin data token's), and none when the service gives none", async () => {
    apiTokensService.validateApiToken.mockResolvedValueOnce({
      tokenId: 'admin-token',
      userId: 'user-123',
      organizationId: null,
      resource: 'https://api.example.com/api/mcp',
      scopes: ['admin:data', 'admin:data:write'],
    })
    const scoped = await run(`Bearer ${token}`)
    expect(scoped.req.apiTokenId).toBe('admin-token')
    expect(scoped.req.apiTokenScopes).toEqual(['admin:data', 'admin:data:write'])

    const plain = await run(`Bearer ${token}`)
    expect(plain.req.apiTokenScopes).toEqual([])
  })

  it('refuses an admin data token bound to another endpoint, attaching nothing', async () => {
    apiTokensService.validateApiToken.mockResolvedValueOnce({
      tokenId: 'admin-token',
      userId: 'user-123',
      organizationId: null,
      resource: 'https://other.example.com/api/mcp',
      scopes: ['admin:data'],
    })
    const { req, next } = await run(`Bearer ${token}`)
    expect(req.user).toBeUndefined()
    expect(req.apiTokenScopes).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('keeps an unscoped token unscoped', async () => {
    apiTokensService.validateApiToken.mockResolvedValue({
      tokenId: 'token-2',
      userId: 'user-123',
      organizationId: null,
    })

    const { req } = await run(`Bearer ${token}`)

    expect(req.user).toBe(user)
    expect(req.apiTokenOrganizationId).toBeNull()
  })

  it.each([
    ['no Authorization header', undefined],
    ['a non-bearer scheme', `Basic ${token}`],
    ['a token that is not an API token', 'Bearer not-a-64-character-hex-api-token'],
  ])('leaves the request unauthenticated for %s', async (_label, authorization) => {
    const { req, next } = await run(authorization)

    expect(apiTokensService.validateApiToken).not.toHaveBeenCalled()
    expect(req.user).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('leaves the request unauthenticated for an unknown, revoked or expired token', async () => {
    apiTokensService.validateApiToken.mockResolvedValue(null)

    const { req, next } = await run(`Bearer ${token}`)

    expect(req.user).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    // No error: McpController answers it with its 401 `invalid_token` challenge.
    expect(next).toHaveBeenCalledWith()
  })

  it('leaves the request unauthenticated when the token user no longer exists', async () => {
    data.user.findUnique.mockResolvedValue(null)

    const { req } = await run(`Bearer ${token}`)

    expect(req.user).toBeUndefined()
    expect(req.apiTokenOrganizationId).toBeUndefined()
    expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
  })

  it("refuses a deactivated user's token, as JwtStrategy does, and does not record its use", async () => {
    data.user.findUnique.mockResolvedValue({ ...user, isActive: false })

    const { req, next } = await run(`Bearer ${token}`)

    expect(req.user).toBeUndefined()
    expect(req.apiTokenId).toBeUndefined()
    expect(req.apiTokenOrganizationId).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
  })

  describe('REQUIRE_EMAIL_VERIFICATION', () => {
    const withVerification = (required: boolean | undefined) => {
      const publicUrl = new PublicUrlService({ get: () => undefined } as never)
      const config = {
        get: (key: string) =>
          key === 'signupProtection.requireEmailVerification' ? required : undefined,
      }
      middleware = new ApiTokenAuthMiddleware(
        apiTokensService as any,
        data as any,
        publicUrl,
        config as any,
      )
    }

    it("refuses an unverified owner's token (MCP included), attaching nothing", async () => {
      withVerification(true)
      data.user.findUnique.mockResolvedValue({ ...user, accountVerifiedAt: null })

      const { req, next } = await run(`Bearer ${token}`)

      expect(req.user).toBeUndefined()
      expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledTimes(1)
    })

    it('accepts a verified owner', async () => {
      withVerification(true)
      const verified = { ...user, accountVerifiedAt: new Date() }
      data.user.findUnique.mockResolvedValue(verified)

      const { req } = await run(`Bearer ${token}`)

      expect(req.user).toBe(verified)
    })

    it.each([
      ['turned off', false],
      ['not set (the default)', undefined],
    ])(
      'accepts an unverified owner (MCP included) when verification is %s',
      async (_case, required) => {
        withVerification(required)
        const unverified = { ...user, accountVerifiedAt: null }
        data.user.findUnique.mockResolvedValue(unverified)

        const { req } = await run(`Bearer ${token}`)

        expect(req.user).toBe(unverified)
      },
    )
  })

  it('accepts an active user explicitly marked active', async () => {
    const active = { ...user, isActive: true }
    data.user.findUnique.mockResolvedValue(active)

    const { req } = await run(`Bearer ${token}`)

    expect(req.user).toBe(active)
    expect(apiTokensService.recordTokenUse).toHaveBeenCalledWith('token-1')
  })

  describe('resource binding (RFC 8707)', () => {
    const bound = (resource: string) => ({
      tokenId: 'token-3',
      userId: 'user-123',
      organizationId: 'org-123',
      resource,
    })

    it('accepts a token bound to the MCP endpoint this request reached', async () => {
      apiTokensService.validateApiToken.mockResolvedValue(bound('https://api.example.com/api/mcp'))

      const { req } = await run(`Bearer ${token}`)

      expect(req.user).toBe(user)
      expect(apiTokensService.recordTokenUse).toHaveBeenCalledWith('token-3')
    })

    it('compares the binding in canonical form', async () => {
      apiTokensService.validateApiToken.mockResolvedValue(bound('https://API.example.com/api/mcp/'))

      const { req } = await run(`Bearer ${token}`)

      expect(req.user).toBe(user)
    })

    it.each([
      ['another host', 'https://other.example.com/api/mcp', 'api.example.com'],
      ['another resource on this host', 'https://api.example.com/api/other', 'api.example.com'],
      [
        'this resource reached through another host',
        'https://api.example.com/api/mcp',
        'alias.example.com',
      ],
    ])('refuses a token bound to %s', async (_label, resource, host) => {
      apiTokensService.validateApiToken.mockResolvedValue(bound(resource))

      const { req, next } = await run(`Bearer ${token}`, host)

      expect(req.user).toBeUndefined()
      expect(data.user.findUnique).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledTimes(1)
      // Refused here, so not counted as use of the token.
      expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
    })

    describe('with a public API_URL configured', () => {
      const forged = { 'x-forwarded-host': 'evil.example.net', 'x-forwarded-proto': 'https' }

      beforeEach(() => {
        apiUrl = 'https://api.example.com'
      })

      it('accepts a token bound to the configured endpoint, whatever Host says', async () => {
        apiTokensService.validateApiToken.mockResolvedValue(
          bound('https://api.example.com/api/mcp'),
        )

        const { req } = await run(`Bearer ${token}`, 'evil.example.net', forged)

        expect(req.user).toBe(user)
      })

      it('refuses a token bound to a forged host, even when the request names that host', async () => {
        apiTokensService.validateApiToken.mockResolvedValue(
          bound('https://evil.example.net/api/mcp'),
        )

        const { req } = await run(`Bearer ${token}`, 'evil.example.net', forged)

        expect(req.user).toBeUndefined()
        expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
      })
    })

    it('still accepts a token issued before binding existed (resource null)', async () => {
      apiTokensService.validateApiToken.mockResolvedValue({ ...bound(''), resource: null })

      const { req } = await run(`Bearer ${token}`)

      expect(req.user).toBe(user)
    })
  })

  // A failed lookup says nothing about the token: still no user (fail closed), but the request
  // ends in a 503 rather than reaching McpController's 401 `invalid_token`, so the client retries
  // instead of throwing the token away.
  it('fails closed with a 503, not a 401, when validation throws', async () => {
    apiTokensService.validateApiToken.mockRejectedValue(new Error('database down'))

    const { req, next } = await run(`Bearer ${token}`)

    expect(req.user).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toBeInstanceOf(ServiceUnavailableException)
    expect((next.mock.calls[0][0] as ServiceUnavailableException).getStatus()).toBe(503)
  })

  it("fails closed with a 503 when the token's user cannot be loaded", async () => {
    data.user.findUnique.mockRejectedValue(new Error('connection terminated'))

    const { req, next } = await run(`Bearer ${token}`)

    expect(req.user).toBeUndefined()
    expect(next.mock.calls[0][0]).toBeInstanceOf(ServiceUnavailableException)
    expect(apiTokensService.recordTokenUse).not.toHaveBeenCalled()
  })
})
