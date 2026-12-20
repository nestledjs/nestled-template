import {
  findOrganizationRole,
  isOrganizationOwnerRole,
  lockOrganizationMemberships,
  ORGANIZATION_MEMBER_USER_SELECT,
} from './organization-role'

describe('findOrganizationRole', () => {
  it('asks for the role inside the organization, with its permissions', async () => {
    const role = { id: 'role-1', name: 'Member', organizationId: 'org-1', permissions: [] }
    const findFirst = jest.fn().mockResolvedValue(role)

    await expect(findOrganizationRole({ role: { findFirst } }, 'org-1', 'role-1')).resolves.toBe(
      role,
    )
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'role-1', organizationId: 'org-1' },
      select: {
        id: true,
        name: true,
        organizationId: true,
        permissions: { select: { subject: true, action: true } },
      },
    })
  })

  it('answers null for a role the organization does not have', async () => {
    const findFirst = jest.fn().mockResolvedValue(null)
    await expect(
      findOrganizationRole({ role: { findFirst } }, 'org-1', 'role-of-another-organization'),
    ).resolves.toBeNull()
  })
})

describe('isOrganizationOwnerRole', () => {
  it('is true only for the Owner role of that organization', () => {
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: 'org-1' }, 'org-1')).toBe(true)
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: 'org-2' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: null }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Owner' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Admin', organizationId: 'org-1' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole(null, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole(undefined, 'org-1')).toBe(false)
  })
})

describe('ORGANIZATION_MEMBER_USER_SELECT', () => {
  it('names identity fields only', () => {
    expect(Object.keys(ORGANIZATION_MEMBER_USER_SELECT)).toEqual([
      'id',
      'firstName',
      'lastName',
      'displayName',
      'avatar',
      'emails',
    ])
    // Non-null in GraphQL: leaving it out would null the avatar of whoever asks for it.
    expect(ORGANIZATION_MEMBER_USER_SELECT.avatar.select.isPublic).toBe(true)
    expect(ORGANIZATION_MEMBER_USER_SELECT.emails.select).toEqual({
      id: true,
      email: true,
      primary: true,
    })
  })
})

describe('lockOrganizationMemberships', () => {
  /** The SQL text and values of each tagged-template call, in order. */
  const statements = (queryRaw: jest.Mock) =>
    queryRaw.mock.calls.map(([strings, ...values]) => ({
      sql: (strings as readonly string[]).join('?').replaceAll(/\s+/g, ' ').trim(),
      values,
    }))

  it('locks the accounts first, in id order, then the organization', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([])

    await lockOrganizationMemberships({ $queryRaw } as never, 'org-1', [
      'user-b',
      'user-a',
      'user-b',
    ])

    const [accounts, organization] = statements($queryRaw)
    expect($queryRaw).toHaveBeenCalledTimes(2)
    expect(accounts.sql).toBe('SELECT id FROM "User" WHERE id IN (?) ORDER BY id FOR NO KEY UPDATE')
    // One Prisma.join of the distinct ids.
    expect((accounts.values[0] as { values: string[] }).values).toEqual(['user-b', 'user-a'])
    expect(organization.sql).toBe('SELECT id FROM "Organization" WHERE id = ? FOR NO KEY UPDATE')
    expect(organization.values).toEqual(['org-1'])
  })

  it('locks only the organization when no account is named', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([])
    await lockOrganizationMemberships({ $queryRaw } as never, 'org-1', [])
    expect(statements($queryRaw).map(statement => statement.sql)).toEqual([
      'SELECT id FROM "Organization" WHERE id = ? FOR NO KEY UPDATE',
    ])
  })
})
