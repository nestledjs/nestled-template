import { completeAccountVerification, isAwaitingEmailVerification } from './account-verification'

/**
 * A transaction stand-in over one User row, with the compare-and-set semantics Postgres gives
 * `updateMany ... where signupOrganizationName IS NOT NULL` under the row lock the verify write
 * takes: two transactions serialize on it, so the second sees the first's write.
 */
function fakeDatabase(initial: {
  accountVerifiedAt: Date | null
  signupOrganizationName: string | null
}) {
  const row = { id: 'user-1', firstName: 'Ada', isSuperAdmin: false, ...initial }
  const memberships: Array<{ id: string; organizationId: string }> = []
  const organizations: string[] = []
  const audit: string[] = []
  let lock = Promise.resolve()

  const tx = {
    user: {
      findUnique: jest.fn(async () => ({ ...row })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if ('accountVerifiedAt' in where && row.accountVerifiedAt !== null) return { count: 0 }
        if (where.signupOrganizationName && row.signupOrganizationName === null) return { count: 0 }
        Object.assign(row, data)
        return { count: 1 }
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
    },
    organizationMember: {
      findFirst: jest.fn(async () => memberships[0] ?? null),
      create: jest.fn(async ({ data }: any) => {
        memberships.push({ id: `m-${memberships.length}`, organizationId: data.organizationId })
      }),
    },
    organization: {
      create: jest.fn(async ({ data }: any) => {
        organizations.push(data.name)
        return { id: `org-${organizations.length}` }
      }),
    },
    permission: { createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    role: {
      create: jest.fn(),
      findFirst: jest.fn().mockResolvedValue({ id: 'role-owner' }),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => audit.push(data.action)) },
  }

  /** Runs `work` as one transaction, serialized on the row lock as the real verify write is. */
  const transaction = <T>(work: (client: typeof tx) => Promise<T>): Promise<T> => {
    const run = lock.then(() => work(tx))
    lock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return { row, memberships, organizations, audit, transaction }
}

describe('completeAccountVerification', () => {
  it('creates the signup organization on the first verification', async () => {
    const db = fakeDatabase({ accountVerifiedAt: null, signupOrganizationName: 'Acme' })

    const outcome = await db.transaction(tx => completeAccountVerification(tx as any, 'user-1'))

    expect(outcome).toEqual({ firstVerification: true, organizationId: 'org-1' })
    expect(db.row.accountVerifiedAt).toBeInstanceOf(Date)
    expect(db.row.signupOrganizationName).toBeNull()
    expect(db.organizations).toEqual(['Acme'])
    expect(db.memberships).toHaveLength(1)
    expect(db.audit).toEqual(['USER_REGISTERED'])
  })

  it('creates one organization when two verify clicks arrive at once', async () => {
    const db = fakeDatabase({ accountVerifiedAt: null, signupOrganizationName: 'Acme' })

    const outcomes = await Promise.all([
      db.transaction(tx => completeAccountVerification(tx as any, 'user-1')),
      db.transaction(tx => completeAccountVerification(tx as any, 'user-1')),
    ])

    expect(outcomes.map(outcome => outcome.organizationId)).toEqual(['org-1', null])
    expect(outcomes.map(outcome => outcome.firstVerification)).toEqual([true, false])
    expect(db.organizations).toEqual(['Acme'])
    expect(db.memberships).toHaveLength(1)
    expect(db.audit).toEqual(['USER_REGISTERED'])
  })

  it('creates nothing for an account that already belongs to an organization', async () => {
    const db = fakeDatabase({ accountVerifiedAt: null, signupOrganizationName: 'Acme' })
    db.memberships.push({ id: 'existing', organizationId: 'org-invited' })

    const outcome = await db.transaction(tx => completeAccountVerification(tx as any, 'user-1'))

    expect(outcome.organizationId).toBeNull()
    expect(db.organizations).toEqual([])
  })

  it('creates nothing, and keeps the first verification time, for a verified account', async () => {
    const verifiedAt = new Date('2026-01-01T00:00:00Z')
    const db = fakeDatabase({ accountVerifiedAt: verifiedAt, signupOrganizationName: null })

    const outcome = await db.transaction(tx => completeAccountVerification(tx as any, 'user-1'))

    expect(outcome).toEqual({ firstVerification: false, organizationId: null })
    expect(db.row.accountVerifiedAt).toBe(verifiedAt)
  })
})

describe('isAwaitingEmailVerification', () => {
  it('is true only for an explicit null, and never while emulating', () => {
    expect(isAwaitingEmailVerification({ accountVerifiedAt: null })).toBe(true)
    expect(isAwaitingEmailVerification({ accountVerifiedAt: new Date() })).toBe(false)
    expect(isAwaitingEmailVerification({})).toBe(false)
    expect(isAwaitingEmailVerification(null)).toBe(false)
    expect(isAwaitingEmailVerification({ accountVerifiedAt: null, isEmulating: true })).toBe(false)
  })
})
