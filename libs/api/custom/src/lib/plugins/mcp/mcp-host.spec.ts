import { mcpTokenName, TemplateMcpHost } from './mcp-host'
import { createMcpModuleOptions, MCP_SERVER_INFO, templateMcpTools } from './mcp.module'

function createData() {
  return {
    user: { findUnique: jest.fn() },
    userSession: { findUnique: jest.fn() },
    organizationMember: { findMany: jest.fn(), findFirst: jest.fn() },
    organization: { findFirst: jest.fn() },
    mcpOAuthClient: {
      create: jest.fn(async ({ data }: any) => data),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(async () => ({ count: 2 })),
    },
    mcpOAuthCode: createRecordTable(),
    mcpOAuthPendingAuthorization: createRecordTable(),
  }
}

/** A Prisma delegate's record calls, with rows that come back from findUnique and delete. */
function createRecordTable() {
  return {
    create: jest.fn(async () => ({})),
    findUnique: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    findMany: jest.fn(async () => [] as any[]),
  }
}

const LATER = new Date(Date.now() + 60_000)
const EARLIER = new Date(Date.now() - 60_000)

describe('TemplateMcpHost', () => {
  let data: ReturnType<typeof createData>
  let apiTokens: { generateApiToken: jest.Mock }
  let jwtService: { verify: jest.Mock }
  let config: { get: jest.Mock }
  let host: TemplateMcpHost

  beforeEach(() => {
    data = createData()
    apiTokens = { generateApiToken: jest.fn().mockResolvedValue({ token: 'fake-api-token' }) }
    jwtService = { verify: jest.fn() }
    config = { get: jest.fn() }
    host = new TemplateMcpHost(data as any, apiTokens, jwtService as any, config)
  })

  describe('sessions', () => {
    it('reads every session cookie, newest first, from the raw header', () => {
      const req = { headers: { cookie: '__session=first; other=x; __session=second' } } as any
      // Neither placeholder is a JWT, so the later value comes first.
      expect(host.sessionTokens(req)).toEqual(['second', 'first'])
    })

    it('falls back to the parsed cookie when there is no header', () => {
      expect(host.sessionTokens({ headers: {}, cookies: { __session: 'only' } } as any)).toEqual([
        'only',
      ])
      expect(host.sessionTokens({ headers: {} } as any)).toEqual([])
    })

    it('verifies a token with the JwtService, and lets a bad one throw', () => {
      jwtService.verify.mockReturnValueOnce({ userId: 'user-1' })
      expect(host.verifySessionToken('good')).toEqual({ userId: 'user-1' })
      jwtService.verify.mockImplementationOnce(() => {
        throw new Error('invalid token')
      })
      expect(() => host.verifySessionToken('bad')).toThrow('invalid token')
    })

    it('refuses a verified token that is not a session (2FA hand-off, other audience)', () => {
      jwtService.verify.mockReturnValueOnce({ userId: 'user-1', temp2FA: true })
      expect(() => host.verifySessionToken('temp')).toThrow('Not a session token')
      jwtService.verify.mockReturnValueOnce({ userId: 'user-1', sessionId: 's', aud: 'x' })
      expect(() => host.verifySessionToken('other')).toThrow('Not a session token')
    })

    it('treats a session as current only for an active user at the same generation', async () => {
      data.user.findUnique.mockResolvedValueOnce({
        id: 'user-1',
        authGeneration: 2,
        isActive: true,
      })
      await expect(host.isSessionCurrent({ userId: 'user-1', authGeneration: 2 })).resolves.toBe(
        true,
      )
      expect(data.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        select: { id: true, authGeneration: true, isActive: true },
      })

      data.user.findUnique.mockResolvedValueOnce({
        id: 'user-1',
        authGeneration: 3,
        isActive: true,
      })
      await expect(host.isSessionCurrent({ userId: 'user-1', authGeneration: 2 })).resolves.toBe(
        false,
      )

      data.user.findUnique.mockResolvedValueOnce({
        id: 'user-1',
        authGeneration: 2,
        isActive: false,
      })
      await expect(host.isSessionCurrent({ userId: 'user-1', authGeneration: 2 })).resolves.toBe(
        false,
      )

      data.user.findUnique.mockResolvedValueOnce(null)
      await expect(host.isSessionCurrent({ userId: 'user-1' })).resolves.toBe(false)
    })

    describe('emulation sessions and session rows', () => {
      const activeUser = { id: 'user-1', authGeneration: 0, isActive: true }
      const emulation = {
        userId: 'user-1',
        isEmulating: true,
        originalAdminId: 'admin-1',
        sessionId: 'admin-session',
        adminAuthGeneration: 5,
      }

      beforeEach(() => {
        data.user.findUnique.mockImplementation(async ({ where }: any) =>
          where.id === 'admin-1' ? { authGeneration: 5 } : activeUser,
        )
        data.userSession.findUnique.mockResolvedValue({ isValid: true, userId: 'admin-1' })
      })

      it('accepts an emulation session owned by the admin at the admin generation', async () => {
        await expect(host.isSessionCurrent(emulation)).resolves.toBe(true)
        expect(data.user.findUnique).toHaveBeenCalledWith({
          where: { id: 'admin-1' },
          select: { authGeneration: true },
        })
        expect(data.userSession.findUnique).toHaveBeenCalledWith({
          where: { id: 'admin-session' },
          select: { isValid: true, userId: true, expiresAt: true },
        })
      })

      it('refuses an emulation token without an admin or a session', async () => {
        await expect(
          host.isSessionCurrent({ ...emulation, originalAdminId: undefined }),
        ).resolves.toBe(false)
        await expect(host.isSessionCurrent({ ...emulation, sessionId: undefined })).resolves.toBe(
          false,
        )
      })

      it('refuses an emulation token whose admin generation moved on or whose admin is gone', async () => {
        await expect(host.isSessionCurrent({ ...emulation, adminAuthGeneration: 4 })).resolves.toBe(
          false,
        )
        await expect(
          host.isSessionCurrent({ ...emulation, adminAuthGeneration: undefined }),
        ).resolves.toBe(false)
        data.user.findUnique.mockImplementation(async ({ where }: any) =>
          where.id === 'admin-1' ? null : activeUser,
        )
        await expect(host.isSessionCurrent(emulation)).resolves.toBe(false)
      })

      it('refuses an emulation session that belongs to the emulated user, not the admin', async () => {
        data.userSession.findUnique.mockResolvedValue({ isValid: true, userId: 'user-1' })
        await expect(host.isSessionCurrent(emulation)).resolves.toBe(false)
      })

      it('refuses a session row owned by someone else, missing, or expired', async () => {
        const claims = { userId: 'user-1', sessionId: 's-1' }
        data.userSession.findUnique.mockResolvedValueOnce({ isValid: true, userId: 'user-2' })
        await expect(host.isSessionCurrent(claims)).resolves.toBe(false)
        data.userSession.findUnique.mockResolvedValueOnce(null)
        await expect(host.isSessionCurrent(claims)).resolves.toBe(false)
        data.userSession.findUnique.mockResolvedValueOnce({
          isValid: true,
          userId: 'user-1',
          expiresAt: new Date(Date.now() - 1000),
        })
        await expect(host.isSessionCurrent(claims)).resolves.toBe(false)
        data.userSession.findUnique.mockResolvedValueOnce({
          isValid: true,
          userId: 'user-1',
          expiresAt: new Date(Date.now() + 60_000),
        })
        await expect(host.isSessionCurrent(claims)).resolves.toBe(true)
      })

      it('reads a missing or malformed generation claim as 0', async () => {
        await expect(host.isSessionCurrent({ userId: 'user-1' })).resolves.toBe(true)
        await expect(
          host.isSessionCurrent({ userId: 'user-1', authGeneration: 1.5 as number }),
        ).resolves.toBe(true)
      })
    })

    it('refuses a revoked session row', async () => {
      data.user.findUnique.mockResolvedValue({ id: 'user-1', authGeneration: 0, isActive: true })
      data.userSession.findUnique.mockResolvedValue({ isValid: false, userId: 'user-1' })
      await expect(host.isSessionCurrent({ userId: 'user-1', sessionId: 's-1' })).resolves.toBe(
        false,
      )
    })
  })

  describe('accounts', () => {
    it('reports whether the user exists and is active', async () => {
      data.user.findUnique.mockResolvedValueOnce({ isActive: true })
      await expect(host.isUserActive('user-1')).resolves.toBe(true)
      expect(data.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        select: { isActive: true, accountVerifiedAt: true },
      })
      data.user.findUnique.mockResolvedValueOnce({ isActive: false })
      await expect(host.isUserActive('user-1')).resolves.toBe(false)
      data.user.findUnique.mockResolvedValueOnce(null)
      await expect(host.isUserActive('user-1')).resolves.toBe(false)
    })

    it('issues no token to an unverified account only while VERIFY_BEFORE_SENSITIVE_ACTIONS is on', async () => {
      const unverified = { isActive: true, accountVerifiedAt: null }
      data.user.findUnique.mockResolvedValue(unverified)
      await expect(host.isUserActive('user-1')).resolves.toBe(true)

      const gated = new TemplateMcpHost(
        data as any,
        { generateApiToken: jest.fn() } as any,
        { verify: jest.fn() } as any,
        {
          get: (key: string) =>
            key === 'signupProtection.verifyBeforeSensitiveActions' ? true : undefined,
        } as any,
      )
      await expect(gated.isUserActive('user-1')).resolves.toBe(false)
      data.user.findUnique.mockResolvedValue({ isActive: true, accountVerifiedAt: new Date() })
      await expect(gated.isUserActive('user-1')).resolves.toBe(true)
    })

    it('lists the user organizations, oldest membership first', async () => {
      data.organizationMember.findMany.mockResolvedValue([
        { organization: { id: 'org-1', name: 'One' } },
        { organization: { id: 'org-2', name: 'Two' } },
      ])
      await expect(host.listUserOrganizations('user-1')).resolves.toEqual([
        { id: 'org-1', name: 'One' },
        { id: 'org-2', name: 'Two' },
      ])
      expect(data.organizationMember.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        orderBy: { createdAt: 'asc' },
        select: { organization: { select: { id: true, name: true } } },
      })
    })

    it('summarises the account with its display name and primary email', async () => {
      data.user.findUnique.mockResolvedValueOnce({
        firstName: 'Ada',
        lastName: 'Lovelace',
        emails: [{ email: 'ada@example.com' }],
      })
      await expect(host.getAccountSummary('user-1')).resolves.toEqual({
        name: 'Ada Lovelace',
        email: 'ada@example.com',
      })
      data.user.findUnique.mockResolvedValueOnce(null)
      await expect(host.getAccountSummary('user-1')).resolves.toEqual({ name: null, email: null })
    })

    it('checks organization membership', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce({ id: 'm-1' })
      await expect(host.validateOrgMembership('user-1', 'org-1')).resolves.toBe(true)
      expect(data.organizationMember.findFirst).toHaveBeenCalledWith({
        where: { userId: 'user-1', organizationId: 'org-1' },
        select: { id: true },
      })
      data.organizationMember.findFirst.mockResolvedValueOnce(null)
      await expect(host.validateOrgMembership('user-1', 'org-2')).resolves.toBe(false)
    })
  })

  it('issues an API token bound to the MCP resource, expiring when the package says', async () => {
    const expiresAt = new Date('2030-01-01T00:00:00Z')
    await expect(
      host.createAccessToken({
        userId: 'user-1',
        organizationId: null,
        authGeneration: 4,
        resource: 'https://api.example.com/api/mcp',
        expiresAt,
        client: { clientId: 'a'.repeat(32), clientName: 'Example Editor', kind: 'registered' },
        scope: 'openid',
      }),
    ).resolves.toBe('fake-api-token')
    expect(apiTokens.generateApiToken).toHaveBeenCalledWith(
      'user-1',
      {
        name: expect.stringMatching(/^MCP: Example Editor \(.+\)$/),
        organizationId: undefined,
        expiresAt,
      },
      4,
      { resource: 'https://api.example.com/api/mcp' },
    )
  })

  it('names a token after its client, cut to 100 characters, or after nothing', () => {
    const at = new Date('2030-01-01T00:00:00Z')
    expect(mcpTokenName('Example Editor', at)).toBe(
      'MCP: Example Editor (2030-01-01T00:00:00.000Z)',
    )
    expect(mcpTokenName('x'.repeat(150), at)).toBe(
      `MCP: ${'x'.repeat(100)} (2030-01-01T00:00:00.000Z)`,
    )
    expect(mcpTokenName('  ', at)).toBe('MCP (2030-01-01T00:00:00.000Z)')
    expect(mcpTokenName(undefined, at)).toBe('MCP (2030-01-01T00:00:00.000Z)')
  })

  describe('client store', () => {
    it('creates and finds registrations', async () => {
      const record = { id: 'a'.repeat(32), clientName: 'Client', redirectUris: ['https://c/cb'] }
      await expect(host.clients.create(record)).resolves.toEqual(record)
      expect(data.mcpOAuthClient.create).toHaveBeenCalledWith({
        data: record,
        select: { id: true, clientName: true, redirectUris: true },
      })

      data.mcpOAuthClient.findUnique.mockResolvedValueOnce(record)
      await expect(host.clients.find(record.id)).resolves.toEqual(record)
      expect(data.mcpOAuthClient.findUnique).toHaveBeenCalledWith({
        where: { id: record.id },
        select: { id: true, clientName: true, redirectUris: true },
      })
    })

    it('records use', async () => {
      const usedAt = new Date('2026-01-01T00:00:00Z')
      await host.clients.touch('client-1', usedAt)
      expect(data.mcpOAuthClient.updateMany).toHaveBeenCalledWith({
        where: { id: 'client-1' },
        data: { lastUsedAt: usedAt },
      })
    })

    it('prunes never-used and idle registrations', async () => {
      const neverUsedCreatedBefore = new Date('2026-01-01T00:00:00Z')
      const lastUsedBefore = new Date('2025-12-01T00:00:00Z')
      await expect(host.clients.prune({ neverUsedCreatedBefore, lastUsedBefore })).resolves.toBe(2)
      expect(data.mcpOAuthClient.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { lastUsedAt: null, createdAt: { lt: neverUsedCreatedBefore } },
            { lastUsedAt: { lt: lastUsedBefore } },
          ],
        },
      })
    })
  })

  describe('code and consent stores', () => {
    it('keeps codes in McpOAuthCode, keyed by the code hash', async () => {
      const record = {
        userId: 'user-1',
        authGeneration: 1,
        organizationId: null,
        clientId: 'client-1',
        redirectUri: 'https://client.example.com/cb',
        codeChallenge: 'challenge',
        codeChallengeMethod: 'S256',
        scope: 'openid',
        resource: 'https://api.example.com/api/mcp',
        expiresAt: LATER,
      }
      await host.codes.create('hash-1', record)
      expect(data.mcpOAuthCode.create).toHaveBeenCalledWith({
        data: { ...record, codeHash: 'hash-1' },
      })

      data.mcpOAuthCode.delete.mockResolvedValueOnce(record)
      await expect(host.codes.take('hash-1', new Date())).resolves.toEqual(record)
      expect(data.mcpOAuthCode.delete).toHaveBeenCalledWith({
        where: { codeHash: 'hash-1' },
        select: expect.objectContaining({ userId: true, resource: true, expiresAt: true }),
      })
    })

    it('takes a row by deleting it, so a second (or concurrent) take gets nothing', async () => {
      data.mcpOAuthCode.delete.mockRejectedValueOnce(
        Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' }),
      )
      await expect(host.codes.take('hash-1', new Date())).resolves.toBeNull()

      data.mcpOAuthCode.delete.mockRejectedValueOnce(new Error('connection lost'))
      await expect(host.codes.take('hash-1', new Date())).rejects.toThrow('connection lost')
    })

    it('never returns an expired row, though taking it removes it', async () => {
      data.mcpOAuthPendingAuthorization.delete.mockResolvedValueOnce({ expiresAt: EARLIER })
      await expect(host.pending.take('hash-2', new Date())).resolves.toBeNull()

      data.mcpOAuthPendingAuthorization.findUnique.mockResolvedValueOnce({ expiresAt: EARLIER })
      await expect(host.pending.find('hash-2', new Date())).resolves.toBeNull()

      data.mcpOAuthPendingAuthorization.findUnique.mockResolvedValueOnce(null)
      await expect(host.pending.find('hash-2', new Date())).resolves.toBeNull()

      data.mcpOAuthPendingAuthorization.findUnique.mockResolvedValueOnce({
        expiresAt: LATER,
        csrfToken: 'csrf',
      })
      await expect(host.pending.find('hash-2', new Date())).resolves.toEqual({
        expiresAt: LATER,
        csrfToken: 'csrf',
      })
      expect(data.mcpOAuthPendingAuthorization.findUnique).toHaveBeenLastCalledWith({
        where: { idHash: 'hash-2' },
        select: expect.objectContaining({ csrfToken: true, sessionId: true, clientName: true }),
      })
    })

    it('prunes expired rows, then the oldest past the cap', async () => {
      const now = new Date()
      data.mcpOAuthPendingAuthorization.deleteMany
        .mockResolvedValueOnce({ count: 3 })
        .mockResolvedValueOnce({ count: 2 })
      data.mcpOAuthPendingAuthorization.findMany.mockResolvedValueOnce([
        { idHash: 'old-1' },
        { idHash: 'old-2' },
      ])

      await expect(host.pending.prune({ expiredBefore: now, keepNewest: 100 })).resolves.toBe(5)
      expect(data.mcpOAuthPendingAuthorization.deleteMany).toHaveBeenNthCalledWith(1, {
        where: { expiresAt: { lte: now } },
      })
      expect(data.mcpOAuthPendingAuthorization.findMany).toHaveBeenCalledWith({
        orderBy: [{ createdAt: 'desc' }, { idHash: 'desc' }],
        skip: 100,
        select: { idHash: true },
      })
      expect(data.mcpOAuthPendingAuthorization.deleteMany).toHaveBeenNthCalledWith(2, {
        where: { idHash: { in: ['old-1', 'old-2'] } },
      })

      data.mcpOAuthCode.deleteMany.mockResolvedValueOnce({ count: 1 })
      await expect(host.codes.prune({ expiredBefore: now, keepNewest: 100 })).resolves.toBe(1)
      expect(data.mcpOAuthCode.deleteMany).toHaveBeenCalledTimes(1)
    })

    it("drops the writing user's own oldest rows past its cap, by userId, before the global cap", async () => {
      const now = new Date()
      data.mcpOAuthCode.deleteMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 })
      data.mcpOAuthCode.findMany
        .mockResolvedValueOnce([{ codeHash: 'a-oldest' }])
        .mockResolvedValueOnce([])

      await expect(
        host.codes.prune({
          expiredBefore: now,
          keepNewest: 10_000,
          user: { userId: 'user-a', keepNewest: 20 },
        }),
      ).resolves.toBe(1)
      expect(data.mcpOAuthCode.findMany).toHaveBeenNthCalledWith(1, {
        where: { userId: 'user-a' },
        orderBy: [{ createdAt: 'desc' }, { codeHash: 'desc' }],
        skip: 20,
        select: { codeHash: true },
      })
      expect(data.mcpOAuthCode.deleteMany).toHaveBeenNthCalledWith(2, {
        where: { codeHash: { in: ['a-oldest'] } },
      })
      expect(data.mcpOAuthCode.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ skip: 10_000, where: undefined }),
      )

      data.mcpOAuthPendingAuthorization.findMany.mockResolvedValue([])
      await host.pending.prune({
        expiredBefore: now,
        keepNewest: 10_000,
        user: { userId: 'user-a', keepNewest: 20 },
      })
      expect(data.mcpOAuthPendingAuthorization.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-a' }, skip: 20 }),
      )
    })
  })

  it('reads the API and site URLs from config', () => {
    config.get.mockImplementation((key: string) =>
      key === 'apiUrl' ? 'https://api.example.com' : 'https://app.example.com',
    )
    expect(host.apiUrl()).toBe('https://api.example.com')
    expect(host.siteUrl()).toBe('https://app.example.com')
  })
})

