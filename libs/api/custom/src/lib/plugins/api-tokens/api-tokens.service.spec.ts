import { Test, TestingModule } from '@nestjs/testing'
import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { ApiTokensService } from './api-tokens.service'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { SecurityEventsService } from '../security/security-events.service'
import { GenerateApiTokenInput, RotateApiTokenInput } from './dto'
import { createHash } from 'node:crypto'
describe('ApiTokensService', () => {
  // The token owner's row, as validateApiToken loads it with the token.
  const currentOwner = { authGeneration: 0, isActive: true }
  let service: ApiTokensService
  let mockData: any
  let mockSecurityEvents: jest.Mocked<SecurityEventsService>
  beforeEach(async () => {
    mockData = {
      apiToken: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      organizationMember: {
        findFirst: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ authGeneration: 0 }),
      },
    }
    mockSecurityEvents = {
      logEvent: jest.fn().mockResolvedValue(undefined),
    } as any
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiTokensService,
        {
          provide: ApiCoreDataAccessService,
          useValue: mockData,
        },
        {
          provide: SecurityEventsService,
          useValue: mockSecurityEvents,
        },
      ],
    }).compile()
    service = module.get<ApiTokensService>(ApiTokensService)
  })
  describe('Token Generation', () => {
    it('binds a token to a resource when asked, and records it', async () => {
      mockData.apiToken.create.mockResolvedValue({ id: 'token-123' } as any)

      await service.generateApiToken('user-123', { name: 'MCP' } as GenerateApiTokenInput, 0, {
        resource: 'https://api.example.com/api/mcp',
      })

      expect(mockData.apiToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ resource: 'https://api.example.com/api/mcp' }),
        }),
      )
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith(
        'user-123',
        'API_TOKEN_CREATED',
        expect.objectContaining({
          metadata: expect.objectContaining({ resource: 'https://api.example.com/api/mcp' }),
        }),
      )
    })
    it('should generate an API token successfully', async () => {
      const userId = 'user-123'
      const input: GenerateApiTokenInput = {
        name: 'Production API Token',
        expiresAt: new Date('2025-12-31'),
      }
      const mockApiToken = {
        id: 'token-123',
        name: 'Production API Token',
        tokenHash: 'hashed-token',
        userId,
        expiresAt: input.expiresAt,
        lastUsedAt: null,
        revoked: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      mockData.apiToken.create.mockResolvedValue(mockApiToken as any)
      const result = await service.generateApiToken(userId, input)
      expect(result.token).toBeDefined()
      expect(result.token).toHaveLength(64) // 32 bytes = 64 hex chars
      expect(result.apiToken).toEqual(mockApiToken)
      expect(mockData.apiToken.create).toHaveBeenCalledWith({
        data: {
          name: 'Production API Token',
          tokenHash: expect.any(String),
          userId,
          authGeneration: 0,
          expiresAt: input.expiresAt,
          organizationId: undefined,
          resource: null,
          scopes: [],
          lastUsedAt: null,
          revoked: false,
        },
      })
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith(userId, 'API_TOKEN_CREATED', {
        metadata: {
          tokenId: 'token-123',
          tokenName: 'Production API Token',
          organizationId: null,
          resource: null,
        },
      })
    })
    it('should verify organization membership before generating an org-scoped token', async () => {
      const userId = 'user-123'
      const input: GenerateApiTokenInput = {
        name: 'MCP Token',
        organizationId: 'org-123',
      }
      const mockApiToken = {
        id: 'token-123',
        name: 'MCP Token',
        tokenHash: 'hashed-token',
        userId,
        organizationId: 'org-123',
        lastUsedAt: null,
        revoked: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      mockData.organizationMember.findFirst.mockResolvedValue({ id: 'member-123' })
      mockData.apiToken.create.mockResolvedValue(mockApiToken as any)

      const result = await service.generateApiToken(userId, input)

      expect(result.apiToken).toEqual(mockApiToken)
      expect(mockData.organizationMember.findFirst).toHaveBeenCalledWith({
        where: { userId, organizationId: 'org-123' },
        select: { id: true },
      })
      expect(mockData.apiToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ organizationId: 'org-123' }),
        }),
      )
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith(userId, 'API_TOKEN_CREATED', {
        metadata: {
          tokenId: 'token-123',
          tokenName: 'MCP Token',
          organizationId: 'org-123',
          resource: null,
        },
      })
    })
    it('should reject org-scoped token generation for non-members', async () => {
      mockData.organizationMember.findFirst.mockResolvedValue(null)

      await expect(
        service.generateApiToken('user-123', {
          name: 'MCP Token',
          organizationId: 'org-123',
        }),
      ).rejects.toThrow(ForbiddenException)

      expect(mockData.apiToken.create).not.toHaveBeenCalled()
    })
    it('should generate unique tokens each time', async () => {
      const userId = 'user-123'
      const input: GenerateApiTokenInput = {
        name: 'Test Token',
      }
      mockData.apiToken.create.mockResolvedValue({
        id: 'token-1',
        tokenHash: 'hash-1',
      } as any)
      const result1 = await service.generateApiToken(userId, input)
      mockData.apiToken.create.mockResolvedValue({
        id: 'token-2',
        tokenHash: 'hash-2',
      } as any)
      const result2 = await service.generateApiToken(userId, input)
      expect(result1.token).not.toEqual(result2.token)
    })
    it('should hash token before storing', async () => {
      const userId = 'user-123'
      const input: GenerateApiTokenInput = {
        name: 'Test Token',
      }
      mockData.apiToken.create.mockResolvedValue({
        id: 'token-123',
        tokenHash: 'stored-hash',
      } as any)
      const result = await service.generateApiToken(userId, input)
      // tokenHash carries @graphqlOmit, so it is not in the GraphQL schema and cannot be queried.
      // The stored value is still asserted here, since that is the property that matters.
      // Verify that create was called with a hash, not the plaintext token
      const createCall = mockData.apiToken.create.mock.calls[0][0]
      expect(createCall.data.tokenHash).not.toEqual(result.token)
      expect(createCall.data.tokenHash).toHaveLength(64) // SHA-256 produces 64 hex chars
    })
  })
  describe('List Tokens', () => {
    it('should list all tokens for a user', async () => {
      const userId = 'user-123'
      const mockTokens = [
        {
          id: 'token-1',
          name: 'Token 1',
          userId,
          revoked: false,
          createdAt: new Date(),
        },
        {
          id: 'token-2',
          name: 'Token 2',
          userId,
          revoked: false,
          createdAt: new Date(),
        },
      ]
      mockData.apiToken.findMany.mockResolvedValue(mockTokens as any)
      const result = await service.listApiTokens(userId)
      expect(result).toEqual(mockTokens)
      expect(mockData.apiToken.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      })
    })
    it('should return empty array when user has no tokens', async () => {
      mockData.apiToken.findMany.mockResolvedValue([])
      const result = await service.listApiTokens('user-123')
      expect(result).toEqual([])
    })
  })
  describe('Token Revocation', () => {
    it('should revoke a token successfully', async () => {
      const userId = 'user-123'
      const tokenId = 'token-123'
      const mockToken = {
        id: tokenId,
        name: 'Test Token',
        userId,
        revoked: false,
      }
      const revokedToken = {
        ...mockToken,
        revoked: true,
      }
      mockData.apiToken.findUnique.mockResolvedValue(mockToken as any)
      mockData.apiToken.update.mockResolvedValue(revokedToken as any)
      const result = await service.revokeApiToken(userId, tokenId)
      expect(result.revoked).toBe(true)
      expect(mockData.apiToken.update).toHaveBeenCalledWith({
        where: { id: tokenId },
        data: { revoked: true },
      })
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith(userId, 'API_TOKEN_REVOKED', {
        metadata: { tokenId, tokenName: 'Test Token' },
      })
    })
    it('should throw error when revoking token that does not belong to user', async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'token-123',
        userId: 'different-user',
        revoked: false,
      } as any)
      await expect(service.revokeApiToken('user-123', 'token-123')).rejects.toThrow(
        BadRequestException,
      )
      await expect(service.revokeApiToken('user-123', 'token-123')).rejects.toThrow(
        'API token not found',
      )
    })
    it('should throw error when revoking non-existent token', async () => {
      mockData.apiToken.findUnique.mockResolvedValue(null)
      await expect(service.revokeApiToken('user-123', 'non-existent')).rejects.toThrow(
        BadRequestException,
      )
    })
    it('should throw error when revoking already revoked token', async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'token-123',
        userId: 'user-123',
        revoked: true,
      } as any)
      await expect(service.revokeApiToken('user-123', 'token-123')).rejects.toThrow(
        BadRequestException,
      )
      await expect(service.revokeApiToken('user-123', 'token-123')).rejects.toThrow(
        'already revoked',
      )
    })
  })
  describe('Token Rotation', () => {
    it('keeps the resource binding of the token it replaces', async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'old-token-123',
        name: 'MCP',
        userId: 'user-123',
        expiresAt: null,
        organizationId: null,
        resource: 'https://api.example.com/api/mcp',
      } as any)
      mockData.apiToken.create.mockResolvedValue({ id: 'new-token-456' } as any)
      mockData.apiToken.update.mockResolvedValue({} as any)

      await service.rotateApiToken(
        'user-123',
        { tokenId: 'old-token-123' } as RotateApiTokenInput,
        0,
      )

      expect(mockData.apiToken.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ resource: 'https://api.example.com/api/mcp' }),
        }),
      )
    })
    it('should rotate token and revoke old one by default', async () => {
      const userId = 'user-123'
      const input: RotateApiTokenInput = {
        tokenId: 'old-token-123',
      }
      const oldToken = {
        id: 'old-token-123',
        name: 'Production Token',
        userId,
        tokenHash: 'old-hash',
        expiresAt: new Date('2025-12-31'),
        organizationId: 'org-123',
        revoked: false,
      }
      const newToken = {
        id: 'new-token-456',
        name: 'Production Token',
        userId,
        tokenHash: 'new-hash',
        expiresAt: oldToken.expiresAt,
        organizationId: oldToken.organizationId,
        revoked: false,
      }
      mockData.apiToken.findUnique.mockResolvedValue(oldToken as any)
      mockData.apiToken.create.mockResolvedValue(newToken as any)
      mockData.apiToken.update.mockResolvedValue({ ...oldToken, revoked: true } as any)
      const result = await service.rotateApiToken(userId, input)
      expect(result.token).toBeDefined()
      expect(result.token).toHaveLength(64)
      expect(result.apiToken.id).toBe('new-token-456')
      expect(mockData.apiToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-123',
        }),
      })
      // Old token should be revoked
      expect(mockData.apiToken.update).toHaveBeenCalledWith({
        where: { id: 'old-token-123' },
        data: { revoked: true },
      })
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith(userId, 'API_TOKEN_ROTATED', {
        metadata: {
          oldTokenId: 'old-token-123',
          newTokenId: 'new-token-456',
          tokenName: 'Production Token',
          organizationId: 'org-123',
          keepOldTokenActive: undefined,
        },
      })
    })
    it('should keep old token active when requested', async () => {
      const userId = 'user-123'
      const input: RotateApiTokenInput = {
        tokenId: 'old-token-123',
        keepOldTokenActive: true,
      }
      const oldToken = {
        id: 'old-token-123',
        name: 'Production Token',
        userId,
        revoked: false,
      }
      mockData.apiToken.findUnique.mockResolvedValue(oldToken as any)
      mockData.apiToken.create.mockResolvedValue({
        id: 'new-token-456',
        name: 'Production Token',
      } as any)
      await service.rotateApiToken(userId, input)
      // Old token should NOT be revoked
      expect(mockData.apiToken.update).not.toHaveBeenCalled()
    })
    it('should throw error when rotating token that does not belong to user', async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'token-123',
        userId: 'different-user',
      } as any)
      await expect(service.rotateApiToken('user-123', { tokenId: 'token-123' })).rejects.toThrow(
        BadRequestException,
      )
    })
    it('should throw error when rotating non-existent token', async () => {
      mockData.apiToken.findUnique.mockResolvedValue(null)
      await expect(service.rotateApiToken('user-123', { tokenId: 'non-existent' })).rejects.toThrow(
        BadRequestException,
      )
    })
  })
  describe('Token Validation', () => {
    it('returns the resource a token is bound to', async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        user: { authGeneration: 0, isActive: true },
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        organizationId: null,
        resource: 'https://api.example.com/api/mcp',
        revoked: false,
        expiresAt: null,
      } as any)
      mockData.apiToken.update.mockResolvedValue({} as any)

      await expect(service.validateApiToken('a'.repeat(64))).resolves.toEqual({
        userId: 'user-123',
        tokenId: 'token-123',
        organizationId: null,
        resource: 'https://api.example.com/api/mcp',
        scopes: [],
      })
    })
    it("records the issuing request's auth generation on a new token", async () => {
      mockData.apiToken.create.mockResolvedValue({ id: 'token-1' })

      await service.generateApiToken('user-123', { name: 'CLI' }, 4)

      expect(mockData.apiToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ userId: 'user-123', authGeneration: 4 }),
      })
      // Taken from the caller, not re-read.
      expect(mockData.user.findUnique).not.toHaveBeenCalled()
    })
    it("refuses a token issued under an earlier generation than its owner's", async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        id: 'token-123',
        userId: 'user-123',
        authGeneration: 0,
        organizationId: null,
        revoked: false,
        expiresAt: null,
        user: { authGeneration: 1, isActive: true },
      })

      await expect(service.validateApiToken('a'.repeat(64))).resolves.toBeNull()
      expect(mockData.apiToken.update).not.toHaveBeenCalled()
    })
    it('refuses a token whose owner is inactive', async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        id: 'token-123',
        userId: 'user-123',
        authGeneration: 0,
        organizationId: null,
        revoked: false,
        expiresAt: null,
        user: { authGeneration: 0, isActive: false },
      })

      await expect(service.validateApiToken('a'.repeat(64))).resolves.toBeNull()
    })
    it('should validate a valid token', async () => {
      const plainToken = 'a'.repeat(64) // 64 hex chars
      const tokenHash = createHash('sha256').update(plainToken).digest('hex')
      const mockApiToken = {
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        tokenHash,
        revoked: false,
        expiresAt: new Date('2099-12-31'), // Future date
      }
      mockData.apiToken.findFirst.mockResolvedValue(mockApiToken as any)
      mockData.apiToken.update.mockResolvedValue({} as any)
      const result = await service.validateApiToken(plainToken)
      expect(result).toEqual({
        userId: 'user-123',
        tokenId: 'token-123',
        organizationId: null,
        resource: null,
        scopes: [],
      })
      expect(mockData.apiToken.findFirst).toHaveBeenCalledWith({
        where: {
          tokenHash,
          revoked: false,
        },
        include: { user: { select: { authGeneration: true, isActive: true } } },
      })
    })
    it('should return null for invalid token', async () => {
      mockData.apiToken.findFirst.mockResolvedValue(null)
      const result = await service.validateApiToken('invalid-token')
      expect(result).toBeNull()
    })
    it('should validate current membership for an organization-scoped token', async () => {
      const plainToken = 'a'.repeat(64)
      mockData.apiToken.findFirst.mockResolvedValue({
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        organizationId: 'org-123',
        revoked: false,
        expiresAt: null,
      } as any)
      mockData.organizationMember.findFirst.mockResolvedValue({ id: 'membership-123' })
      mockData.apiToken.update.mockResolvedValue({} as any)

      await expect(service.validateApiToken(plainToken)).resolves.toEqual({
        userId: 'user-123',
        tokenId: 'token-123',
        organizationId: 'org-123',
        resource: null,
        scopes: [],
      })
      expect(mockData.organizationMember.findFirst).toHaveBeenCalledWith({
        where: { userId: 'user-123', organizationId: 'org-123' },
        select: { id: true },
      })
    })
    it('should reject an organization-scoped token after membership is removed', async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        organizationId: 'org-123',
        revoked: false,
        expiresAt: null,
      } as any)
      mockData.organizationMember.findFirst.mockResolvedValue(null)

      await expect(service.validateApiToken('a'.repeat(64))).resolves.toBeNull()
      expect(mockData.apiToken.update).not.toHaveBeenCalled()
    })
    it('should return null for expired token', async () => {
      const plainToken = 'a'.repeat(64)
      const tokenHash = createHash('sha256').update(plainToken).digest('hex')
      const mockApiToken = {
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        tokenHash,
        revoked: false,
        expiresAt: new Date('2020-01-01'), // Past date
      }
      mockData.apiToken.findFirst.mockResolvedValue(mockApiToken as any)
      const result = await service.validateApiToken(plainToken)
      expect(result).toBeNull()
    })
    it('should return null for revoked token', async () => {
      const plainToken = 'a'.repeat(64)
      // findFirst should return null because we filter by revoked: false
      mockData.apiToken.findFirst.mockResolvedValue(null)
      const result = await service.validateApiToken(plainToken)
      expect(result).toBeNull()
    })
    it('should validate token without expiration', async () => {
      const plainToken = 'a'.repeat(64)
      const tokenHash = createHash('sha256').update(plainToken).digest('hex')
      const mockApiToken = {
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        tokenHash,
        revoked: false,
        expiresAt: null, // No expiration
      }
      mockData.apiToken.findFirst.mockResolvedValue(mockApiToken as any)
      mockData.apiToken.update.mockResolvedValue({} as any)
      const result = await service.validateApiToken(plainToken)
      expect(result).toEqual({
        userId: 'user-123',
        tokenId: 'token-123',
        organizationId: null,
        resource: null,
        scopes: [],
      })
    })
    // A valid token can still be refused by the caller (one bound to a resource, presented
    // anywhere else), so validation alone must not mark it used; the caller records use.
    it('does not record use when validating a token', async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        organizationId: null,
        resource: 'https://api.example.com/api/mcp',
        revoked: false,
        expiresAt: null,
      } as any)

      await expect(service.validateApiToken('a'.repeat(64))).resolves.not.toBeNull()
      await new Promise(resolve => setImmediate(resolve))
      expect(mockData.apiToken.update).not.toHaveBeenCalled()
    })
    it('records use of an accepted token', () => {
      mockData.apiToken.update.mockResolvedValue({} as any)

      service.recordTokenUse('token-123')

      expect(mockData.apiToken.update).toHaveBeenCalledWith({
        where: { id: 'token-123' },
        data: { lastUsedAt: expect.any(Date) },
      })
    })
    it('should handle lastUsedAt update failure gracefully', async () => {
      mockData.apiToken.update.mockRejectedValue(new Error('Database error'))
      const logError = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined)

      expect(() => service.recordTokenUse('token-123')).not.toThrow()
      await new Promise(resolve => setImmediate(resolve))

      expect(logError).toHaveBeenCalledWith(
        'Failed to update lastUsedAt for token token-123',
        expect.any(Error),
      )
    })
  })
  describe('Token Hashing', () => {
    it('should produce consistent hashes for same input', async () => {
      const userId = 'user-123'
      const input: GenerateApiTokenInput = {
        name: 'Test Token',
      }
      let firstHash: string
      mockData.apiToken.create.mockImplementation((args: any) => {
        firstHash = args.data.tokenHash
        return Promise.resolve({ id: 'token-1', tokenHash: firstHash })
      })
      await service.generateApiToken(userId, input)
      let secondHash: string
      mockData.apiToken.create.mockImplementation((args: any) => {
        secondHash = args.data.tokenHash
        return Promise.resolve({ id: 'token-2', tokenHash: secondHash })
      })
      await service.generateApiToken(userId, input)
      // Different tokens should produce different hashes
      expect(firstHash!).not.toEqual(secondHash!)
    })
    it('should use SHA-256 for hashing', async () => {
      const testToken = 'test-token-value'
      const expectedHash = createHash('sha256').update(testToken).digest('hex')
      mockData.apiToken.findFirst.mockResolvedValue({
        user: currentOwner,
        authGeneration: 0,
        id: 'token-123',
        userId: 'user-123',
        tokenHash: expectedHash,
        revoked: false,
      })
      mockData.apiToken.update.mockResolvedValue({})
      const result = await service.validateApiToken(testToken)
      expect(result).toBeDefined()
      expect(result!.tokenId).toBe('token-123')
    })
  })
  describe('Admin data tokens (MCP superadmin data tools)', () => {
    const MCP = 'https://api.example.com/api/mcp'
    const superadmin = { isSuperAdmin: true, isActive: true, authGeneration: 4 }

    beforeEach(() => {
      mockData.user.findUnique.mockResolvedValue(superadmin)
      mockData.apiToken.create.mockImplementation(async ({ data }: any) => ({
        id: 'admin-token',
        ...data,
      }))
    })

    it('mints a read-only token: admin:data, user-wide, bound to the MCP endpoint, 30 days', async () => {
      const before = Date.now()
      const result = await service.mintAdminDataToken('user-1', { name: 'Claude' }, 3, MCP)

      expect(result.token).toMatch(/^[a-f0-9]{64}$/)
      const { data } = mockData.apiToken.create.mock.calls[0][0]
      expect(data).toMatchObject({
        name: 'Claude',
        userId: 'user-1',
        authGeneration: 3,
        organizationId: null,
        resource: MCP,
        scopes: ['admin:data'],
        revoked: false,
      })
      expect(data.tokenHash).toBe(createHash('sha256').update(result.token).digest('hex'))
      const days = (data.expiresAt.getTime() - before) / 86_400_000
      expect(days).toBeGreaterThan(29.99)
      expect(days).toBeLessThan(30.01)
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith('user-1', 'API_TOKEN_CREATED', {
        metadata: expect.objectContaining({
          tokenId: 'admin-token',
          scopes: ['admin:data'],
          resource: MCP,
        }),
      })
    })

    it('adds admin:data:write when asked, and clamps the lifetime to 1..90 days', async () => {
      await service.mintAdminDataToken(
        'user-1',
        { name: 'w', write: true, expiresInDays: 365 },
        3,
        MCP,
      )
      await service.mintAdminDataToken('user-1', { name: 'r', expiresInDays: 0 }, undefined, MCP)
      const [first, second] = mockData.apiToken.create.mock.calls.map((call: any) => call[0].data)

      expect(first.scopes).toEqual(['admin:data', 'admin:data:write'])
      expect(Math.round((first.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(90)
      expect(Math.round((second.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(1)
      // No generation from the request: the owner's current one.
      expect(second.authGeneration).toBe(4)
    })

    it.each([
      ['a user who is not a superadmin', { isSuperAdmin: false, isActive: true }],
      ['a deactivated superadmin', { isSuperAdmin: true, isActive: false }],
      ['a missing user', null],
    ])('refuses %s', async (_label, owner) => {
      mockData.user.findUnique.mockResolvedValue(owner)
      await expect(service.mintAdminDataToken('user-1', { name: 'x' }, 0, MCP)).rejects.toThrow(
        ForbiddenException,
      )
      expect(mockData.apiToken.create).not.toHaveBeenCalled()
    })

    it('refuses a blank name or no MCP endpoint', async () => {
      await expect(service.mintAdminDataToken('user-1', { name: '  ' }, 0, MCP)).rejects.toThrow(
        BadRequestException,
      )
      await expect(service.mintAdminDataToken('user-1', { name: 'x' }, 0, '')).rejects.toThrow(
        BadRequestException,
      )
    })

    it('never rotates a scoped token', async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'admin-token',
        userId: 'user-1',
        name: 'Claude',
        scopes: ['admin:data'],
        resource: MCP,
      })
      await expect(
        service.rotateApiToken('user-1', { tokenId: 'admin-token' } as RotateApiTokenInput),
      ).rejects.toThrow(/cannot be rotated/)
      expect(mockData.apiToken.create).not.toHaveBeenCalled()
    })

    it('a token a user generates carries no scopes', async () => {
      await service.generateApiToken('user-1', { name: 'CLI' } as GenerateApiTokenInput, 0)
      expect(mockData.apiToken.create.mock.calls[0][0].data.scopes).toEqual([])
    })

    it('validateApiToken returns the scopes', async () => {
      mockData.apiToken.findFirst.mockResolvedValue({
        id: 'admin-token',
        userId: 'user-1',
        authGeneration: 0,
        organizationId: null,
        resource: MCP,
        scopes: ['admin:data'],
        expiresAt: null,
        user: currentOwner,
      })
      await expect(service.validateApiToken('a'.repeat(64))).resolves.toMatchObject({
        scopes: ['admin:data'],
      })
    })
  })
  describe('adminRevokeApiToken', () => {
    it("revokes any user's token and records it as the owner's event, naming the admin", async () => {
      mockData.apiToken.findUnique.mockResolvedValue({
        id: 'token-9',
        userId: 'user-2',
        name: 'CI',
        revoked: false,
      })
      mockData.apiToken.update.mockResolvedValue({ id: 'token-9', revoked: true })

      await expect(service.adminRevokeApiToken('admin-1', 'token-9')).resolves.toMatchObject({
        revoked: true,
      })
      expect(mockData.apiToken.update).toHaveBeenCalledWith({
        where: { id: 'token-9' },
        data: { revoked: true },
      })
      expect(mockSecurityEvents.logEvent).toHaveBeenCalledWith('user-2', 'API_TOKEN_REVOKED', {
        metadata: { tokenId: 'token-9', tokenName: 'CI', revokedBy: 'admin-1' },
      })
    })

    it('refuses an unknown or already revoked token, writing nothing', async () => {
      mockData.apiToken.findUnique.mockResolvedValueOnce(null)
      await expect(service.adminRevokeApiToken('admin-1', 'nope')).rejects.toThrow(/not found/)
      mockData.apiToken.findUnique.mockResolvedValueOnce({ id: 't', userId: 'u', revoked: true })
      await expect(service.adminRevokeApiToken('admin-1', 't')).rejects.toThrow(/already revoked/)
      expect(mockData.apiToken.update).not.toHaveBeenCalled()
    })
  })
})
