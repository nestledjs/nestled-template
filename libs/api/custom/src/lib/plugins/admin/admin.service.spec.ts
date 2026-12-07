import { Test, TestingModule } from '@nestjs/testing'
import { AdminService } from './admin.service'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { AdminUserFiltersInput } from './dto'
import { SecurityEventType } from '@nestled-template/api/core/models'
import { PlatformAccessControlService } from '../access-control'
import { ForbiddenException } from '@nestjs/common'
describe('AdminService', () => {
  let service: AdminService
  let mockData: any
  let mockAccessControl: { assertCanManagePrincipal: jest.Mock }
  beforeEach(async () => {
    mockAccessControl = { assertCanManagePrincipal: jest.fn().mockResolvedValue(undefined) }
    mockData = {
      user: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn(),
        update: jest.fn(),
      },
      organization: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      userSession: {
        count: jest.fn(),
        findMany: jest.fn(),
        groupBy: jest.fn(),
        updateMany: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        groupBy: jest.fn(),
      },
      organizationMember: {
        count: jest.fn(),
      },
      teamMember: {
        count: jest.fn(),
      },
      securityEvent: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      subscription: {
        count: jest.fn(),
      },
      email: {
        findUnique: jest.fn(),
        update: jest.fn(),
        // Compare-and-set on the address; 1 = the address was unchanged.
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(callback => callback(mockData)),
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminService,
        {
          provide: ApiCoreDataAccessService,
          useValue: mockData,
        },
        { provide: PlatformAccessControlService, useValue: mockAccessControl },
      ],
    }).compile()
    service = module.get<AdminService>(AdminService)
  })
  describe('getUsers', () => {
    it('should return paginated users with default filters', async () => {
      const mockUsers = [
        {
          id: 'user-1',
          firstName: 'John',
          lastName: 'Doe',
          emails: [{ email: 'john@example.com', primary: true }],
        },
        {
          id: 'user-2',
          firstName: 'Jane',
          lastName: 'Smith',
          emails: [{ email: 'jane@example.com', primary: true }],
        },
      ]
      mockData.user.findMany.mockResolvedValue(mockUsers as any)
      mockData.user.count.mockResolvedValue(2)
      const filters: AdminUserFiltersInput = {}
      const result = await service.getUsers(filters)
      expect(result.users).toEqual(mockUsers)
      expect(result.total).toBe(2)
      expect(result.skip).toBe(0)
      expect(result.take).toBe(50)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          skip: 0,
          take: 50,
        }),
      )
    })
    it('should filter users by search text', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { search: 'john' }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { id: { contains: 'john', mode: 'insensitive' } },
              { firstName: { contains: 'john', mode: 'insensitive' } },
              { lastName: { contains: 'john', mode: 'insensitive' } },
              { emails: { some: { email: { contains: 'john', mode: 'insensitive' } } } },
            ],
          },
        }),
      )
    })
    it('should filter users by organization', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { organizationId: 'org-123' }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizations: {
              some: { organizationId: 'org-123' },
            },
          },
        }),
      )
    })
    it('should filter by superAdmin status', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { isSuperAdmin: true }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { isSuperAdmin: true },
        }),
      )
    })
    it('should filter by 2FA enabled status', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { twoFactorEnabled: true }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { twoFactorEnabled: true },
        }),
      )
    })
    it('should filter by account locked status', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { accountLocked: true }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            lockedUntil: { gt: expect.any(Date) },
          },
        }),
      )
    })
    it('should filter by unlocked account status', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { accountLocked: false }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [{ lockedUntil: null }, { lockedUntil: { lte: expect.any(Date) } }],
          },
        }),
      )
    })
    it('should filter by primary email verification status', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const filters: AdminUserFiltersInput = { emailVerified: false }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            emails: { some: { verified: false, primary: true } },
          },
        }),
      )
    })
    it('should filter by registration date range', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const registeredAfter = new Date('2024-01-01')
      const registeredBefore = new Date('2024-12-31')
      const filters: AdminUserFiltersInput = { registeredAfter, registeredBefore }
      await service.getUsers(filters)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdAt: {
              gte: registeredAfter,
              lte: registeredBefore,
            },
          },
        }),
      )
    })
    it('should filter by last login date range', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(0)
      const lastLoginAfter = new Date('2024-01-01')
      const lastLoginBefore = new Date('2024-12-31')
      await service.getUsers({ lastLoginAfter, lastLoginBefore })
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            lastSuccessfulLogin: {
              gte: lastLoginAfter,
              lte: lastLoginBefore,
            },
          },
        }),
      )
    })
    it('should support custom pagination and sorting', async () => {
      mockData.user.findMany.mockResolvedValue([])
      mockData.user.count.mockResolvedValue(100)
      const filters: AdminUserFiltersInput = {
        skip: 20,
        take: 10,
        sortBy: 'firstName',
        sortOrder: 'asc',
      }
      const result = await service.getUsers(filters)
      expect(result.skip).toBe(20)
      expect(result.take).toBe(10)
      expect(mockData.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 20,
          take: 10,
          orderBy: { firstName: 'asc' },
        }),
      )
    })
  })
  describe('getOrganizations', () => {
    it('should return paginated organizations', async () => {
      const mockOrganizations = [
        { id: 'org-1', name: 'Organization 1', members: [] },
        { id: 'org-2', name: 'Organization 2', members: [] },
      ]
      mockData.organization.findMany.mockResolvedValue(mockOrganizations as any)
      mockData.organization.count.mockResolvedValue(2)
      const result = await service.getOrganizations({})
      expect(result.organizations).toEqual(mockOrganizations)
      expect(result.total).toBe(2)
      expect(result.skip).toBe(0)
      expect(result.take).toBe(50)
    })
    it('should filter organizations by search text', async () => {
      mockData.organization.findMany.mockResolvedValue([])
      mockData.organization.count.mockResolvedValue(0)
      await service.getOrganizations({ search: 'acme' })
      expect(mockData.organization.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { name: { contains: 'acme', mode: 'insensitive' } },
        }),
      )
    })
    it('should support custom pagination', async () => {
      mockData.organization.findMany.mockResolvedValue([])
      mockData.organization.count.mockResolvedValue(100)
      const result = await service.getOrganizations({ skip: 10, take: 5 })
      expect(result.skip).toBe(10)
      expect(result.take).toBe(5)
    })
  })
  describe('getUserDetails', () => {
    it('should return detailed user information', async () => {
      const mockUser = {
        id: 'user-123',
        firstName: 'John',
        lastName: 'Doe',
        emails: [{ email: 'john@example.com', primary: true }],
        organizations: [],
        TeamMember: [],
        activeSessions: [],
        AuditLog: [],
      }
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      const result = await service.getUserDetails('user-123')
      expect(result).toEqual(mockUser)
      expect(mockData.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        include: expect.objectContaining({
          emails: true,
          organizations: expect.any(Object),
          activeSessions: expect.any(Object),
          AuditLog: expect.any(Object),
        }),
      })
    })
    it('should throw error when user not found', async () => {
      mockData.user.findUnique.mockResolvedValue(null)
      await expect(service.getUserDetails('non-existent')).rejects.toThrow(
        'User non-existent not found',
      )
    })
  })
  describe('getUserStats', () => {
    it('should return user activity statistics', async () => {
      mockData.userSession.count.mockResolvedValue(10)
      mockData.auditLog.count.mockResolvedValue(50)
      mockData.organizationMember.count.mockResolvedValue(3)
      mockData.teamMember.count.mockResolvedValue(2)
      const result = await service.getUserStats('user-123')
      expect(result).toEqual({
        totalSessions: 10,
        totalAuditLogs: 50,
        organizationCount: 3,
        teamCount: 2,
      })
    })
  })
  describe('getSecurityEvents', () => {
    it('should return filtered security events', async () => {
      const mockEvents = [
        { id: 'event-1', eventType: SecurityEventType.PASSWORD_CHANGED, userId: 'user-123' },
        { id: 'event-2', eventType: SecurityEventType.EMAIL_CHANGED, userId: 'user-123' },
      ]
      mockData.securityEvent.findMany.mockResolvedValue(mockEvents as any)
      mockData.securityEvent.count.mockResolvedValue(2)
      const result = await service.getSecurityEvents({ userId: 'user-123' })
      expect(result.events).toEqual(mockEvents)
      expect(result.total).toBe(2)
    })
    it('should filter by event type', async () => {
      mockData.securityEvent.findMany.mockResolvedValue([])
      mockData.securityEvent.count.mockResolvedValue(0)
      await service.getSecurityEvents({ eventType: SecurityEventType.PASSWORD_CHANGED })
      expect(mockData.securityEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { eventType: SecurityEventType.PASSWORD_CHANGED },
        }),
      )
    })
    it('should filter by IP address', async () => {
      mockData.securityEvent.findMany.mockResolvedValue([])
      mockData.securityEvent.count.mockResolvedValue(0)
      await service.getSecurityEvents({ ipAddress: '192.168' })
      expect(mockData.securityEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ipAddress: { contains: '192.168' } },
        }),
      )
    })
    it('should filter by date range', async () => {
      mockData.securityEvent.findMany.mockResolvedValue([])
      mockData.securityEvent.count.mockResolvedValue(0)
      const startDate = new Date('2024-01-01')
      const endDate = new Date('2024-12-31')
      await service.getSecurityEvents({ startDate, endDate })
      expect(mockData.securityEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdAt: {
              gte: startDate,
              lte: endDate,
            },
          },
        }),
      )
    })
  })
  describe('getAuditLogs', () => {
    it('should return filtered audit logs', async () => {
      const mockLogs = [
        { id: 'log-1', action: 'CREATE', entityType: 'User', userId: 'user-123' },
        { id: 'log-2', action: 'UPDATE', entityType: 'Organization', userId: 'user-123' },
      ]
      mockData.auditLog.findMany.mockResolvedValue(mockLogs as any)
      mockData.auditLog.count.mockResolvedValue(2)
      const result = await service.getAuditLogs({ userId: 'user-123' })
      expect(result.logs).toEqual(mockLogs)
      expect(result.total).toBe(2)
    })
    it('should filter by organization', async () => {
      mockData.auditLog.findMany.mockResolvedValue([])
      mockData.auditLog.count.mockResolvedValue(0)
      await service.getAuditLogs({ organizationId: 'org-123' })
      expect(mockData.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org-123' },
        }),
      )
    })
    it('should filter by action and entity type using exact (case-insensitive) match', async () => {
      mockData.auditLog.findMany.mockResolvedValue([])
      mockData.auditLog.count.mockResolvedValue(0)
      await service.getAuditLogs({ action: 'CREATE', entityType: 'User' })
      expect(mockData.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            action: { equals: 'CREATE', mode: 'insensitive' },
            entityType: { equals: 'User', mode: 'insensitive' },
          },
        }),
      )
    })
    it('should filter by date range', async () => {
      mockData.auditLog.findMany.mockResolvedValue([])
      mockData.auditLog.count.mockResolvedValue(0)
      const startDate = new Date('2024-01-01')
      const endDate = new Date('2024-12-31')
      await service.getAuditLogs({ startDate, endDate })
      expect(mockData.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            createdAt: {
              gte: startDate,
              lte: endDate,
            },
          },
        }),
      )
    })
    it('should trim the userId and organizationId filters', async () => {
      mockData.auditLog.findMany.mockResolvedValue([])
      mockData.auditLog.count.mockResolvedValue(0)
      await service.getAuditLogs({ userId: '  user-123  ', organizationId: '  org-9  ' })
      expect(mockData.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-123', organizationId: 'org-9' },
        }),
      )
    })
  })
  describe('getAuditLogFacets', () => {
    it('should return distinct action and entityType values over the whole table', async () => {
      mockData.auditLog.findMany.mockImplementation((args: any) => {
        if (args?.distinct?.includes('action')) {
          return Promise.resolve([{ action: 'CREATE' }, { action: 'UPDATE' }])
        }
        if (args?.distinct?.includes('entityType')) {
          return Promise.resolve([{ entityType: 'Organization' }, { entityType: 'User' }])
        }
        return Promise.resolve([])
      })
      const result = await service.getAuditLogFacets()
      expect(result.actions).toEqual(['CREATE', 'UPDATE'])
      expect(result.entityTypes).toEqual(['Organization', 'User'])
      expect(mockData.auditLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ distinct: ['action'], orderBy: { action: 'asc' } }),
      )
    })
  })
  describe('getDashboardStats', () => {
    it('should return platform-wide dashboard statistics', async () => {
      mockData.user.count.mockResolvedValue(150)
      mockData.organization.count.mockResolvedValue(30)
      mockData.userSession.count.mockResolvedValue(45)
      mockData.securityEvent.count.mockResolvedValue(12)
      mockData.subscription.count.mockResolvedValue(25)
      const result = await service.getDashboardStats()
      expect(result).toEqual({
        totalUsers: 150,
        totalOrganizations: 30,
        activeSessions: 45,
        recentSecurityEvents: 12,
        activeSubscriptions: 25,
      })
      // Verify security events query includes 24-hour filter
      expect(mockData.securityEvent.count).toHaveBeenCalledWith({
        where: {
          createdAt: {
            gte: expect.any(Date),
          },
        },
      })
    })
  })
  describe('deactivateUser', () => {
    it('should deactivate a user account', async () => {
      const mockUser = {
        id: 'user-123',
        isActive: false,
        deactivatedAt: new Date(),
        emails: [],
      }
      mockData.user.update.mockResolvedValue(mockUser as any)
      const result = await service.deactivateUser('actor-1', 'user-123')
      expect(result.isActive).toBe(false)
      expect(result.deactivatedAt).toBeDefined()
      expect(mockData.user.update).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        data: {
          isActive: false,
          deactivatedAt: expect.any(Date),
          unusedAccountDeactivatedAt: null,
          keepAccountTokenId: null,
          // Same transaction as the session revocation: retires every token the user holds.
          authGeneration: { increment: 1 },
        },
        include: { emails: true },
      })
    })

    it('does not mutate a user above the actor privilege ceiling', async () => {
      mockAccessControl.assertCanManagePrincipal.mockRejectedValue(
        new ForbiddenException('higher access'),
      )

      await expect(service.deactivateUser('actor-1', 'root-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      )
      expect(mockData.user.update).not.toHaveBeenCalled()
      expect(mockData.userSession.updateMany).not.toHaveBeenCalled()
    })
  })
  describe('activateUser', () => {
    it('should activate a user account', async () => {
      const mockUser = {
        id: 'user-123',
        isActive: true,
        deactivatedAt: null,
        emails: [],
      }
      mockData.user.update.mockResolvedValue(mockUser as any)
      const result = await service.activateUser('actor-1', 'user-123')
      expect(result.isActive).toBe(true)
      expect(result.deactivatedAt).toBeNull()
      expect(mockData.user.update).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        data: {
          isActive: true,
          deactivatedAt: null,
          unusedAccountDeactivatedAt: null,
        },
        include: { emails: true },
      })
    })
  })
  describe('verifyEmail', () => {
    it('should manually verify a user email', async () => {
      const mockEmail = {
        id: 'email-123',
        email: 'user@example.com',
        userId: 'user-123',
        primary: true,
        verified: true,
      }
      const mockUser = {
        id: 'user-123',
        emailValidated: true,
        emails: [mockEmail],
      }
      mockData.email.update.mockResolvedValue({} as any)
      mockData.email.findUnique.mockResolvedValue(mockEmail as any)
      mockData.user.update.mockResolvedValue({} as any)
      mockData.user.findUnique.mockResolvedValue(mockUser as any)
      const result = await service.verifyEmail('actor-1', 'user-123', 'email-123')
      expect(result.emailValidated).toBe(true)
      expect(mockData.email.updateMany).toHaveBeenCalledWith({
        where: { id: 'email-123', userId: 'user-123', email: 'user@example.com' },
        data: {
          verified: true,
          verifyToken: null,
          verifyExpires: null,
        },
      })
    })
    it('completes a pending signup: marks the account verified and creates its organization', async () => {
      mockData.email.findUnique.mockResolvedValue({
        id: 'email-123',
        email: 'user@example.com',
        userId: 'user-123',
        primary: true,
      } as any)
      mockData.email.updateMany.mockResolvedValue({ count: 1 })
      mockData.user.update.mockResolvedValue({} as any)
      // First read: completeAccountVerification's. Then the user the service returns.
      mockData.user.findUnique
        .mockResolvedValueOnce({
          id: 'user-123',
          isSuperAdmin: false,
          accountVerifiedAt: null,
          signupOrganizationName: 'Pending Org',
        } as any)
        .mockResolvedValue({ id: 'user-123', emails: [] } as any)
      mockData.user.updateMany.mockResolvedValue({ count: 1 })
      mockData.organizationMember = {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      }
      mockData.organization.create = jest.fn().mockResolvedValue({ id: 'org-new' })
      mockData.permission = {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      }
      mockData.role = {
        create: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue({ id: 'role-owner' }),
      }
      mockData.auditLog = { ...(mockData.auditLog ?? {}), create: jest.fn().mockResolvedValue({}) }

      await service.verifyEmail('actor-1', 'user-123', 'email-123')

      expect(mockData.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'user-123', accountVerifiedAt: null },
        data: { accountVerifiedAt: expect.any(Date) },
      })
      expect(mockData.organization.create).toHaveBeenCalledWith({ data: { name: 'Pending Org' } })
      expect(mockData.organizationMember.create).toHaveBeenCalledWith({
        data: { userId: 'user-123', organizationId: 'org-new', roleId: 'role-owner' },
      })
    })
    it('writes the User row before the Email row', async () => {
      const order: string[] = []
      mockData.email.findUnique.mockResolvedValue({
        id: 'email-123',
        email: 'user@example.com',
        userId: 'user-123',
        primary: false,
      } as any)
      mockData.user.update.mockImplementation(async () => {
        order.push('user')
        return {}
      })
      mockData.email.updateMany.mockImplementation(async () => {
        order.push('email')
        return { count: 1 }
      })
      mockData.user.findUnique.mockResolvedValue({ id: 'user-123', emails: [] } as any)

      await service.verifyEmail('actor-1', 'user-123', 'email-123')

      expect(order).toEqual(['user', 'email'])
    })
    it('verifies nothing when the address changed after it was read', async () => {
      mockData.email.findUnique.mockResolvedValue({
        id: 'email-123',
        email: 'old@example.com',
        userId: 'user-123',
        primary: true,
      } as any)
      mockData.email.updateMany.mockResolvedValue({ count: 0 })

      await expect(service.verifyEmail('actor-1', 'user-123', 'email-123')).rejects.toThrow(
        'This email address changed',
      )
      expect(mockData.user.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { emailValidated: true } }),
      )
      expect(mockData.auditLog.create).not.toHaveBeenCalled()
    })
    it('should update user emailValidated flag for primary email', async () => {
      const mockEmail = {
        id: 'email-123',
        userId: 'user-123',
        primary: true,
      }
      mockData.email.update.mockResolvedValue({} as any)
      mockData.email.findUnique.mockResolvedValue(mockEmail as any)
      mockData.user.update.mockResolvedValue({} as any)
      mockData.user.findUnique.mockResolvedValue({
        id: 'user-123',
        emails: [],
      } as any)
      await service.verifyEmail('actor-1', 'user-123', 'email-123')
      expect(mockData.user.update).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        data: { emailValidated: true },
      })
    })
    it('should not update emailValidated for non-primary email', async () => {
      const mockEmail = {
        id: 'email-123',
        userId: 'user-123',
        primary: false,
      }
      mockData.email.update.mockResolvedValue({} as any)
      mockData.email.findUnique.mockResolvedValue(mockEmail as any)
      mockData.user.findUnique.mockResolvedValue({
        id: 'user-123',
        emails: [],
      } as any)
      await service.verifyEmail('actor-1', 'user-123', 'email-123')
      expect(mockData.user.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { emailValidated: true } }),
      )
    })
    it('should throw if updated user cannot be loaded after verification', async () => {
      mockData.email.update.mockResolvedValue({} as any)
      mockData.email.findUnique.mockResolvedValue({
        id: 'email-123',
        userId: 'user-123',
        primary: false,
      } as any)
      mockData.user.findUnique.mockResolvedValue(null)
      await expect(service.verifyEmail('actor-1', 'user-123', 'email-123')).rejects.toThrow(
        'User user-123 not found after email verification',
      )
    })

    it('does not verify an email owned by another user', async () => {
      mockData.email.findUnique.mockResolvedValue({
        id: 'email-123',
        userId: 'different-user',
        primary: true,
      })

      await expect(service.verifyEmail('actor-1', 'user-123', 'email-123')).rejects.toThrow(
        'Email does not belong to the selected user',
      )
      expect(mockData.email.updateMany).not.toHaveBeenCalled()
    })

    it('reports a missing email separately from an ownership mismatch', async () => {
      mockData.email.findUnique.mockResolvedValue(null)

      await expect(service.verifyEmail('actor-1', 'user-123', 'missing-email')).rejects.toThrow(
        'Email missing-email not found',
      )
      expect(mockData.email.updateMany).not.toHaveBeenCalled()
    })
  })
  describe('forcePasswordReset', () => {
    it('should force password reset for a user', async () => {
      const mockUser = {
        id: 'user-123',
        passwordResetToken: 'reset-token',
        passwordResetExpires: new Date(),
        emails: [],
      }
      mockData.user.update.mockResolvedValue(mockUser as any)
      mockData.userSession.updateMany.mockResolvedValue({ count: 3 } as any)
      const result = await service.forcePasswordReset('actor-1', 'user-123')
      expect(result.passwordResetToken).toBeDefined()
      expect(result.passwordResetExpires).toBeDefined()
      expect(mockData.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'user-123' },
          data: {
            passwordResetToken: expect.any(String),
            passwordResetExpires: expect.any(Date),
            // Same transaction as the session revocation: retires every token the user holds.
            authGeneration: { increment: 1 },
          },
        }),
      )
    })
    it('should invalidate all active sessions when forcing password reset', async () => {
      mockData.user.update.mockResolvedValue({
        id: 'user-123',
        emails: [],
      } as any)
      mockData.userSession.updateMany.mockResolvedValue({ count: 5 } as any)
      await service.forcePasswordReset('actor-1', 'user-123')
      expect(mockData.userSession.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-123',
          isValid: true,
        },
        data: {
          isValid: false,
        },
      })
    })
    it('should generate unique reset tokens', async () => {
      let firstToken: string
      let secondToken: string
      mockData.user.update.mockImplementation((args: any) => {
        const token = args.data.passwordResetToken
        if (firstToken) {
          secondToken = token
        } else {
          firstToken = token
        }
        return Promise.resolve({ id: 'user-123', passwordResetToken: token, emails: [] })
      })
      mockData.userSession.updateMany.mockResolvedValue({ count: 0 })
      await service.forcePasswordReset('actor-1', 'user-1')
      await service.forcePasswordReset('actor-1', 'user-2')
      expect(firstToken!).toBeDefined()
      expect(secondToken!).toBeDefined()
      expect(firstToken!).not.toEqual(secondToken!)
    })
  })
  describe('getAnalytics', () => {
    it('should aggregate admin analytics data', async () => {
      const createdAt = new Date('2024-01-01T00:00:00.000Z')
      const lastActiveAt = new Date('2024-01-01T00:30:00.000Z')

      mockData.userSession.groupBy
        .mockResolvedValueOnce([{ userId: 'user-1' }, { userId: 'user-2' }])
        .mockResolvedValueOnce([{ userId: 'user-1' }])
        .mockResolvedValueOnce([{ userId: 'user-1' }, { userId: 'user-2' }, { userId: 'user-3' }])
        .mockResolvedValueOnce([{ userId: 'user-1' }])
      mockData.user.count.mockResolvedValueOnce(4).mockResolvedValueOnce(20)
      mockData.userSession.findMany.mockResolvedValue([{ createdAt, lastActiveAt }])
      mockData.auditLog.count.mockResolvedValue(12)
      mockData.auditLog.groupBy
        .mockResolvedValueOnce([
          { action: 'LOGIN', _count: { action: 7 } },
          { action: 'UPDATE_PROFILE', _count: { action: 3 } },
        ])
        .mockResolvedValueOnce([{ action: 'LOGIN', _count: { action: 7 } }])
        .mockResolvedValueOnce([{ userId: 'user-1' }, { userId: 'user-2' }])

      const result = await service.getAnalytics()

      expect(result.dailyActiveUsers).toBe(2)
      expect(result.dauChange).toBe(100)
      expect(result.monthlyActiveUsers).toBe(3)
      expect(result.mauChange).toBe(200)
      expect(result.newUsersToday).toBe(4)
      expect(result.avgSessionDuration).toBe(30 * 60 * 1000)
      expect(result.totalGraphQLOperations).toBe(12)
      expect(result.topEndpoints).toEqual([
        expect.objectContaining({ name: 'LOGIN', requests: 7 }),
        expect.objectContaining({ name: 'UPDATE_PROFILE', requests: 3 }),
      ])
      expect(result.featureUsage).toEqual([
        {
          featureName: 'LOGIN',
          uniqueUsers: 2,
          totalUses: 7,
          adoptionRate: 10,
        },
      ])
    })
  })
})