describe('createMcpModuleOptions', () => {
  it('serves the template identity, its tools in order, and the template host', () => {
    const data = createData()
    const options = createMcpModuleOptions(
      data as any,
      { generateApiToken: jest.fn() } as any,
      { verify: jest.fn() } as any,
      { get: jest.fn() } as any,
    )

    expect(options.serverInfo).toBe(MCP_SERVER_INFO)
    expect(options.oauth).toBeInstanceOf(TemplateMcpHost)

    const registerTool = jest.fn()
    for (const registrar of options.tools) {
      registrar.register({ registerTool } as any, {
        userId: 'user-1',
        organizationId: 'org-1',
        isSuperAdmin: false,
      })
    }
    expect(registerTool.mock.calls.map(([name]) => name)).toEqual([
      'get_organization',
      'get_profile',
    ])
    expect(templateMcpTools(data as any)).toHaveLength(2)
  })

  it('reads the token lifetime from MCP_TOKEN_TTL_DAYS (mcp.tokenTtlDays) for each token', async () => {
    const ttls = [30, undefined]
    const get = jest.fn((key: string) => (key === 'mcp.tokenTtlDays' ? ttls.shift() : undefined))
    const options = createMcpModuleOptions(
      createData() as any,
      { generateApiToken: jest.fn() } as any,
      { verify: jest.fn() } as any,
      { get } as any,
    )
    const ttl = options.accessTokenTtlDays as () => number
    expect(ttl()).toBe(30)
    expect(ttl()).toBe(90)
    expect(get).toHaveBeenCalledWith('mcp.tokenTtlDays')
  })

  it('limits requests per user only when MCP_RATE_LIMIT_PER_MINUTE (mcp.rateLimitPerMinute) is set', () => {
    const optionsWith = (values: Record<string, unknown>) =>
      createMcpModuleOptions(
        createData() as any,
        { generateApiToken: jest.fn() } as any,
        { verify: jest.fn() } as any,
        { get: (key: string) => values[key] } as any,
      )
    expect(optionsWith({}).rateLimitPerMinute).toBeUndefined()
    expect(optionsWith({ 'mcp.rateLimitPerMinute': 120 }).rateLimitPerMinute).toBe(120)
    expect(optionsWith({}).maxBodyBytes).toBeUndefined()
  })
})
