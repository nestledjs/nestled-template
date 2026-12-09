import { Test, TestingModule } from '@nestjs/testing'
import {
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { OAuthService } from './oauth.service'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { OAuthProvider } from './dto'
// Mock the ESM modules that cause Jest issues
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: jest.fn(),
  })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({
    createToken: jest.fn(),
  })),
}))

/**
 * A provider that refuses the token is a 403 `OAUTH_PROVIDER_REJECTED`. A 401 would be read as a
 * dead session: `linkOAuthAccount` runs signed in, and the web logs the user out on a 401.
 */
async function expectProviderRejected(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (rejection: unknown) => rejection,
  )
  expect(error).toBeInstanceOf(ForbiddenException)
  expect(error).not.toBeInstanceOf(UnauthorizedException)
  expect((error as ForbiddenException).getStatus()).toBe(403)
  expect((error as ForbiddenException).getResponse()).toMatchObject({
    code: 'OAUTH_PROVIDER_REJECTED',
  })
}

describe('OAuthService', () => {
  let service: OAuthService
  let mockData: any
  let mockConfigService: jest.Mocked<ConfigService>
  beforeEach(async () => {
    mockData = {
      oAuthAccount: {
        findUnique: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (run: (tx: unknown) => unknown) => run(mockData)),
      // The address lookup of a provider sign-in: no account holds the address unless a spec says so.
      email: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      role: {
        findFirst: jest.fn(),
      },
      organizationMember: {
        create: jest.fn(),
      },
    }
    mockConfigService = {
      get: jest.fn((key: string) => {
        const config: Record<string, string> = {
          'oauth.google.clientId': 'google-client-id',
          'oauth.google.clientSecret': 'google-client-secret',
          'oauth.github.clientId': 'github-client-id',
          'oauth.github.clientSecret': 'github-client-secret',
        }
        return config[key]
      }),
    } as any
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OAuthService,
        {
          provide: ApiCoreDataAccessService,
          useValue: mockData,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
      ],
    }).compile()
    service = module.get<OAuthService>(OAuthService)
  })
  describe('Provider Initialization', () => {
    it('should initialize with Google and GitHub providers', () => {
      expect(service).toBeDefined()
      expect(mockConfigService.get).toHaveBeenCalledWith('oauth.google.clientId')
      expect(mockConfigService.get).toHaveBeenCalledWith('oauth.google.clientSecret')
      expect(mockConfigService.get).toHaveBeenCalledWith('oauth.github.clientId')
      expect(mockConfigService.get).toHaveBeenCalledWith('oauth.github.clientSecret')
    })
    it('should throw BadRequestException when Google is not configured', async () => {
      // Create a new service instance without Google config
      mockConfigService.get.mockReturnValue(undefined)
      const moduleWithoutGoogle: TestingModule = await Test.createTestingModule({
        providers: [
          OAuthService,
          {
            provide: ApiCoreDataAccessService,
            useValue: mockData,
          },
          {
            provide: ConfigService,
            useValue: mockConfigService,
          },
        ],
      }).compile()
      const serviceWithoutGoogle = moduleWithoutGoogle.get<OAuthService>(OAuthService)
      await expect(serviceWithoutGoogle.verifyGoogleToken('token')).rejects.toThrow(
        BadRequestException,
      )
      await expect(serviceWithoutGoogle.verifyGoogleToken('token')).rejects.toThrow(
        'Google OAuth is not configured',
      )
    })
    it('should throw BadRequestException when GitHub is not configured', async () => {
      // Create a new service instance without GitHub config
      mockConfigService.get.mockReturnValue(undefined)
      const moduleWithoutGitHub: TestingModule = await Test.createTestingModule({
        providers: [
          OAuthService,
          {
            provide: ApiCoreDataAccessService,
            useValue: mockData,
          },
          {
            provide: ConfigService,
            useValue: mockConfigService,
          },
        ],
      }).compile()
      const serviceWithoutGitHub = moduleWithoutGitHub.get<OAuthService>(OAuthService)
      await expect(serviceWithoutGitHub.verifyGitHubCode('code')).rejects.toThrow(
        BadRequestException,
      )
      await expect(serviceWithoutGitHub.verifyGitHubCode('code')).rejects.toThrow(
        'GitHub OAuth is not configured',
      )
    })
  })
  describe('OAuth helper methods', () => {
    it('generates a Google authorization URL with the callback redirect URI', () => {
      const generateAuthUrl = jest.fn().mockReturnValue('https://accounts.google.com/oauth')
      ;(service as any).googleClient = { generateAuthUrl }

      const result = service.generateGoogleAuthorizationUrl(
        'https://api.example.com/api/auth/google/callback',
      )

      expect(result).toBe('https://accounts.google.com/oauth')
      expect(generateAuthUrl).toHaveBeenCalledWith({
        access_type: 'offline',
        scope: ['openid', 'email', 'profile'],
        redirect_uri: 'https://api.example.com/api/auth/google/callback',
      })
    })

    it('puts the state and nonce of the sign-in in the Google authorization URL', () => {
      const generateAuthUrl = jest.fn().mockReturnValue('https://accounts.google.com/oauth')
      ;(service as any).googleClient = { generateAuthUrl }

      service.generateGoogleAuthorizationUrl('https://api.example.com/api/auth/google/callback', {
        state: 'state-1',
        nonce: 'nonce-1',
      })

      expect(generateAuthUrl).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'state-1', nonce: 'nonce-1' }),
      )
    })

    it('builds the GitHub authorization URL with the state, every value encoded', () => {
      ;(service as any).githubApp = {}
      const url = new URL(
        service.generateGitHubAuthorizationUrl(
          'https://api.example.com/api/auth/github/callback?x=1&y=2',
          'state&scope=repo',
        ),
      )

      expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize')
      expect(url.searchParams.get('client_id')).toBe('github-client-id')
      expect(url.searchParams.get('redirect_uri')).toBe(
        'https://api.example.com/api/auth/github/callback?x=1&y=2',
      )
      expect(url.searchParams.get('state')).toBe('state&scope=repo')
      // A hostile state cannot widen the scope.
      expect(url.searchParams.getAll('scope')).toEqual(['user:email'])
    })

    it('rejects GitHub authorization URLs when GitHub OAuth is not configured', () => {
      ;(service as any).githubApp = null

      expect(() =>
        service.generateGitHubAuthorizationUrl('https://api.example.com/callback', 'state-1'),
      ).toThrow(BadRequestException)
    })

    it('rejects Google authorization URLs when Google OAuth is not configured', () => {
      ;(service as any).googleClient = null

      expect(() =>
        service.generateGoogleAuthorizationUrl('https://api.example.com/callback'),
      ).toThrow(BadRequestException)
    })

    it('exchanges a Google code for an ID token', async () => {
      const getToken = jest.fn().mockResolvedValue({ tokens: { id_token: 'google-id-token' } })
      ;(service as any).googleClient = { getToken }

      await expect(service.exchangeGoogleCodeForIdToken('oauth-code')).resolves.toBe(
        'google-id-token',
      )
      expect(getToken).toHaveBeenCalledWith('oauth-code')
    })

    it('rejects Google code exchange when no ID token is returned', async () => {
      ;(service as any).googleClient = { getToken: jest.fn().mockResolvedValue({ tokens: {} }) }

      await expect(service.exchangeGoogleCodeForIdToken('oauth-code')).rejects.toThrow(
        'No ID token received from Google',
      )
    })

    it('reports whether GitHub OAuth is configured', () => {
      ;(service as any).githubApp = null
      expect(service.isGitHubConfigured()).toBe(false)
      ;(service as any).githubApp = { createToken: jest.fn() }
      expect(service.isGitHubConfigured()).toBe(true)
    })
  })
  describe('Link OAuth Account', () => {
    it('should link Google account to existing user', async () => {
      const userId = 'user-123'
      const token = 'google-token'
      // Mock no existing OAuth account
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.oAuthAccount.create.mockResolvedValue({
        id: 'oauth-123',
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        userId,
      })
      // Mock Google token verification by spying on the method
      jest.spyOn(service, 'verifyGoogleToken').mockResolvedValue({
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'Test User',
      })
      await service.linkOAuthAccount(userId, OAuthProvider.GOOGLE, token)
      expect(service.verifyGoogleToken).toHaveBeenCalledWith(token)
      expect(mockData.oAuthAccount.findUnique).toHaveBeenCalledWith({
        where: {
          provider_providerUserId: {
            provider: OAuthProvider.GOOGLE,
            providerUserId: 'google-user-id',
          },
        },
      })
      expect(mockData.oAuthAccount.create).toHaveBeenCalledWith({
        data: {
          provider: OAuthProvider.GOOGLE,
          providerUserId: 'google-user-id',
          userId,
        },
      })
    })
    it('should link GitHub account to existing user', async () => {
      const userId = 'user-123'
      const code = 'github-code'
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.oAuthAccount.create.mockResolvedValue({
        id: 'oauth-456',
        emailVerified: true,
        provider: OAuthProvider.GITHUB,
        providerUserId: 'github-user-id',
        userId,
      })
      // Mock GitHub code verification
      jest.spyOn(service, 'verifyGitHubCode').mockResolvedValue({
        emailVerified: true,
        provider: OAuthProvider.GITHUB,
        providerUserId: 'github-user-id',
        email: 'user@example.com',
        name: 'Test User',
      })
      await service.linkOAuthAccount(userId, OAuthProvider.GITHUB, code)
      expect(service.verifyGitHubCode).toHaveBeenCalledWith(code)
      expect(mockData.oAuthAccount.create).toHaveBeenCalled()
    })
    describe('for a request confirmed at a known auth generation', () => {
      beforeEach(() => {
        mockData.oAuthAccount.findUnique.mockResolvedValue(null)
        mockData.oAuthAccount.create.mockResolvedValue({ id: 'oauth-1' })
        jest.spyOn(service, 'verifyGoogleToken').mockResolvedValue({
          emailVerified: true,
          provider: OAuthProvider.GOOGLE,
          providerUserId: 'google-user-id',
          email: 'user@example.com',
        })
      })

      it('links only while the account is still at that generation, taking the User row first', async () => {
        await service.linkOAuthAccount('user-123', OAuthProvider.GOOGLE, 'google-token', 4)

        expect(mockData.user.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'user-123', authGeneration: 4 } }),
        )
        expect(mockData.user.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          mockData.oAuthAccount.create.mock.invocationCallOrder[0],
        )
      })

      it('links nothing once the generation has moved on: the account changed hands in between', async () => {
        mockData.user.updateMany.mockResolvedValue({ count: 0 })

        await expect(
          service.linkOAuthAccount('user-123', OAuthProvider.GOOGLE, 'google-token', 4),
        ).rejects.toThrow('Your session is no longer valid. Please sign in again.')
        expect(mockData.oAuthAccount.create).not.toHaveBeenCalled()
      })
    })

    it('should throw ConflictException when OAuth account is already linked to same user', async () => {
      const userId = 'user-123'
      const token = 'google-token'
      mockData.oAuthAccount.findUnique.mockResolvedValue({
        id: 'oauth-123',
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        userId: 'user-123', // Same user
      })
      jest.spyOn(service, 'verifyGoogleToken').mockResolvedValue({
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
      })
      await expect(service.linkOAuthAccount(userId, OAuthProvider.GOOGLE, token)).rejects.toThrow(
        ConflictException,
      )
      await expect(service.linkOAuthAccount(userId, OAuthProvider.GOOGLE, token)).rejects.toThrow(
        'This OAuth account is already linked to your account',
      )
    })
    it('should throw ConflictException when OAuth account is linked to different user', async () => {
      const userId = 'user-123'
      const token = 'google-token'
      mockData.oAuthAccount.findUnique.mockResolvedValue({
        id: 'oauth-123',
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        userId: 'different-user-456', // Different user
      })
      jest.spyOn(service, 'verifyGoogleToken').mockResolvedValue({
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
      })
      await expect(service.linkOAuthAccount(userId, OAuthProvider.GOOGLE, token)).rejects.toThrow(
        ConflictException,
      )
      await expect(service.linkOAuthAccount(userId, OAuthProvider.GOOGLE, token)).rejects.toThrow(
        'This OAuth account is already linked to another user',
      )
    })
    it('should throw BadRequestException for unsupported provider', async () => {
      const userId = 'user-123'
      const token = 'token'
      await expect(
        service.linkOAuthAccount(userId, 'UNSUPPORTED' as OAuthProvider, token),
      ).rejects.toThrow(BadRequestException)
      await expect(
        service.linkOAuthAccount(userId, 'UNSUPPORTED' as OAuthProvider, token),
      ).rejects.toThrow('Unsupported OAuth provider')
    })
  })
  describe('Unlink OAuth Account', () => {
    it('should unlink OAuth account from user', async () => {
      const userId = 'user-123'
      const provider = OAuthProvider.GOOGLE
      const mockUser = {
        id: userId,
        password: 'hashed-password', // Has password, so can unlink
        oAuthAccounts: [
          {
            id: 'oauth-123',
            emailVerified: true,
            provider: OAuthProvider.GOOGLE,
            providerUserId: 'google-user-id',
            userId,
          },
        ],
      }
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      mockData.oAuthAccount.delete.mockResolvedValue({} as any)
      await service.unlinkOAuthAccount(userId, provider)
      expect(mockData.user.findUnique).toHaveBeenCalledWith({
        where: { id: userId },
        include: { oAuthAccounts: true },
      })
      expect(mockData.oAuthAccount.delete).toHaveBeenCalledWith({
        where: { id: 'oauth-123' },
      })
    })
    it('should throw UnauthorizedException when user not found', async () => {
      mockData.user.findUnique.mockResolvedValue(null)
      await expect(
        service.unlinkOAuthAccount('non-existent', OAuthProvider.GOOGLE),
      ).rejects.toThrow(UnauthorizedException)
      await expect(
        service.unlinkOAuthAccount('non-existent', OAuthProvider.GOOGLE),
      ).rejects.toThrow('User not found')
    })
    it('should throw BadRequestException when trying to unlink the only auth method', async () => {
      const userId = 'user-123'
      const mockUser = {
        id: userId,
        password: null, // No password
        oAuthAccounts: [
          {
            id: 'oauth-123',
            emailVerified: true,
            provider: OAuthProvider.GOOGLE,
            providerUserId: 'google-user-id',
            userId,
          },
        ], // Only one OAuth account
      }
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      await expect(service.unlinkOAuthAccount(userId, OAuthProvider.GOOGLE)).rejects.toThrow(
        BadRequestException,
      )
      await expect(service.unlinkOAuthAccount(userId, OAuthProvider.GOOGLE)).rejects.toThrow(
        'Cannot unlink the only authentication method',
      )
    })
    it('should throw BadRequestException when OAuth account not linked', async () => {
      const userId = 'user-123'
      const mockUser = {
        id: userId,
        password: 'hashed-password',
        oAuthAccounts: [], // No OAuth accounts
      }
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      await expect(service.unlinkOAuthAccount(userId, OAuthProvider.GOOGLE)).rejects.toThrow(
        BadRequestException,
      )
      await expect(service.unlinkOAuthAccount(userId, OAuthProvider.GOOGLE)).rejects.toThrow(
        'OAuth account not linked',
      )
    })
    it('should allow unlinking when user has multiple OAuth accounts', async () => {
      const userId = 'user-123'
      const mockUser = {
        id: userId,
        password: null, // No password
        oAuthAccounts: [
          {
            id: 'oauth-google',
            emailVerified: true,
            provider: OAuthProvider.GOOGLE,
            providerUserId: 'google-user-id',
            userId,
          },
          {
            id: 'oauth-github',
            emailVerified: true,
            provider: OAuthProvider.GITHUB,
            providerUserId: 'github-user-id',
            userId,
          },
        ], // Multiple OAuth accounts
      }
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      mockData.oAuthAccount.delete.mockResolvedValue({} as any)
      await service.unlinkOAuthAccount(userId, OAuthProvider.GOOGLE)
      expect(mockData.oAuthAccount.delete).toHaveBeenCalledWith({
        where: { id: 'oauth-google' },
      })
    })
  })
  describe('Find or Create User from OAuth', () => {
    it('should return existing user when OAuth account exists', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'Test User',
      }
      const mockOAuthAccount = {
        id: 'oauth-123',
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        userId: 'user-123',
        user: {
          id: 'user-123',
          displayName: 'testuser',
          email: 'user@example.com',
        },
      }
      mockData.oAuthAccount.findUnique.mockResolvedValue(mockOAuthAccount as any)
      const result = await service.findOrCreateUserFromOAuth(profile)
      expect(result).toEqual(mockOAuthAccount.user)
      expect(mockData.oAuthAccount.findUnique).toHaveBeenCalledWith({
        where: {
          provider_providerUserId: {
            provider: OAuthProvider.GOOGLE,
            providerUserId: 'google-user-id',
          },
        },
        include: { user: true },
      })
    })
    it('should link OAuth to existing user with matching email', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'Test User',
      }
      const existingUser = {
        id: 'user-123',
        displayName: 'testuser',
      }
      // OAuth account doesn't exist
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      // But an account holds the address, and has verified it
      mockData.email.findFirst.mockResolvedValue({
        id: 'email-1',
        email: 'user@example.com',
        primary: true,
        verified: true,
        user: existingUser,
      } as any)
      mockData.oAuthAccount.create.mockResolvedValue({
        id: 'oauth-new',
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        userId: 'user-123',
      } as any)
      const result = await service.findOrCreateUserFromOAuth(profile)
      expect(result).toEqual(existingUser)
      expect(mockData.email.findFirst).toHaveBeenCalledWith({
        where: {
          email: { equals: 'user@example.com', mode: 'insensitive' },
          userId: { not: null },
        },
        include: { user: true },
      })
      expect(mockData.oAuthAccount.create).toHaveBeenCalledWith({
        data: {
          provider: OAuthProvider.GOOGLE,
          providerUserId: 'google-user-id',
          userId: 'user-123',
        },
      })
    })
    it('should create new user when no existing user found', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'newuser@example.com',
        name: 'New User',
      }
      const newUser = {
        id: 'user-new',
        displayName: 'New User',
        emailValidated: true,
      }
      // OAuth account doesn't exist
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      // User with email doesn't exist
      mockData.user.findFirst.mockResolvedValue(null)
      // Display name is unique
      mockData.user.findUnique.mockResolvedValue(null)
      // Create user
      mockData.user.create.mockResolvedValue(newUser as any)
      mockData.oAuthAccount.create.mockResolvedValue({} as any)
      const result = await service.findOrCreateUserFromOAuth(profile)
      expect(result).toEqual(newUser)
      expect(mockData.user.create).toHaveBeenCalledWith({
        data: {
          displayName: 'New User',
          emailValidated: true,
          accountVerifiedAt: expect.any(Date),
          emails: {
            create: {
              email: 'newuser@example.com',
              primary: true,
              verified: true,
              emailType: 'PERSONAL',
            },
          },
        },
      })
      expect(mockData.oAuthAccount.create).toHaveBeenCalledWith({
        data: {
          provider: OAuthProvider.GOOGLE,
          providerUserId: 'google-user-id',
          userId: 'user-new',
        },
      })
    })
    it('should generate unique display name when name conflicts exist', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'TestUser',
      }
      const newUser = {
        id: 'user-new',
        displayName: 'TestUser1',
      }
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.user.findFirst.mockResolvedValue(null)
      // First check returns conflict, second check is unique
      mockData.user.findUnique
        .mockResolvedValueOnce({ id: 'existing' } as any) // 'TestUser' exists
        .mockResolvedValueOnce(null) // 'TestUser1' is unique
      mockData.user.create.mockResolvedValue(newUser as any)
      mockData.oAuthAccount.create.mockResolvedValue({} as any)
      await service.findOrCreateUserFromOAuth(profile)
      expect(mockData.user.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          displayName: 'TestUser1',
        }),
      })
    })
    it('should use email prefix as display name when name not provided', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'testuser@example.com',
        // No name provided
      }
      const newUser = {
        id: 'user-new',
        displayName: 'testuser',
      }
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.user.findFirst.mockResolvedValue(null)
      mockData.user.findUnique.mockResolvedValue(null)
      mockData.user.create.mockResolvedValue(newUser as any)
      mockData.oAuthAccount.create.mockResolvedValue({} as any)
      await service.findOrCreateUserFromOAuth(profile)
      expect(mockData.user.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          displayName: 'testuser',
        }),
      })
    })
    it('should add user to organization when organizationId provided', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'Test User',
      }
      const organizationId = 'org-123'
      const newUser = {
        id: 'user-new',
        displayName: 'Test User',
      }
      const memberRole = {
        id: 'role-member',
        name: 'Member',
        organizationId,
      }
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.user.findFirst.mockResolvedValue(null)
      mockData.user.findUnique.mockResolvedValue(null)
      mockData.user.create.mockResolvedValue(newUser as any)
      mockData.role.findFirst.mockResolvedValue(memberRole as any)
      mockData.organizationMember.create.mockResolvedValue({} as any)
      mockData.oAuthAccount.create.mockResolvedValue({} as any)
      await service.findOrCreateUserFromOAuth(profile, organizationId)
      expect(mockData.role.findFirst).toHaveBeenCalledWith({
        where: {
          name: 'Member',
          organizationId,
        },
      })
      expect(mockData.organizationMember.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-new',
          organizationId,
          roleId: 'role-member',
        },
      })
    })
    it('should not add to organization when Member role not found', async () => {
      const profile = {
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
      }
      const organizationId = 'org-123'
      const newUser = {
        id: 'user-new',
        displayName: 'user',
      }
      mockData.oAuthAccount.findUnique.mockResolvedValue(null)
      mockData.user.findFirst.mockResolvedValue(null)
      mockData.user.findUnique.mockResolvedValue(null)
      mockData.user.create.mockResolvedValue(newUser as any)
      mockData.role.findFirst.mockResolvedValue(null) // No Member role found
      mockData.oAuthAccount.create.mockResolvedValue({} as any)
      await service.findOrCreateUserFromOAuth(profile, organizationId)
      expect(mockData.role.findFirst).toHaveBeenCalled()
      expect(mockData.organizationMember.create).not.toHaveBeenCalled()
    })
  })
  describe('verifyGoogleToken Edge Cases', () => {
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED, not a 401, when payload is missing', async () => {
      const mockGoogleClient = {
        verifyIdToken: jest.fn().mockResolvedValue({
          getPayload: () => null,
        }),
      }
      ;(service as any).googleClient = mockGoogleClient
      await expectProviderRejected(service.verifyGoogleToken('invalid-token'))
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED, not a 401, when sub (provider user ID) is missing', async () => {
      const mockGoogleClient = {
        verifyIdToken: jest.fn().mockResolvedValue({
          getPayload: () => ({ email: 'user@example.com' }),
        }),
      }
      ;(service as any).googleClient = mockGoogleClient
      await expectProviderRejected(service.verifyGoogleToken('invalid-token'))
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED, not a 401, when email is missing', async () => {
      const mockGoogleClient = {
        verifyIdToken: jest.fn().mockResolvedValue({
          getPayload: () => ({ sub: 'google-user-id' }),
        }),
      }
      ;(service as any).googleClient = mockGoogleClient
      await expectProviderRejected(service.verifyGoogleToken('invalid-token'))
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED, not a 401, when token verification fails', async () => {
      const mockGoogleClient = {
        verifyIdToken: jest.fn().mockRejectedValue(new Error('Verification failed')),
      }
      ;(service as any).googleClient = mockGoogleClient
      await expectProviderRejected(service.verifyGoogleToken('invalid-token'))
    })
    it('should return valid profile when token is valid', async () => {
      const mockGoogleClient = {
        verifyIdToken: jest.fn().mockResolvedValue({
          getPayload: () => ({
            sub: 'google-user-id',
            email: 'user@example.com',
            email_verified: true,
            name: 'Test User',
            picture: 'https://example.com/pic.jpg',
          }),
        }),
      }
      ;(service as any).googleClient = mockGoogleClient
      const result = await service.verifyGoogleToken('valid-token')
      expect(result).toEqual({
        emailVerified: true,
        provider: OAuthProvider.GOOGLE,
        providerUserId: 'google-user-id',
        email: 'user@example.com',
        name: 'Test User',
        picture: 'https://example.com/pic.jpg',
      })
    })
    describe('with the nonce of a sign-in redirect', () => {
      const withNonce = (nonce: unknown) => {
        ;(service as any).googleClient = {
          verifyIdToken: jest.fn().mockResolvedValue({
            getPayload: () => ({
              sub: 'google-user-id',
              email: 'user@example.com',
              email_verified: true,
              ...(nonce === undefined ? {} : { nonce }),
            }),
          }),
        }
      }

      it('accepts a token that carries exactly that nonce', async () => {
        withNonce('nonce-1')
        await expect(service.verifyGoogleToken('token', 'nonce-1')).resolves.toMatchObject({
          providerUserId: 'google-user-id',
        })
      })

      it.each([['another-nonce'], [undefined], [42]])(
        'refuses a token whose nonce is %p',
        async nonce => {
          withNonce(nonce)
          await expectProviderRejected(service.verifyGoogleToken('token', 'nonce-1'))
        },
      )

      it('does not ask for a nonce when the caller has none (linking by ID token)', async () => {
        withNonce(undefined)
        await expect(service.verifyGoogleToken('token')).resolves.toMatchObject({
          providerUserId: 'google-user-id',
        })
      })
    })
  })
  describe('verifyGitHubCode Edge Cases', () => {
    beforeEach(() => {
      // Mock global fetch
      globalThis.fetch = jest.fn()
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED when the code exchange fails', async () => {
      ;(service as any).githubApp = {
        createToken: jest.fn().mockRejectedValue(new Error('bad_verification_code')),
      }
      await expectProviderRejected(service.verifyGitHubCode('invalid-code'))
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED when the account has no email', async () => {
      ;(service as any).githubApp = {
        createToken: jest.fn().mockResolvedValue({ authentication: { token: 'github-token' } }),
      }
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 1, login: 'octo' }) })
        .mockResolvedValueOnce({ ok: true, json: async () => [] })
      await expectProviderRejected(service.verifyGitHubCode('code'))
    })
    it('keeps a signed-in user signed in when linking with a token the provider rejects', async () => {
      ;(service as any).googleClient = {
        verifyIdToken: jest.fn().mockRejectedValue(new Error('Token used too late')),
      }
      await expectProviderRejected(
        service.linkOAuthAccount('user-123', OAuthProvider.GOOGLE, 'expired-google-token'),
      )
      expect(mockData.oAuthAccount.create).not.toHaveBeenCalled()
    })
    it('should reject with a 403 OAUTH_PROVIDER_REJECTED, not a 401, when GitHub API returns error', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock).mockResolvedValue({
        ok: false,
        status: 401,
      })
      await expectProviderRejected(service.verifyGitHubCode('invalid-code'))
    })
    it('should handle missing email by fetching from emails endpoint', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 12345,
            login: 'testuser',
            name: 'Test User',
            avatar_url: 'https://example.com/avatar.jpg',
            // No email in main profile
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { email: 'other@example.com', primary: false, verified: true },
            { email: 'primary@example.com', primary: true, verified: true },
          ],
        })
      const result = await service.verifyGitHubCode('valid-code')
      expect(result).toEqual({
        emailVerified: true,
        provider: OAuthProvider.GITHUB,
        providerUserId: '12345',
        email: 'primary@example.com',
        name: 'Test User',
        picture: 'https://example.com/avatar.jpg',
      })
    })
    it('should use first email when no primary email exists', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 12345,
            login: 'testuser',
            // No email in main profile
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { email: 'first@example.com', primary: false, verified: true },
            { email: 'second@example.com', primary: false, verified: false },
          ],
        })
      const result = await service.verifyGitHubCode('valid-code')
      expect(result.email).toBe('first@example.com')
    })
    it('should throw UnauthorizedException when no email available', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 12345,
            login: 'testuser',
            // No email
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
        })
      await expect(service.verifyGitHubCode('valid-code')).rejects.toThrow(
        'GitHub account must have a verified email address',
      )
    })
    it('uses the public profile address, verified only when the emails endpoint says so', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            id: 12345,
            email: 'main@example.com',
            login: 'testuser',
            name: 'Test User',
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { email: 'primary@example.com', primary: true, verified: true },
            { email: 'main@example.com', primary: false, verified: true },
          ],
        })
      const result = await service.verifyGitHubCode('valid-code')
      expect(result.email).toBe('main@example.com')
      expect(result.emailVerified).toBe(true)
      // The profile says nothing about verification: the emails endpoint is always read.
      expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    })
    it('treats the public profile address as unverified when the emails endpoint fails', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: 12345, email: 'main@example.com', login: 'testuser' }),
        })
        .mockResolvedValueOnce({ ok: false, status: 403 })
      const result = await service.verifyGitHubCode('valid-code')
      expect(result).toMatchObject({ email: 'main@example.com', emailVerified: false })
    })
    it('marks an unverified first address as unverified', async () => {
      const mockGitHubApp = {
        createToken: jest.fn().mockResolvedValue({
          authentication: { token: 'github-token' },
        }),
      }
      ;(service as any).githubApp = mockGitHubApp
      ;(globalThis.fetch as jest.Mock)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 12345, login: 'testuser' }) })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [{ email: 'only@example.com', primary: false, verified: false }],
        })
      const result = await service.verifyGitHubCode('valid-code')
      expect(result).toMatchObject({ email: 'only@example.com', emailVerified: false })
    })
  })
})
