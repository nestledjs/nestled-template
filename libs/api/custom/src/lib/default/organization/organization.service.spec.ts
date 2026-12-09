import { Test, TestingModule } from '@nestjs/testing'
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { OrganizationService } from './organization.service'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { EmailService } from '@nestled-template/api/integrations'
import { Prisma } from '@nestled-template/api/prisma'
describe('OrganizationService', () => {
  let service: OrganizationService
  let data: any // Use any to avoid Prisma type conflicts with Jest mocks
  let emailService: jest.Mocked<EmailService>
  beforeEach(async () => {
    // Create mock data service - cast to any to avoid TypeScript strictness
    const mockData: any = {
      organization: {
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      role: {
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      permission: {
        findMany: jest.fn(),
      },
      organizationMember: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      invite: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn(),
      },
      email: {
        findFirst: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((arg: any) => {
        // Handle both callback and array forms
        if (typeof arg === 'function') {
          return arg(mockData)
        }
        return Promise.all(arg)
      }),
    }
    const mockEmailService = {
      sendTemplate: jest.fn().mockResolvedValue(true),
    }
    const mockConfigService = {
      get: jest.fn((key: string) => {
        const config: Record<string, any> = {
          'app.name': 'Test App',
          siteUrl: 'http://localhost:3000',
        }
        return config[key]
      }),
    }
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizationService,
        { provide: ApiCoreDataAccessService, useValue: mockData },
        { provide: EmailService, useValue: mockEmailService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile()
    service = module.get<OrganizationService>(OrganizationService)
    data = module.get(ApiCoreDataAccessService)
    emailService = module.get(EmailService) as jest.Mocked<EmailService>
  })
  afterEach(() => {
    jest.clearAllMocks()
  })
  /** A role of org-123 as findOrganizationRole reads it. No permissions: within any grant ceiling. */
  const organizationRole = (overrides: Record<string, unknown> = {}) => ({
    id: 'role-member',
    name: 'Member',
    organizationId: 'org-123',
    permissions: [],
    ...overrides,
  })
  describe('userCreateOrganization', () => {
    it('replaces an active organization the user is no longer a member of', async () => {
      data.organization.create.mockResolvedValue({ id: 'org-new', name: 'New' } as any)
      data.permission.findMany.mockResolvedValue([])
      data.role.create.mockResolvedValue({ id: 'role-1' } as any)
      data.role.findFirst.mockResolvedValue({ id: 'role-owner', name: 'Owner' } as any)
      data.organizationMember.create.mockResolvedValue({} as any)
      data.user.findUnique.mockResolvedValue({ activeOrganizationId: 'org-left' } as any)
      // No membership in the organization the stale value names.
      data.organizationMember.findFirst.mockResolvedValue(null)

      await service.userCreateOrganization('user-123', { name: 'New' })

      expect(data.organizationMember.findFirst).toHaveBeenCalledWith({
        where: { userId: 'user-123', organizationId: 'org-left' },
        select: { id: true },
      })
      expect(data.user.update).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        data: { activeOrganizationId: 'org-new' },
      })
    })
    it('should create organization with Owner role and member', async () => {
      const userId = 'user-123'
      const input = { name: 'Test Org' }
      // Mock organization creation
      data.organization.create.mockResolvedValue({
        id: 'org-123',
        name: 'Test Org',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any)
      // Mock permissions retrieval
      data.permission.findMany.mockResolvedValue([
        { id: 'perm-1', subject: 'member', action: 'read' },
        { id: 'perm-2', subject: 'member', action: 'invite' },
      ] as any)
      // Mock role creation
      data.role.create.mockResolvedValue({ id: 'role-123' } as any)
      // Mock finding Owner role
      data.role.findFirst.mockResolvedValue({
        id: 'role-owner',
        name: 'Owner',
        organizationId: 'org-123',
      } as any)
      // Mock member creation
      data.organizationMember.create.mockResolvedValue({} as any)
      // Mock user without active org
      data.user.findUnique.mockResolvedValue({
        id: userId,
        activeOrganizationId: null,
      } as any)
      // Mock user update
      data.user.update.mockResolvedValue({} as any)
      const result = await service.userCreateOrganization(userId, input)
      expect(result.name).toBe('Test Org')
      expect(data.organization.create).toHaveBeenCalledWith({
        data: { name: 'Test Org' },
      })
      expect(data.organizationMember.create).toHaveBeenCalledWith({
        data: {
          userId,
          organizationId: 'org-123',
          roleId: 'role-owner',
        },
      })
      expect(data.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: { activeOrganizationId: 'org-123' },
      })
    })
    it('should not update active org if user already has one', async () => {
      const userId = 'user-123'
      const input = { name: 'Test Org' }
      data.organization.create.mockResolvedValue({ id: 'org-123', name: 'Test Org' } as any)
      data.permission.findMany.mockResolvedValue([])
      data.role.findFirst.mockResolvedValue({ id: 'role-owner', name: 'Owner' } as any)
      data.organizationMember.create.mockResolvedValue({} as any)
      // User already has active org
      data.user.findUnique.mockResolvedValue({
        id: userId,
        activeOrganizationId: 'existing-org',
      } as any)
      await service.userCreateOrganization(userId, input)
      expect(data.user.update).not.toHaveBeenCalled()
    })
  })
  describe('userUpdateOrganization', () => {
    it('should update organization when user is owner', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      const input = { name: 'Updated Name' }
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
        role: { name: 'Owner', organizationId: 'org-123' },
      } as any)
      data.organization.update.mockResolvedValue({
        id: organizationId,
        name: 'Updated Name',
      } as any)
      const result = await service.userUpdateOrganization(userId, organizationId, input)
      expect(result.name).toBe('Updated Name')
      expect(data.organization.update).toHaveBeenCalledWith({
        where: { id: organizationId },
        data: { name: 'Updated Name' },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          organizationId,
          entityId: organizationId,
          entityType: 'Organization',
          action: 'ORGANIZATION_UPDATED',
        }),
      })
    })
    it('should throw ForbiddenException when user is not owner', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      const input = { name: 'Updated Name' }
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
        role: { name: 'Admin' },
      } as any)
      await expect(service.userUpdateOrganization(userId, organizationId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('userDeleteOrganization', () => {
    it('retries the complete transaction on a rolled-back membership conflict', async () => {
      data.organizationMember.findFirst.mockResolvedValue({
        role: { name: 'Owner', organizationId: 'org-123' },
      })
      data.organizationMember.deleteMany.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('conflict', {
          code: 'P2034',
          clientVersion: 'test',
        }),
      )

      await expect(service.userDeleteOrganization('owner', 'org-123')).resolves.toBe(true)
      expect(data.$transaction).toHaveBeenCalledTimes(2)
      expect(data.$queryRaw).toHaveBeenCalledTimes(2)
      expect(data.invite.deleteMany).toHaveBeenCalledTimes(2)
      expect(data.auditLog.create).toHaveBeenCalledTimes(1)
    })

    it.each(['P2034', 'P2003'])(
      'bounds conflict retries and does not retry other failures (%s)',
      async code => {
        data.organizationMember.findFirst.mockResolvedValue({
          role: { name: 'Owner', organizationId: 'org-123' },
        })
        const failure = new Prisma.PrismaClientKnownRequestError('failed', {
          code,
          clientVersion: 'test',
        })
        data.organizationMember.deleteMany.mockRejectedValue(failure)

        await expect(service.userDeleteOrganization('owner', 'org-123')).rejects.toBe(failure)
        expect(data.$transaction).toHaveBeenCalledTimes(code === 'P2034' ? 6 : 1)
        expect(data.auditLog.create).not.toHaveBeenCalled()
      },
    )

    it('should delete organization when user is owner', async () => {
      const order: string[] = []
      data.$queryRaw.mockImplementation(async () => order.push('lock-owners'))
      const userId = 'user-123'
      const organizationId = 'org-123'
      // Mock owner check
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
        role: { name: 'Owner', organizationId: 'org-123' },
      } as any)
      data.invite.deleteMany.mockResolvedValue({ count: 2 } as any)
      data.organizationMember.deleteMany.mockImplementation(async () => {
        order.push('delete-members')
        return { count: 5 }
      })
      data.role.deleteMany.mockResolvedValue({ count: 3 } as any)
      data.organization.delete.mockResolvedValue({} as any)
      data.user.findUnique.mockResolvedValue({
        id: userId,
        activeOrganizationId: organizationId,
      } as any)
      data.user.update.mockResolvedValue({} as any)
      const result = await service.userDeleteOrganization(userId, organizationId)
      expect(result).toBe(true)
      expect(order).toEqual(['lock-owners', 'delete-members'])
      expect(data.invite.deleteMany).toHaveBeenCalledWith({ where: { organizationId } })
      expect(data.organizationMember.deleteMany).toHaveBeenCalledWith({ where: { organizationId } })
      expect(data.role.deleteMany).toHaveBeenCalledWith({ where: { organizationId } })
      expect(data.organization.delete).toHaveBeenCalledWith({ where: { id: organizationId } })
      // Every former member's active organization, not only the caller's, in the same transaction.
      expect(data.$transaction).toHaveBeenCalled()
      expect(data.user.updateMany).toHaveBeenCalledWith({
        where: { activeOrganizationId: organizationId },
        data: { activeOrganizationId: null },
      })
    })
    it('should throw ForbiddenException when user is not owner', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      // Not an owner
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
        role: { name: 'Admin' },
      } as any)
      await expect(service.userDeleteOrganization(userId, organizationId)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('addOrganizationMember', () => {
    it('should add member when user has invite permission', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        userId: 'new-user-456',
        roleId: 'role-member',
      }
      // Has invite permission
      data.organizationMember.findFirst
        .mockResolvedValueOnce({
          role: { permissions: [{ subject: 'member', action: 'invite' }] },
        } as any)
        .mockResolvedValueOnce(null) // No existing member
      data.organizationMember.create.mockResolvedValue({ id: 'membership-789' } as any)
      const result = await service.addOrganizationMember(userId, input)
      expect(result).toBe(true)
      expect(data.organizationMember.create).toHaveBeenCalledWith({
        data: {
          userId: input.userId,
          organizationId: input.organizationId,
          roleId: input.roleId,
        },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          organizationId: 'org-123',
          entityId: 'new-user-456',
          entityType: 'OrganizationMember',
          action: 'ORGANIZATION_MEMBER_ADDED',
          changes: {
            addedUserId: 'new-user-456',
            membershipId: 'membership-789',
            roleId: 'role-member',
          },
        }),
      })
    })
    it('should throw BadRequestException if user is already a member', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        userId: 'existing-user',
        roleId: 'role-member',
      }
      data.organizationMember.findFirst
        .mockResolvedValueOnce({
          role: { permissions: [{ subject: 'member', action: 'invite' }] },
        } as any)
        .mockResolvedValueOnce({ id: 'existing-member' } as any) // Already a member
      await expect(service.addOrganizationMember(userId, input)).rejects.toThrow(
        BadRequestException,
      )
    })
  })
  describe('removeOrganizationMember', () => {
    const canRemove = { role: { permissions: [{ subject: 'member', action: 'remove' }] } }
    const input = { organizationId: 'org-123', userId: 'target-user-456' }
    const memberRow = (id: string, role: Record<string, unknown> = {}) => ({
      id,
      roleId: 'role-member',
      role: { name: 'Member', organizationId: 'org-123', ...role },
    })

    it("locks, then removes the membership and clears the member's active organization in one transaction", async () => {
      const order: string[] = []
      data.$queryRaw.mockImplementation(async () => order.push('lock'))
      data.organizationMember.findFirst.mockResolvedValueOnce(canRemove)
      data.organizationMember.findMany.mockImplementation(async () => {
        order.push('read')
        return [memberRow('member-to-delete')]
      })
      data.organizationMember.deleteMany.mockImplementation(async () => order.push('delete'))
      data.user.updateMany.mockImplementation(async () => {
        order.push('clear')
        return { count: 1 }
      })
      data.$transaction.mockImplementation(async (fn: any) => {
        order.push('begin')
        const result = await fn(data)
        order.push('commit')
        return result
      })

      await service.removeOrganizationMember('user-123', input)

      expect(data.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'target-user-456', activeOrganizationId: 'org-123' },
        data: { activeOrganizationId: null },
      })
      // Two lock statements (the account, then the organization) before anything is read.
      expect(order).toEqual(['begin', 'lock', 'lock', 'read', 'delete', 'clear', 'commit'])
    })
    it('removes every membership row the user has in the organization', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canRemove)
      data.organizationMember.findMany.mockResolvedValue([
        memberRow('member-to-delete'),
        memberRow('duplicate-row'),
      ])
      const result = await service.removeOrganizationMember('user-123', input)
      expect(result).toBe(true)
      expect(data.organizationMember.findMany).toHaveBeenCalledWith({
        where: { userId: input.userId, organizationId: input.organizationId },
        include: { role: true },
      })
      expect(data.organizationMember.deleteMany).toHaveBeenCalledWith({
        where: {
          userId: input.userId,
          organizationId: input.organizationId,
          NOT: { role: { name: 'Owner', organizationId: input.organizationId } },
        },
      })
      expect(data.organizationMember.delete).not.toHaveBeenCalled()
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-123',
          organizationId: input.organizationId,
          entityId: input.userId,
          entityType: 'OrganizationMember',
          action: 'ORGANIZATION_MEMBER_REMOVED',
          changes: { removedUserId: input.userId, membershipId: 'member-to-delete' },
        }),
      })
    })
    it('removes a member whose role is merely called Owner in another organization', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canRemove)
      data.organizationMember.findMany.mockResolvedValue([
        memberRow('member-to-delete', { name: 'Owner', organizationId: 'another-organization' }),
      ])
      await expect(service.removeOrganizationMember('user-123', input)).resolves.toBe(true)
      expect(data.organizationMember.deleteMany).toHaveBeenCalled()
    })
    it('should throw BadRequestException when trying to remove self', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canRemove)
      await expect(
        service.removeOrganizationMember('user-123', {
          organizationId: 'org-123',
          userId: 'user-123', // Same as caller
        }),
      ).rejects.toThrow(BadRequestException)
    })
    it('refuses to remove the owner, read under the lock, even from a duplicated membership', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canRemove)
      data.organizationMember.findMany.mockResolvedValue([
        memberRow('member-row'),
        memberRow('owner-row', { name: 'Owner' }),
      ])
      await expect(service.removeOrganizationMember('user-123', input)).rejects.toThrow(
        new BadRequestException('Cannot remove the organization owner'),
      )
      expect(data.$queryRaw).toHaveBeenCalledTimes(2)
      expect(data.organizationMember.deleteMany).not.toHaveBeenCalled()
    })
  })
  describe('updateOrganizationMemberRole', () => {
    const canUpdate = { role: { permissions: [{ subject: 'member', action: 'update' }] } }
    const input = { organizationId: 'org-123', userId: 'target-user', roleId: 'new-role-id' }

    it('changes the role on every membership row the user has, under the lock', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'new-role-id' }))
      data.organizationMember.findFirst.mockResolvedValueOnce(canUpdate)
      data.organizationMember.findMany.mockResolvedValue([
        {
          id: 'member-to-update',
          roleId: 'old-role-id',
          role: { name: 'Member', organizationId: 'org-123' },
        },
        {
          id: 'duplicate-row',
          roleId: 'old-role-id',
          role: { name: 'Member', organizationId: 'org-123' },
        },
      ])
      const result = await service.updateOrganizationMemberRole('user-123', input)
      expect(result).toBe(true)
      expect(data.$queryRaw).toHaveBeenCalledTimes(2)
      expect(data.organizationMember.updateMany).toHaveBeenCalledWith({
        where: { userId: 'target-user', organizationId: 'org-123' },
        data: { roleId: 'new-role-id' },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-123',
          organizationId: input.organizationId,
          entityId: input.userId,
          entityType: 'OrganizationMember',
          action: 'ORGANIZATION_MEMBER_ROLE_UPDATED',
          changes: expect.objectContaining({
            membershipId: 'member-to-update',
            roleId: { before: 'old-role-id', after: 'new-role-id' },
          }),
        }),
      })
    })
    it('refuses to change the role of the owner, read under the lock', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'new-role-id' }))
      data.organizationMember.findFirst.mockResolvedValueOnce(canUpdate)
      data.organizationMember.findMany.mockResolvedValue([
        {
          id: 'owner-row',
          roleId: 'role-owner',
          role: { name: 'Owner', organizationId: 'org-123' },
        },
      ])
      await expect(service.updateOrganizationMemberRole('user-123', input)).rejects.toThrow(
        new BadRequestException('Cannot change the role of the organization owner'),
      )
      expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
    })
  })
  describe('createOrganizationInvitation', () => {
    it('should create invitation and send email', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        email: 'newuser@example.com',
        roleId: 'role-member',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      data.invite.findFirst.mockResolvedValue(null) // No existing invitation
      data.invite.create.mockResolvedValue({
        id: 'invite-123',
        token: 'mock-token',
      } as any)
      data.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        name: 'Test Org',
      } as any)
      data.user.findUnique.mockResolvedValue({
        id: userId,
        firstName: 'John',
        displayName: 'John Doe',
        organizations: [],
      } as any)
      const result = await service.createOrganizationInvitation(userId, input)
      // The invitation id, never the token: the token goes out in the mailed link only.
      expect(result).toBe('invite-123')
      const storedToken = data.invite.create.mock.calls[0][0].data.token
      expect(storedToken).toMatch(/^[0-9a-f]{64}$/)
      expect(result).not.toBe(storedToken)
      expect(emailService.sendTemplate).toHaveBeenCalledWith(
        'newuser@example.com',
        expect.objectContaining({
          variables: expect.objectContaining({
            invitationUrl: `http://localhost:3000/accept-invitation?token=${storedToken}`,
          }),
        }),
      )
      expect(data.invite.create).toHaveBeenCalled()
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          organizationId: input.organizationId,
          entityId: 'invite-123',
          entityType: 'Invite',
          action: 'ORGANIZATION_INVITATION_CREATED',
        }),
      })
      expect(emailService.sendTemplate).toHaveBeenCalledWith(
        'newuser@example.com',
        expect.objectContaining({
          templateId: 'organization-invitation',
          variables: expect.objectContaining({
            organizationName: 'Test Org',
            inviterName: 'John',
          }),
        }),
      )
    })
    it('should throw BadRequestException if invitation already exists', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        email: 'existing@example.com',
        roleId: 'role-member',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      // Existing pending invitation
      data.invite.findFirst.mockResolvedValue({
        id: 'existing-invite',
        status: 'PENDING',
      } as any)
      await expect(service.createOrganizationInvitation(userId, input)).rejects.toThrow(
        BadRequestException,
      )
    })
    it('should reject owner invitations from non-owner admins', async () => {
      const userId = 'admin-user'
      const input = {
        organizationId: 'org-123',
        email: 'owner@example.com',
        roleId: 'role-owner',
      }
      data.organizationMember.findFirst
        .mockResolvedValueOnce({
          role: { permissions: [{ subject: 'member', action: 'invite' }] },
        } as any)
        .mockResolvedValueOnce({ role: { name: 'Admin' } } as any)
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-owner', name: 'Owner' }))

      await expect(service.createOrganizationInvitation(userId, input)).rejects.toThrow(
        'Only organization owners can assign the Owner role',
      )
      expect(data.invite.create).not.toHaveBeenCalled()
    })
  })
  describe('acceptOrganizationInvitation', () => {
    it('should accept valid invitation and add user to organization', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        token: 'valid-token',
        email: 'user@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000), // Not expired
        organizationId: 'org-123',
        roleId: 'role-member',
        organization: { id: 'org-123', name: 'Test Org' },
        role: { name: 'Member' },
      } as any)
      data.email.findFirst.mockResolvedValue({
        email: 'user@example.com',
        primary: true,
      } as any)
      data.organizationMember.findFirst.mockResolvedValue(null) // Not already a member
      data.organizationMember.create.mockResolvedValue({} as any)
      data.invite.update.mockResolvedValue({} as any)
      data.user.findUnique.mockResolvedValue({
        id: userId,
        activeOrganizationId: null,
      } as any)
      data.user.update.mockResolvedValue({} as any)
      const result = await service.acceptOrganizationInvitation(userId, input)
      expect(result.name).toBe('Test Org')
      expect(data.organizationMember.create).toHaveBeenCalled()
      // Used exactly once: only a still-pending invitation is claimed, under the lock.
      expect(data.$queryRaw).toHaveBeenCalledTimes(2)
      expect(data.invite.updateMany).toHaveBeenCalledWith({
        where: { id: 'invite-123', status: 'PENDING' },
        data: { status: 'ACCEPTED' },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          organizationId: 'org-123',
          entityId: 'invite-123',
          entityType: 'Invite',
          action: 'ORGANIZATION_INVITATION_ACCEPTED',
        }),
      })
    })
    it('should throw BadRequestException for expired invitation', async () => {
      const userId = 'user-123'
      const input = { token: 'expired-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 10000), // Expired
      } as any)
      data.invite.update.mockResolvedValue({} as any)
      await expect(service.acceptOrganizationInvitation(userId, input)).rejects.toThrow(
        BadRequestException,
      )
      // Should mark as expired
      expect(data.invite.update).toHaveBeenCalledWith({
        where: { id: 'invite-123' },
        data: { status: 'EXPIRED' },
      })
    })
    it('should throw BadRequestException if email does not match', async () => {
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
      } as any)
      data.email.findFirst.mockResolvedValue({
        email: 'different@example.com', // Different email
        primary: true,
      } as any)
      await expect(service.acceptOrganizationInvitation(userId, input)).rejects.toThrow(
        BadRequestException,
      )
    })
  })
  describe('switchActiveOrganization', () => {
    it('should switch active organization when user is a member', async () => {
      const userId = 'user-123'
      const input = { organizationId: 'org-456' }
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
      } as any)
      data.user.update.mockResolvedValue({
        id: userId,
        activeOrganizationId: 'org-456',
      } as any)
      const result = await service.switchActiveOrganization(userId, input)
      expect(result.activeOrganizationId).toBe('org-456')
      expect(data.user.update).toHaveBeenCalledWith({
        where: { id: userId },
        data: { activeOrganizationId: 'org-456' },
      })
    })
    it('should throw ForbiddenException when user is not a member', async () => {
      const userId = 'user-123'
      const input = { organizationId: 'org-456' }
      data.organizationMember.findFirst.mockResolvedValue(null) // Not a member
      await expect(service.switchActiveOrganization(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
    it('updates the auth cache: the new active organization, and no stale cached user', async () => {
      const authCache = {
        isEnabled: jest.fn().mockReturnValue(true),
        setUserActiveOrganization: jest.fn().mockResolvedValue(undefined),
        invalidateUser: jest.fn().mockResolvedValue(undefined),
      }
      const cached = new OrganizationService(
        data as never,
        {} as never,
        {} as never,
        authCache as never,
      )
      data.organizationMember.findFirst.mockResolvedValue({ id: 'member-123' } as any)
      data.user.update.mockResolvedValue({ id: 'user-123', activeOrganizationId: 'org-456' } as any)

      await cached.switchActiveOrganization('user-123', { organizationId: 'org-456' })

      expect(authCache.setUserActiveOrganization).toHaveBeenCalledWith('user-123', 'org-456')
      expect(authCache.invalidateUser).toHaveBeenCalledWith('user-123')
    })
    it('leaves the auth cache alone when the switch is refused', async () => {
      const authCache = {
        isEnabled: jest.fn().mockReturnValue(true),
        setUserActiveOrganization: jest.fn(),
        invalidateUser: jest.fn(),
      }
      const cached = new OrganizationService(
        data as never,
        {} as never,
        {} as never,
        authCache as never,
      )
      data.organizationMember.findFirst.mockResolvedValue(null)

      await expect(
        cached.switchActiveOrganization('user-123', { organizationId: 'org-456' }),
      ).rejects.toThrow(ForbiddenException)
      expect(authCache.setUserActiveOrganization).not.toHaveBeenCalled()
      expect(authCache.invalidateUser).not.toHaveBeenCalled()
    })
  })
  describe('getUserOrganizations', () => {
    it('should return all organizations for user', async () => {
      const userId = 'user-123'
      data.organizationMember.findMany.mockResolvedValue([
        {
          organization: { id: 'org-1', name: 'Org 1', logo: { id: 'logo-1' }, images: [] },
          role: { name: 'Owner', organizationId: 'org-123' },
        },
        {
          organization: { id: 'org-2', name: 'Org 2', logo: null, images: [] },
          role: { name: 'Member' },
        },
      ] as any)
      const result = await service.getUserOrganizations(userId)
      expect(result).toHaveLength(2)
      expect(result[0].name).toBe('Org 1')
      expect(result[0].logo).toEqual({ id: 'logo-1' })
      expect(result[1].name).toBe('Org 2')
      expect(data.organizationMember.findMany).toHaveBeenCalledWith({
        where: { userId },
        include: {
          organization: {
            include: {
              logo: true,
              images: true,
            },
          },
          role: true,
        },
      })
    })
  })
  describe('transferOrganizationOwnership', () => {
    const input = { organizationId: 'org-123', newOwnerUserId: 'new-owner-456' }
    const ownerRow = {
      id: 'current-owner-member',
      roleId: 'owner-role-id',
      role: { name: 'Owner', organizationId: 'org-123' },
    }
    const targetRow = (role: Record<string, unknown> = {}) => ({
      id: 'target-member',
      roleId: 'member-role-id',
      role: { name: 'Member', organizationId: 'org-123', ...role },
    })
    /** Membership rows by user, as the transfer reads them under the lock. */
    const memberships = (rows: Record<string, unknown[]>) =>
      data.organizationMember.findMany.mockImplementation(
        async ({ where }: any) => rows[where.userId] ?? [],
      )

    it("moves ownership under the lock and gives the previous owner the new owner's role", async () => {
      const order: string[] = []
      data.$queryRaw.mockImplementation(async () => order.push('lock'))
      memberships({ 'user-123': [ownerRow], 'new-owner-456': [targetRow()] })
      data.role.findFirst.mockResolvedValue({ id: 'owner-role-id', name: 'Owner' })
      data.organizationMember.updateMany.mockImplementation(async () => {
        order.push('write')
        return { count: 1 }
      })

      const result = await service.transferOrganizationOwnership('user-123', input)

      expect(result).toBe(true)
      expect(data.$transaction).toHaveBeenCalledTimes(1)
      expect(order).toEqual(['lock', 'lock', 'write', 'write'])
      expect(data.organizationMember.updateMany).toHaveBeenNthCalledWith(1, {
        where: { userId: 'new-owner-456', organizationId: 'org-123' },
        data: { roleId: 'owner-role-id' },
      })
      expect(data.organizationMember.updateMany).toHaveBeenNthCalledWith(2, {
        where: { userId: 'user-123', organizationId: 'org-123' },
        data: { roleId: 'member-role-id' },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'ORGANIZATION_OWNERSHIP_TRANSFERRED',
          changes: {
            previousOwnerUserId: 'user-123',
            newOwnerUserId: 'new-owner-456',
            previousOwnerNewRoleId: 'member-role-id',
          },
        }),
      })
    })

    it('refuses when the caller is no longer the owner once the lock is held', async () => {
      memberships({
        'user-123': [{ ...ownerRow, role: { name: 'Admin', organizationId: 'org-123' } }],
        'new-owner-456': [targetRow()],
      })
      await expect(service.transferOrganizationOwnership('user-123', input)).rejects.toThrow(
        new ForbiddenException('Only the organization owner can transfer ownership'),
      )
      expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
    })

    it('refuses a caller whose role is merely called Owner in another organization', async () => {
      memberships({
        'user-123': [{ ...ownerRow, role: { name: 'Owner', organizationId: 'another' } }],
        'new-owner-456': [targetRow()],
      })
      await expect(service.transferOrganizationOwnership('user-123', input)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('should throw BadRequestException when target user is not a member', async () => {
      memberships({ 'user-123': [ownerRow] })
      await expect(service.transferOrganizationOwnership('user-123', input)).rejects.toThrow(
        new BadRequestException('Target user is not a member of this organization'),
      )
      expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
    })

    it('should throw Error when owner role not found', async () => {
      memberships({ 'user-123': [ownerRow], 'new-owner-456': [targetRow()] })
      data.role.findFirst.mockResolvedValue(null)
      await expect(service.transferOrganizationOwnership('user-123', input)).rejects.toThrow(
        'Owner role not found for this organization',
      )
    })

    it('gives the previous owner the Admin role when the new owner held a role of another organization', async () => {
      memberships({
        'user-123': [ownerRow],
        'new-owner-456': [targetRow({ name: 'Owner', organizationId: 'another-organization' })],
      })
      data.role.findFirst.mockResolvedValue({ id: 'owner-role-id', name: 'Owner' })
      data.role.findMany.mockResolvedValue([
        { id: 'member-role', name: 'Member' },
        { id: 'admin-role', name: 'Admin' },
      ])

      await expect(service.transferOrganizationOwnership('user-123', input)).resolves.toBe(true)
      expect(data.role.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123', name: { in: ['Admin', 'Member'] } },
        select: { id: true, name: true },
      })
      expect(data.organizationMember.updateMany).toHaveBeenNthCalledWith(2, {
        where: { userId: 'user-123', organizationId: 'org-123' },
        data: { roleId: 'admin-role' },
      })
    })

    it('falls back to Member, and refuses clearly when the organization has neither role', async () => {
      memberships({
        'user-123': [ownerRow],
        'new-owner-456': [targetRow({ organizationId: 'another-organization' })],
      })
      data.role.findFirst.mockResolvedValue({ id: 'owner-role-id', name: 'Owner' })
      data.role.findMany.mockResolvedValueOnce([{ id: 'member-role', name: 'Member' }])
      await expect(service.transferOrganizationOwnership('user-123', input)).resolves.toBe(true)
      expect(data.organizationMember.updateMany).toHaveBeenLastCalledWith({
        where: { userId: 'user-123', organizationId: 'org-123' },
        data: { roleId: 'member-role' },
      })

      data.organizationMember.updateMany.mockClear()
      data.role.findMany.mockResolvedValueOnce([])
      await expect(service.transferOrganizationOwnership('user-123', input)).rejects.toThrow(
        /holds a role that is not one of this organization/,
      )
      expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
    })
  })
  describe('getOrganizationMembers', () => {
    it('should return organization members when user is a member', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValueOnce({
        id: 'member-123',
      } as any)
      data.organizationMember.findMany.mockResolvedValue([
        {
          id: 'member-1',
          user: {
            id: 'user-1',
            firstName: 'John',
            emails: [{ email: 'john@example.com', primary: true }],
          },
          role: {
            name: 'Owner',
            permissions: [{ subject: 'organization', action: 'update' }],
          },
        },
        {
          id: 'member-2',
          user: {
            id: 'user-2',
            firstName: 'Jane',
            emails: [{ email: 'jane@example.com', primary: true }],
          },
          role: {
            name: 'Member',
            permissions: [{ subject: 'member', action: 'read' }],
          },
        },
      ] as any)
      const result = await service.getOrganizationMembers(userId, organizationId)
      expect(result).toHaveLength(2)
      expect(result[0].user.firstName).toBe('John')
      expect(result[1].user.firstName).toBe('Jane')
    })
    it('should throw ForbiddenException when user is not a member', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValue(null) // Not a member
      await expect(service.getOrganizationMembers(userId, organizationId)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('getOrganizationInvitations', () => {
    it('should return pending invitations when user has permission', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'read' }] },
      } as any)
      data.invite.findMany.mockResolvedValue([
        {
          id: 'invite-1',
          email: 'invited1@example.com',
          status: 'PENDING',
          inviter: {
            id: 'inviter-1',
            firstName: 'John',
            emails: [{ email: 'john@example.com', primary: true }],
          },
          role: { name: 'Member' },
        },
        {
          id: 'invite-2',
          email: 'invited2@example.com',
          status: 'PENDING',
          inviter: {
            id: 'inviter-2',
            firstName: 'Jane',
            emails: [{ email: 'jane@example.com', primary: true }],
          },
          role: { name: 'Admin' },
        },
      ] as any)
      const result = await service.getOrganizationInvitations(userId, organizationId)
      expect(result).toHaveLength(2)
      expect(result[0].email).toBe('invited1@example.com')
      expect(result[1].email).toBe('invited2@example.com')
    })
    it('should throw ForbiddenException when user lacks permission', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'organization', action: 'update' }] }, // Wrong permission
      } as any)
      await expect(service.getOrganizationInvitations(userId, organizationId)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('getOrganizationRoles', () => {
    it('should return roles when user is a member', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'member-123',
      } as any)
      data.role.findMany.mockResolvedValue([
        {
          id: 'role-1',
          name: 'Owner',
          permissions: [{ subject: 'organization', action: 'update' }],
        },
        {
          id: 'role-2',
          name: 'Admin',
          permissions: [{ subject: 'member', action: 'invite' }],
        },
        {
          id: 'role-3',
          name: 'Member',
          permissions: [{ subject: 'member', action: 'read' }],
        },
      ] as any)
      const result = await service.getOrganizationRoles(userId, organizationId)
      expect(result).toHaveLength(3)
      expect(result[0].name).toBe('Owner')
      expect(result[1].name).toBe('Admin')
      expect(result[2].name).toBe('Member')
    })
    it('should throw ForbiddenException when user is not a member', async () => {
      const userId = 'user-123'
      const organizationId = 'org-123'
      data.organizationMember.findFirst.mockResolvedValue(null) // Not a member
      await expect(service.getOrganizationRoles(userId, organizationId)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('getInvitationDetails', () => {
    it('should return invitation details for valid token', async () => {
      const token = 'valid-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organization: { name: 'Test Org' },
        role: { name: 'Member' },
        inviter: {
          id: 'inviter-1',
          firstName: 'John',
          lastName: 'Doe',
          displayName: 'John Doe',
        },
      } as any)
      const result = await service.getInvitationDetails(token)
      expect(result.email).toBe('invited@example.com')
      expect(result.organizationName).toBe('Test Org')
      expect(result.roleName).toBe('Member')
      expect(result.inviterName).toBe('John Doe')
    })
    it('should use displayName when firstName is not available', async () => {
      const token = 'valid-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organization: { name: 'Test Org' },
        role: { name: 'Member' },
        inviter: {
          id: 'inviter-1',
          firstName: null,
          lastName: null,
          displayName: 'JohnDoe123',
        },
      } as any)
      const result = await service.getInvitationDetails(token)
      expect(result.inviterName).toBe('JohnDoe123')
    })
    it('should fall back to a generic name when the inviter has no name at all', async () => {
      // firstName, lastName and displayName are all optional on User. Returning null here would
      // fail the non-null GraphQL field and break the whole invitation page for the invitee.
      const token = 'valid-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organization: { name: 'Test Org' },
        role: { name: 'Member' },
        inviter: {
          id: 'inviter-1',
          firstName: null,
          lastName: null,
          displayName: null,
        },
      } as any)
      const result = await service.getInvitationDetails(token)
      expect(result.inviterName).toBe('A team member')
    })
    it('should throw NotFoundException when invitation not found', async () => {
      const token = 'invalid-token'
      data.invite.findUnique.mockResolvedValue(null)
      await expect(service.getInvitationDetails(token)).rejects.toThrow(NotFoundException)
    })
    it('should throw BadRequestException when invitation status is not PENDING', async () => {
      const token = 'used-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        status: 'ACCEPTED',
        organization: { name: 'Test Org' },
      } as any)
      await expect(service.getInvitationDetails(token)).rejects.toThrow(
        'This invitation has already been used or expired',
      )
    })
    it('should mark invitation as expired and throw error when expired', async () => {
      const token = 'expired-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 10000), // Expired
        organization: { name: 'Test Org' },
      } as any)
      data.invite.update.mockResolvedValue({} as any)
      await expect(service.getInvitationDetails(token)).rejects.toThrow(
        'This invitation has expired',
      )
      expect(data.invite.update).toHaveBeenCalledWith({
        where: { id: 'invite-123' },
        data: { status: 'EXPIRED' },
      })
    })
    it('should default to "Member" when role name is not available', async () => {
      const token = 'valid-token'
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organization: { name: 'Test Org' },
        role: null, // No role
        inviter: {
          id: 'inviter-1',
          firstName: 'John',
          lastName: 'Doe',
          displayName: 'John Doe',
        },
      } as any)
      const result = await service.getInvitationDetails(token)
      expect(result.roleName).toBe('Member')
    })
  })
  describe('resendOrganizationInvitation', () => {
    it('should resend invitation with new token', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        organizationId: 'org-123',
        roleId: 'role-member',
        organization: { name: 'Test Org' },
        role: { name: 'Member' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      data.invite.update.mockResolvedValue({} as any)
      data.user.findUnique.mockResolvedValue({
        id: userId,
        firstName: 'John',
        displayName: 'John Doe',
        organizations: [],
      } as any)
      const result = await service.resendOrganizationInvitation(userId, input)
      expect(result).toBe(true)
      expect(data.invite.update).toHaveBeenCalledWith({
        where: { id: 'invite-123' },
        data: expect.objectContaining({
          token: expect.any(String),
          expiresAt: expect.any(Date),
        }),
      })
      expect(emailService.sendTemplate).toHaveBeenCalledWith(
        'invited@example.com',
        expect.objectContaining({
          templateId: 'organization-invitation',
        }),
      )
    })
    it('should throw NotFoundException when invitation not found', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invalid-invite' }
      data.invite.findUnique.mockResolvedValue(null)
      await expect(service.resendOrganizationInvitation(userId, input)).rejects.toThrow(
        NotFoundException,
      )
    })
    it('should throw ForbiddenException when user lacks permission', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        organizationId: 'org-123',
        organization: { name: 'Test Org' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'organization', action: 'update' }] }, // Wrong permission
      } as any)
      await expect(service.resendOrganizationInvitation(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
    it('should throw BadRequestException when invitation is not PENDING', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'ACCEPTED', // Not pending
        organizationId: 'org-123',
        organization: { name: 'Test Org' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      await expect(service.resendOrganizationInvitation(userId, input)).rejects.toThrow(
        'Can only resend pending invitations',
      )
    })
    it('should throw Error when inviter details not found', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        organizationId: 'org-123',
        roleId: 'role-member',
        organization: { name: 'Test Org' },
        role: { name: 'Member' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      data.invite.update.mockResolvedValue({} as any)
      data.user.findUnique.mockResolvedValue(null) // Inviter not found
      await expect(service.resendOrganizationInvitation(userId, input)).rejects.toThrow(
        'Failed to fetch inviter details',
      )
    })
  })
  describe('cancelOrganizationInvitation', () => {
    it('should cancel pending invitation and record audit log', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
        organizationId: 'org-123',
        roleId: 'role-member',
        role: { name: 'Member' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      data.invite.update.mockResolvedValue({} as any)

      const result = await service.cancelOrganizationInvitation(userId, input)

      expect(result).toBe(true)
      expect(data.invite.update).toHaveBeenCalledWith({
        where: { id: 'invite-123' },
        data: { status: 'DECLINED' },
      })
      expect(data.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId,
          organizationId: 'org-123',
          entityId: 'invite-123',
          entityType: 'Invite',
          action: 'ORGANIZATION_INVITATION_CANCELLED',
          changes: expect.objectContaining({
            email: 'invited@example.com',
            status: { before: 'PENDING', after: 'DECLINED' },
          }),
        }),
      })
    })

    it('should throw NotFoundException when invitation not found', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'missing-invite' }
      data.invite.findUnique.mockResolvedValue(null)

      await expect(service.cancelOrganizationInvitation(userId, input)).rejects.toThrow(
        NotFoundException,
      )
    })

    it('should throw ForbiddenException when user lacks invite permission', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        organizationId: 'org-123',
        status: 'PENDING',
        role: { name: 'Member' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'read' }] },
      } as any)

      await expect(service.cancelOrganizationInvitation(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('should require owner to cancel Owner invitations', async () => {
      const userId = 'admin-user'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        organizationId: 'org-123',
        status: 'PENDING',
        role: { name: 'Owner', organizationId: 'org-123' },
      } as any)
      data.organizationMember.findFirst
        .mockResolvedValueOnce({
          role: { permissions: [{ subject: 'member', action: 'invite' }] },
        } as any)
        .mockResolvedValueOnce({ role: { name: 'Admin' } } as any)

      await expect(service.cancelOrganizationInvitation(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })

    it('should throw BadRequestException when invitation is not PENDING', async () => {
      const userId = 'user-123'
      const input = { invitationId: 'invite-123' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        organizationId: 'org-123',
        status: 'ACCEPTED',
        role: { name: 'Member' },
      } as any)
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)

      await expect(service.cancelOrganizationInvitation(userId, input)).rejects.toThrow(
        'Can only cancel pending invitations',
      )
    })
  })
  describe('rejectOrganizationInvitation', () => {
    it('should reject invitation and mark as DECLINED', async () => {
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        token: 'valid-token',
        email: 'user@example.com',
        status: 'PENDING',
        organizationId: 'org-123',
      } as any)
      data.email.findFirst.mockResolvedValue({
        email: 'user@example.com',
        primary: true,
      } as any)
      data.invite.update.mockResolvedValue({} as any)
      const result = await service.rejectOrganizationInvitation(userId, input)
      expect(result).toBe(true)
      expect(data.invite.update).toHaveBeenCalledWith({
        where: { id: 'invite-123' },
        data: { status: 'DECLINED' },
      })
    })
    it('should throw NotFoundException when invitation not found', async () => {
      const userId = 'user-123'
      const input = { token: 'invalid-token' }
      data.invite.findUnique.mockResolvedValue(null)
      await expect(service.rejectOrganizationInvitation(userId, input)).rejects.toThrow(
        NotFoundException,
      )
    })
    it('should throw BadRequestException when invitation is not PENDING', async () => {
      const userId = 'user-123'
      const input = { token: 'used-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        status: 'ACCEPTED', // Not pending
      } as any)
      await expect(service.rejectOrganizationInvitation(userId, input)).rejects.toThrow(
        'This invitation has already been used or expired',
      )
    })
    it('should throw BadRequestException when email does not match', async () => {
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
      } as any)
      data.email.findFirst.mockResolvedValue({
        email: 'different@example.com', // Different email
        primary: true,
      } as any)
      await expect(service.rejectOrganizationInvitation(userId, input)).rejects.toThrow(
        'This invitation was sent to a different email address',
      )
    })
    it('should throw BadRequestException when user has no email', async () => {
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'invited@example.com',
        status: 'PENDING',
      } as any)
      data.email.findFirst.mockResolvedValue(null) // No email found
      await expect(service.rejectOrganizationInvitation(userId, input)).rejects.toThrow(
        'This invitation was sent to a different email address',
      )
    })
  })
  describe('userCreateOrganization - error cases', () => {
    it('should throw Error when Owner role creation fails', async () => {
      const userId = 'user-123'
      const input = { name: 'Test Org' }
      data.organization.create.mockResolvedValue({ id: 'org-123', name: 'Test Org' } as any)
      data.permission.findMany.mockResolvedValue([])
      data.role.findFirst.mockResolvedValue(null) // Owner role not found
      await expect(service.userCreateOrganization(userId, input)).rejects.toThrow(
        'Failed to create Owner role for organization',
      )
    })
  })
  describe('addOrganizationMember - permission check', () => {
    it('should throw ForbiddenException when user lacks invite permission', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        userId: 'new-user-456',
        roleId: 'role-member',
      }
      // No invite permission
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'organization', action: 'update' }] }, // Wrong permission
      } as any)
      await expect(service.addOrganizationMember(userId, input)).rejects.toThrow(ForbiddenException)
    })
  })
  describe('removeOrganizationMember - not found case', () => {
    it('should throw NotFoundException when member not found', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce({
        role: { permissions: [{ subject: 'member', action: 'remove' }] },
      } as any)
      data.organizationMember.findMany.mockResolvedValue([])
      await expect(
        service.removeOrganizationMember('user-123', {
          organizationId: 'org-123',
          userId: 'target-user-456',
        }),
      ).rejects.toThrow(NotFoundException)
      expect(data.organizationMember.deleteMany).not.toHaveBeenCalled()
    })
    it('should throw ForbiddenException when user lacks remove permission', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        userId: 'target-user-456',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'read' }] }, // No remove permission
      } as any)
      await expect(service.removeOrganizationMember(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('updateOrganizationMemberRole - not found case', () => {
    it('should throw NotFoundException when member not found', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'new-role-id' }))
      data.organizationMember.findFirst.mockResolvedValueOnce({
        role: { permissions: [{ subject: 'member', action: 'update' }] },
      } as any)
      data.organizationMember.findMany.mockResolvedValue([])
      await expect(
        service.updateOrganizationMemberRole('user-123', {
          organizationId: 'org-123',
          userId: 'target-user',
          roleId: 'new-role-id',
        }),
      ).rejects.toThrow(NotFoundException)
      expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
    })
    it('should throw ForbiddenException when user lacks update permission', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        userId: 'target-user',
        roleId: 'new-role-id',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'read' }] }, // No update permission
      } as any)
      await expect(service.updateOrganizationMemberRole(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
  })
  describe('createOrganizationInvitation - error cases', () => {
    it('should throw ForbiddenException when user lacks invite permission', async () => {
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        email: 'newuser@example.com',
        roleId: 'role-member',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'organization', action: 'update' }] }, // Wrong permission
      } as any)
      await expect(service.createOrganizationInvitation(userId, input)).rejects.toThrow(
        ForbiddenException,
      )
    })
    it('should throw Error when organization or inviter details not found', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole())
      const userId = 'user-123'
      const input = {
        organizationId: 'org-123',
        email: 'newuser@example.com',
        roleId: 'role-member',
      }
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'invite' }] },
      } as any)
      data.invite.findFirst.mockResolvedValue(null)
      data.invite.create.mockResolvedValue({
        id: 'invite-123',
        token: 'mock-token',
      } as any)
      data.organization.findUnique.mockResolvedValue(null) // Organization not found
      data.user.findUnique.mockResolvedValue(null) // Inviter not found
      await expect(service.createOrganizationInvitation(userId, input)).rejects.toThrow(
        'Failed to fetch organization or inviter details',
      )
    })
  })
  describe('acceptOrganizationInvitation - edge cases', () => {
    it('should throw NotFoundException when invitation not found', async () => {
      const userId = 'user-123'
      const input = { token: 'invalid-token' }
      data.invite.findUnique.mockResolvedValue(null)
      await expect(service.acceptOrganizationInvitation(userId, input)).rejects.toThrow(
        NotFoundException,
      )
    })
    it('should throw BadRequestException when invitation is not PENDING', async () => {
      const userId = 'user-123'
      const input = { token: 'used-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        status: 'ACCEPTED', // Not pending
      } as any)
      await expect(service.acceptOrganizationInvitation(userId, input)).rejects.toThrow(
        'This invitation has already been used or expired',
      )
    })
    it('should throw BadRequestException when user is already a member', async () => {
      const userId = 'user-123'
      const input = { token: 'valid-token' }
      data.invite.findUnique.mockResolvedValue({
        id: 'invite-123',
        email: 'user@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organizationId: 'org-123',
        roleId: 'role-member',
        organization: { id: 'org-123', name: 'Test Org' },
        role: { name: 'Member' },
      } as any)
      data.email.findFirst.mockResolvedValue({
        email: 'user@example.com',
        primary: true,
      } as any)
      data.role.findFirst.mockResolvedValue(organizationRole())
      data.organizationMember.findFirst.mockResolvedValue({
        id: 'existing-member', // Already a member
      } as any)
      await expect(service.acceptOrganizationInvitation(userId, input)).rejects.toThrow(
        'You are already a member of this organization',
      )
      // Found under the lock, and the invitation is left unused.
      expect(data.$queryRaw).toHaveBeenCalledTimes(2)
      expect(data.invite.updateMany).not.toHaveBeenCalled()
      expect(data.organizationMember.create).not.toHaveBeenCalled()
    })
  })

  describe('organization role management', () => {
    const permission = { id: 'permission-1', subject: 'member', action: 'read' }

    it('creates a custom role within the caller grant ceiling and audits it transactionally', async () => {
      data.role.findFirst.mockResolvedValue(null)
      data.permission.findMany.mockResolvedValue([permission])
      data.user.findUnique.mockResolvedValue({
        isSuperAdmin: false,
        organizations: [{ role: { permissions: [permission] } }],
      })
      data.role.create.mockResolvedValue({
        id: 'role-custom',
        name: 'Observer',
        description: null,
        isSystem: false,
        permissions: [permission],
      })

      await expect(
        service.userCreateOrganizationRole('user-1', {
          organizationId: 'org-1',
          name: 'Observer',
          permissionKeys: ['member:read'],
        }),
      ).resolves.toMatchObject({ id: 'role-custom' })
      expect(data.permission.findMany).toHaveBeenCalledWith({
        where: { OR: [{ subject: 'member', action: 'read' }] },
      })
      expect(data.role.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organizationId: 'org-1',
            permissions: { connect: [{ id: 'permission-1' }] },
          }),
        }),
      )
      expect(data.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: 'ORGANIZATION_ROLE_CREATED' }),
        }),
      )
    })

    it('rejects permissions above the caller organization role', async () => {
      data.role.findFirst.mockResolvedValue(null)
      data.permission.findMany.mockResolvedValue([permission])
      data.user.findUnique.mockResolvedValue({
        isSuperAdmin: false,
        organizations: [{ role: { permissions: [] } }],
      })

      await expect(
        service.userCreateOrganizationRole('user-1', {
          organizationId: 'org-1',
          name: 'Observer',
          permissionKeys: ['member:read'],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException)
      expect(data.role.create).not.toHaveBeenCalled()
    })

    it('treats the legacy all:manage permission as the organization grant ceiling', async () => {
      data.role.findFirst.mockResolvedValue(null)
      data.permission.findMany.mockResolvedValue([permission])
      data.user.findUnique.mockResolvedValue({
        isSuperAdmin: false,
        organizations: [
          { role: { permissions: [{ id: 'all-manage', subject: 'all', action: 'manage' }] } },
        ],
      })
      data.role.create.mockResolvedValue({
        id: 'role-custom',
        name: 'Observer',
        description: null,
        isSystem: false,
        permissions: [permission],
      })

      await expect(
        service.userCreateOrganizationRole('user-1', {
          organizationId: 'org-1',
          name: 'Observer',
          permissionKeys: ['member:read'],
        }),
      ).resolves.toMatchObject({ id: 'role-custom' })
    })

    it('keeps default organization roles immutable', async () => {
      data.role.findFirst.mockResolvedValue({
        id: 'owner-role',
        isSystem: true,
        permissions: [],
        members: [],
        teamMembers: [],
        invites: [],
      })

      await expect(
        service.userUpdateOrganizationRole('user-1', {
          organizationId: 'org-1',
          roleId: 'owner-role',
          name: 'Different owner',
          permissionKeys: [],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException)
    })

    it('does not delete a custom role that is still assigned', async () => {
      data.role.findFirst.mockResolvedValue({
        id: 'custom-role',
        name: 'Observer',
        isSystem: false,
        permissions: [],
        members: [{ userId: 'member-1' }],
        teamMembers: [],
        invites: [],
      })
      data.user.findUnique.mockResolvedValue({
        isSuperAdmin: true,
        organizations: [],
      })

      await expect(
        service.userDeleteOrganizationRole('root-1', {
          organizationId: 'org-1',
          roleId: 'custom-role',
        }),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(data.role.delete).not.toHaveBeenCalled()
    })
  })

  describe('role assignment is bound to the organization', () => {
    const canInvite = { role: { permissions: [{ subject: 'member', action: 'invite' }] } }
    const canUpdate = { role: { permissions: [{ subject: 'member', action: 'update' }] } }
    const adminMembership = { role: { name: 'Admin', organizationId: 'org-123' } }
    const ownerMembership = { role: { name: 'Owner', organizationId: 'org-123' } }
    const addInput = { organizationId: 'org-123', userId: 'new-user', roleId: 'role-x' }
    /** The acting user as the grant ceiling reads them, holding exactly these permissions. */
    const actorWith = (...keys: string[]) => ({
      isSuperAdmin: false,
      organizations: [
        {
          role: {
            permissions: keys.map(key => {
              const [subject, action] = key.split(':')
              return { subject, action }
            }),
          },
        },
      ],
    })

    it('looks the role up inside the organization and refuses an id that is not one of its roles', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canInvite)
      // What the lookup answers for another organization's role id, or an unknown one.
      data.role.findFirst.mockResolvedValue(null)

      await expect(service.addOrganizationMember('admin-user', addInput)).rejects.toThrow(
        new BadRequestException('Role not found in this organization'),
      )
      expect(data.role.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'role-x', organizationId: 'org-123' } }),
      )
      expect(data.organizationMember.create).not.toHaveBeenCalled()
    })

    it('checks for an existing membership and inserts under one lock', async () => {
      const order: string[] = []
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x' }))
      data.organizationMember.findFirst
        .mockResolvedValueOnce(canInvite)
        .mockImplementationOnce(async () => {
          order.push('check')
          return null
        })
      data.$queryRaw.mockImplementation(async () => order.push('lock'))
      data.organizationMember.create.mockImplementation(async () => {
        order.push('insert')
        return { id: 'membership-1' }
      })
      data.$transaction.mockImplementation(async (fn: any) => {
        order.push('begin')
        const result = await fn(data)
        order.push('commit')
        return result
      })

      await expect(service.addOrganizationMember('admin-user', addInput)).resolves.toBe(true)
      expect(order).toEqual(['begin', 'lock', 'lock', 'check', 'insert', 'commit'])
    })

    it('adds nobody when the user became a member before the lock was held', async () => {
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x' }))
      data.organizationMember.findFirst
        .mockResolvedValueOnce(canInvite)
        .mockResolvedValueOnce({ id: 'membership-of-the-other-request' })

      await expect(service.addOrganizationMember('admin-user', addInput)).rejects.toThrow(
        new BadRequestException('User is already a member of this organization'),
      )
      expect(data.organizationMember.create).not.toHaveBeenCalled()
    })

    it('refuses a non-owner adding a member as Owner', async () => {
      data.organizationMember.findFirst
        .mockResolvedValueOnce(canInvite)
        .mockResolvedValueOnce(adminMembership)
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x', name: 'Owner' }))

      await expect(service.addOrganizationMember('admin-user', addInput)).rejects.toThrow(
        new ForbiddenException('Only organization owners can assign the Owner role'),
      )
      expect(data.organizationMember.create).not.toHaveBeenCalled()
    })

    it('lets an owner add a member as Owner', async () => {
      data.organizationMember.findFirst
        .mockResolvedValueOnce(canInvite)
        .mockResolvedValueOnce(ownerMembership)
        .mockResolvedValueOnce(null) // not a member yet
      data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x', name: 'Owner' }))
      data.organizationMember.create.mockResolvedValue({ id: 'membership-1' })

      const confirm = jest.fn().mockResolvedValue(undefined)

      await expect(service.addOrganizationMember('owner-user', addInput, confirm)).resolves.toBe(
        true,
      )
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(data.organizationMember.create).toHaveBeenCalledWith({
        data: { userId: 'new-user', organizationId: 'org-123', roleId: 'role-x' },
      })
    })

    describe('handing out the Owner role asks the owner to confirm their account', () => {
      const refused = new ForbiddenException('Enter your current password to confirm this change.')
      const asOwner = (permission = canInvite) => {
        data.organizationMember.findFirst
          .mockResolvedValueOnce(permission)
          .mockResolvedValueOnce(ownerMembership)
        data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x', name: 'Owner' }))
      }

      it('adds nobody as Owner when the owner does not confirm', async () => {
        asOwner()

        await expect(
          service.addOrganizationMember(
            'owner-user',
            addInput,
            jest.fn().mockRejectedValue(refused),
          ),
        ).rejects.toBe(refused)
        expect(data.organizationMember.create).not.toHaveBeenCalled()
      })

      it('adds nobody as Owner when the caller has no way to confirm', async () => {
        asOwner()

        await expect(service.addOrganizationMember('owner-user', addInput)).rejects.toThrow(
          new ForbiddenException('Assigning the Owner role needs the owner to confirm it'),
        )
        expect(data.organizationMember.create).not.toHaveBeenCalled()
      })

      it('makes no member an Owner when the owner does not confirm', async () => {
        asOwner(canUpdate)

        await expect(
          service.updateOrganizationMemberRole(
            'owner-user',
            { organizationId: 'org-123', userId: 'member-1', roleId: 'role-x' } as never,
            jest.fn().mockRejectedValue(refused),
          ),
        ).rejects.toBe(refused)
        expect(data.organizationMember.updateMany).not.toHaveBeenCalled()
      })

      it('invites nobody as Owner when the owner does not confirm', async () => {
        asOwner()

        await expect(
          service.createOrganizationInvitation(
            'owner-user',
            { organizationId: 'org-123', email: 'new@example.com', roleId: 'role-x' } as never,
            jest.fn().mockRejectedValue(refused),
          ),
        ).rejects.toBe(refused)
        expect(data.invite.create).not.toHaveBeenCalled()
      })

      it('does not renew an Owner invitation when the owner does not confirm', async () => {
        data.invite.findUnique.mockResolvedValue({
          id: 'invite-1',
          organizationId: 'org-123',
          roleId: 'role-x',
          status: 'PENDING',
        })
        asOwner()

        await expect(
          service.resendOrganizationInvitation(
            'owner-user',
            { invitationId: 'invite-1' } as never,
            jest.fn().mockRejectedValue(refused),
          ),
        ).rejects.toBe(refused)
        expect(data.invite.update).not.toHaveBeenCalled()
      })

      it('asks for nothing when the role is not the Owner role', async () => {
        data.organizationMember.findFirst
          .mockResolvedValueOnce(canInvite)
          .mockResolvedValueOnce(null)
        data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x' }))
        data.organizationMember.create.mockResolvedValue({ id: 'membership-1' })
        const confirm = jest.fn()

        await expect(service.addOrganizationMember('admin-user', addInput, confirm)).resolves.toBe(
          true,
        )
        expect(confirm).not.toHaveBeenCalled()
      })
    })

    it('refuses adding a member with a role holding a permission the caller lacks', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canInvite)
      data.role.findFirst.mockResolvedValue(
        organizationRole({
          id: 'role-x',
          name: 'Remover',
          permissions: [{ subject: 'member', action: 'remove' }],
        }),
      )
      data.user.findUnique.mockResolvedValue(actorWith('member:invite', 'member:read'))

      await expect(service.addOrganizationMember('admin-user', addInput)).rejects.toThrow(
        new ForbiddenException('You cannot grant permissions above your own organization role'),
      )
      expect(data.organizationMember.create).not.toHaveBeenCalled()
    })

    it('lets a caller add a member with a role within their own permissions', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canInvite).mockResolvedValueOnce(null)
      data.role.findFirst.mockResolvedValue(
        organizationRole({ id: 'role-x', permissions: [{ subject: 'member', action: 'read' }] }),
      )
      data.user.findUnique.mockResolvedValue(actorWith('member:invite', 'member:read'))
      data.organizationMember.create.mockResolvedValue({ id: 'membership-1' })

      await expect(service.addOrganizationMember('admin-user', addInput)).resolves.toBe(true)
    })

    it('refuses changing a member to a role that is not one of the organization', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canUpdate)
      data.role.findFirst.mockResolvedValue(null)

      await expect(
        service.updateOrganizationMemberRole('manager', {
          organizationId: 'org-123',
          userId: 'target',
          roleId: 'role-of-another-organization',
        }),
      ).rejects.toThrow(new BadRequestException('Role not found in this organization'))
      expect(data.organizationMember.update).not.toHaveBeenCalled()
    })

    it('refuses changing a member, oneself included, to a role above the caller', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canUpdate)
      data.role.findFirst.mockResolvedValue(
        organizationRole({
          id: 'role-admin',
          name: 'Admin',
          permissions: [
            { subject: 'member', action: 'update' },
            { subject: 'organization', action: 'update' },
          ],
        }),
      )
      data.user.findUnique.mockResolvedValue(actorWith('member:update'))

      await expect(
        service.updateOrganizationMemberRole('manager', {
          organizationId: 'org-123',
          userId: 'manager',
          roleId: 'role-admin',
        }),
      ).rejects.toThrow(ForbiddenException)
      expect(data.organizationMember.update).not.toHaveBeenCalled()
    })

    it('refuses an invitation carrying a role that is not one of the organization', async () => {
      data.organizationMember.findFirst.mockResolvedValueOnce(canInvite)
      data.role.findFirst.mockResolvedValue(null)

      await expect(
        service.createOrganizationInvitation('admin-user', {
          organizationId: 'org-123',
          email: 'someone@example.com',
          roleId: 'owner-role-of-another-organization',
        }),
      ).rejects.toThrow(new BadRequestException('Role not found in this organization'))
      expect(data.invite.create).not.toHaveBeenCalled()
      expect(emailService.sendTemplate).not.toHaveBeenCalled()
    })

    it('does not treat a role merely called Owner as ownership of this organization', async () => {
      data.organizationMember.findFirst.mockResolvedValue({
        role: { name: 'Owner', organizationId: 'another-organization' },
      })

      await expect(
        service.userUpdateOrganization('user-123', 'org-123', { name: 'Renamed' }),
      ).rejects.toThrow(ForbiddenException)
      await expect(service.userDeleteOrganization('user-123', 'org-123')).rejects.toThrow(
        ForbiddenException,
      )
      expect(data.organization.update).not.toHaveBeenCalled()
      expect(data.organization.delete).not.toHaveBeenCalled()
    })

    describe('using an invitation', () => {
      const pendingInvite = (overrides: Record<string, unknown> = {}) => ({
        id: 'invite-123',
        email: 'user@example.com',
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 10000),
        organizationId: 'org-123',
        roleId: 'role-x',
        organization: { id: 'org-123', name: 'Test Org' },
        role: { id: 'role-x', name: 'Owner' },
        ...overrides,
      })

      it('refuses to accept one whose role is not a role of its organization', async () => {
        data.invite.findUnique.mockResolvedValue(pendingInvite())
        data.email.findFirst.mockResolvedValue({ email: 'user@example.com', primary: true })
        data.organizationMember.findFirst.mockResolvedValue(null)
        data.role.findFirst.mockResolvedValue(null)

        await expect(
          service.acceptOrganizationInvitation('user-123', { token: 'valid-token' }),
        ).rejects.toThrow(new BadRequestException('Invitation is missing a role'))
        expect(data.role.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'role-x', organizationId: 'org-123' } }),
        )
        expect(data.organizationMember.create).not.toHaveBeenCalled()
        expect(data.invite.update).not.toHaveBeenCalled()
      })

      it('refuses to accept one with no role', async () => {
        data.invite.findUnique.mockResolvedValue(pendingInvite({ roleId: null, role: null }))
        data.email.findFirst.mockResolvedValue({ email: 'user@example.com', primary: true })
        data.organizationMember.findFirst.mockResolvedValue(null)

        await expect(
          service.acceptOrganizationInvitation('user-123', { token: 'valid-token' }),
        ).rejects.toThrow(new BadRequestException('Invitation is missing a role'))
        expect(data.role.findFirst).not.toHaveBeenCalled()
        expect(data.organizationMember.create).not.toHaveBeenCalled()
      })

      it('refuses to resend one whose role is not a role of its organization', async () => {
        data.invite.findUnique.mockResolvedValue(pendingInvite())
        data.organizationMember.findFirst.mockResolvedValueOnce(canInvite)
        data.role.findFirst.mockResolvedValue(null)

        await expect(
          service.resendOrganizationInvitation('admin-user', { invitationId: 'invite-123' }),
        ).rejects.toThrow(BadRequestException)
        expect(data.invite.update).not.toHaveBeenCalled()
        expect(emailService.sendTemplate).not.toHaveBeenCalled()
      })

      it('refuses to resend one whose role holds a permission the caller lacks', async () => {
        data.invite.findUnique.mockResolvedValue(
          pendingInvite({ role: { id: 'role-x', name: 'Billing' } }),
        )
        data.organizationMember.findFirst.mockResolvedValueOnce(canInvite)
        data.role.findFirst.mockResolvedValue(
          organizationRole({
            id: 'role-x',
            name: 'Billing',
            permissions: [{ subject: 'billing', action: 'manage' }],
          }),
        )
        data.user.findUnique.mockResolvedValue(actorWith('member:invite', 'member:read'))

        await expect(
          service.resendOrganizationInvitation('admin-user', { invitationId: 'invite-123' }),
        ).rejects.toThrow(
          new ForbiddenException('You cannot grant permissions above your own organization role'),
        )
        expect(data.invite.update).not.toHaveBeenCalled()
        expect(emailService.sendTemplate).not.toHaveBeenCalled()
      })

      it('adds nobody when the invitation was used or cancelled before the lock was held', async () => {
        data.invite.findUnique.mockResolvedValue(pendingInvite())
        data.email.findFirst.mockResolvedValue({ email: 'user@example.com', primary: true })
        data.organizationMember.findFirst.mockResolvedValue(null)
        data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x' }))
        data.invite.updateMany.mockResolvedValue({ count: 0 })

        await expect(
          service.acceptOrganizationInvitation('user-123', { token: 'valid-token' }),
        ).rejects.toThrow(
          new BadRequestException('This invitation has already been used or expired'),
        )
        expect(data.organizationMember.create).not.toHaveBeenCalled()
        expect(data.auditLog.create).not.toHaveBeenCalled()
      })

      it('lets only an owner resend an Owner invitation', async () => {
        data.invite.findUnique.mockResolvedValue(pendingInvite())
        data.organizationMember.findFirst
          .mockResolvedValueOnce(canInvite)
          .mockResolvedValueOnce(adminMembership)
        data.role.findFirst.mockResolvedValue(organizationRole({ id: 'role-x', name: 'Owner' }))

        await expect(
          service.resendOrganizationInvitation('admin-user', { invitationId: 'invite-123' }),
        ).rejects.toThrow(
          new ForbiddenException('Only organization owners can assign the Owner role'),
        )
        expect(data.invite.update).not.toHaveBeenCalled()
        expect(emailService.sendTemplate).not.toHaveBeenCalled()
      })
    })
  })

  describe('what members see of each other', () => {
    const securityFields = [
      'isSuperAdmin',
      'twoFactorEnabled',
      'twoFactorMethod',
      'emailValidated',
      'accountVerifiedAt',
      'lastSuccessfulLogin',
      'lastFailedLogin',
      'failedLoginCount',
      'lockedUntil',
      'isActive',
      'activeOrganizationId',
    ]

    it('selects a colleague profile for a member list, never the account row', async () => {
      data.user.findUnique.mockResolvedValue({ isSuperAdmin: false })
      data.organizationMember.findFirst.mockResolvedValue({ id: 'membership-1' })
      data.organizationMember.findMany.mockResolvedValue([])

      await service.getOrganizationMembers('user-123', 'org-123')

      const { include } = data.organizationMember.findMany.mock.calls[0][0]
      expect(include.user.include).toBeUndefined()
      expect(Object.keys(include.user.select).sort((a, b) => a.localeCompare(b))).toEqual([
        'avatar',
        'displayName',
        'emails',
        'firstName',
        'id',
        'lastName',
      ])
      for (const field of securityFields) expect(include.user.select).not.toHaveProperty(field)
      expect(include.user.select.emails).toEqual({
        where: { primary: true },
        select: { id: true, email: true, primary: true },
      })
    })

    it('lists invitations without their token, and the inviter as a colleague profile', async () => {
      data.organizationMember.findFirst.mockResolvedValue({
        role: { permissions: [{ subject: 'member', action: 'read' }] },
      })
      data.invite.findMany.mockResolvedValue([])

      await service.getOrganizationInvitations('user-123', 'org-123')

      const query = data.invite.findMany.mock.calls[0][0]
      expect(query.include).toBeUndefined()
      expect(query.select).not.toHaveProperty('token')
      expect(query.select).toMatchObject({ id: true, email: true, status: true, role: true })
      expect(query.select.inviter.include).toBeUndefined()
      for (const field of securityFields) {
        expect(query.select.inviter.select).not.toHaveProperty(field)
      }
    })
  })
})
