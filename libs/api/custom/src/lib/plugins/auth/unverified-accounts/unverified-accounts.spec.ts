import { Logger } from '@nestjs/common'
import {
  UnverifiedAccountCleanupService,
  msUntilNextRun,
} from './unverified-account-cleanup.service'
import {
  applyGrandfather,
  deactivateUnusedAccount,
  deleteUnusedAccount,
  deletionDate,
  endOfSignupDay,
  findGrandfatherCandidates,
  findUnusedAccounts,
  organizationHoldsData,
  protectedAccountExclusions,
  reactivateUnusedAccount,
  resetOrganizationTableCache,
  runUnverifiedAccountCleanup,
  systemAuditActorId,
  unusedAccountWhere,
  usedAfterSignupDay,
} from './unverified-accounts'

// The queries themselves run against Postgres in apps/api-e2e/src/auth/unverified-accounts.spec.ts.
// These pin the criteria and the orchestration.

const DAY = 24 * 60 * 60 * 1000
const settings = {
  deactivateDays: 7,
  deleteDays: 30,
  excludedEmailDomains: ['agents.example.com'],
}

describe('unusedAccountWhere', () => {
  it('selects never-verified password accounts with no provider, platform role or API token, created before the cutoff', () => {
    const cutoff = new Date('2026-11-06T00:00:00Z')
    expect(unusedAccountWhere(cutoff, settings)).toEqual({
      accountVerifiedAt: null,
      emailValidated: false,
      isSuperAdmin: false,
      createdAt: { lt: cutoff },
      oAuthAccounts: { none: {} },
      platformRoleAssignments: { none: {} },
      apiTokens: { none: {} },
      AND: protectedAccountExclusions(settings),
    })
  })

  it('excludes every address in, or under, an excluded domain', () => {
    expect(protectedAccountExclusions(settings)).toEqual([
      {
        emails: {
          none: {
            OR: [
              { email: { endsWith: '@agents.example.com', mode: 'insensitive' } },
              { email: { endsWith: '.agents.example.com', mode: 'insensitive' } },
            ],
          },
        },
      },
    ])
    expect(protectedAccountExclusions({ excludedEmailDomains: [] })).toEqual([])
  })
})

describe('usedAfterSignupDay', () => {
  const createdAt = new Date('2026-11-01T18:30:00Z')
  const sameDay = new Date('2026-11-01T23:59:00Z')
  const nextDay = new Date('2026-11-02T00:00:00Z')

  it('ends the signup day at the next UTC midnight', () => {
    expect(endOfSignupDay(createdAt)).toEqual(nextDay)
  })

  it('ignores activity on the signup day itself: register signs the new account in', () => {
    expect(
      usedAfterSignupDay({
        createdAt,
        lastSuccessfulLogin: sameDay,
        activeSessions: [{ createdAt, lastActiveAt: sameDay }],
      }),
    ).toBe(false)
    expect(usedAfterSignupDay({ createdAt, lastSuccessfulLogin: null, activeSessions: [] })).toBe(
      false,
    )
  })

  it('counts a real user who kept using the signup session on a later day', () => {
    expect(
      usedAfterSignupDay({
        createdAt,
        lastSuccessfulLogin: null,
        activeSessions: [{ createdAt, lastActiveAt: nextDay }],
      }),
    ).toBe(true)
  })

  it('counts a sign-in, or a new session, on a later day', () => {
    expect(
      usedAfterSignupDay({ createdAt, lastSuccessfulLogin: nextDay, activeSessions: [] }),
    ).toBe(true)
    expect(
      usedAfterSignupDay({
        createdAt,
        lastSuccessfulLogin: null,
        activeSessions: [{ createdAt: nextDay, lastActiveAt: nextDay }],
      }),
    ).toBe(true)
  })
})

describe('deletionDate', () => {
  const created = new Date('2026-11-01T03:00:00Z')

  it('is UNVERIFIED_ACCOUNT_DELETE_DAYS after signup for an account noticed on day 7', () => {
    const noticed = new Date(created.getTime() + 7 * DAY)
    expect(deletionDate({ createdAt: created }, noticed, settings)).toEqual(
      new Date(created.getTime() + 30 * DAY),
    )
  })

  it('never gives an old account less than the full notice period', () => {
    const noticed = new Date(created.getTime() + 90 * DAY)
    expect(deletionDate({ createdAt: created }, noticed, settings)).toEqual(
      new Date(noticed.getTime() + 23 * DAY),
    )
  })
})

type Row = {
  id: string
  createdAt: Date
  isActive?: boolean
  unusedAccountDeactivatedAt?: Date | null
  lastSuccessfulLogin?: Date | null
  sessions?: Array<{ createdAt: Date; lastActiveAt: Date }>
}

/** A Prisma stand-in for the sweep's listing: filters `rows` the way the where clauses would. */
function sweepDb(rows: Row[]) {
  const matches = (row: Row, where: any) => {
    if (where.createdAt?.lt && !(row.createdAt < where.createdAt.lt)) return false
    if (where.isActive !== undefined && (row.isActive ?? true) !== where.isActive) return false
    const marker = where.unusedAccountDeactivatedAt
    if (marker === null && row.unusedAccountDeactivatedAt) return false
    if (
      marker?.lte &&
      !(row.unusedAccountDeactivatedAt && row.unusedAccountDeactivatedAt <= marker.lte)
    )
      return false
    return true
  }
  const db: any = {
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        rows
          .filter(row => matches(row, where))
          .map(row => ({
            id: row.id,
            createdAt: row.createdAt,
            lastSuccessfulLogin: row.lastSuccessfulLogin ?? null,
            activeSessions: row.sessions ?? [],
            emails: [{ email: `${row.id}@x.com`, primary: true }],
          })),
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = rows.find(candidate => candidate.id === where.id && matches(candidate, where))
        return row
          ? {
              createdAt: row.createdAt,
              lastSuccessfulLogin: row.lastSuccessfulLogin ?? null,
              activeSessions: row.sessions ?? [],
              organizations: [],
            }
          : null
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.find(candidate => candidate.id === where.id)
        if (row && 'isActive' in data) {
          row.isActive = data.isActive
          row.unusedAccountDeactivatedAt = data.unusedAccountDeactivatedAt
        }
        return row
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = rows.find(
          candidate =>
            candidate.id === where.id &&
            candidate.unusedAccountDeactivatedAt === where.unusedAccountDeactivatedAt,
        )
        if (!row) return { count: 0 }
        row.isActive = data.isActive
        row.unusedAccountDeactivatedAt = data.unusedAccountDeactivatedAt
        return { count: 1 }
      }),
      delete: jest.fn(),
    },
    invite: { findMany: jest.fn().mockResolvedValue([]) },
    organizationMember: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn(),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  }
  for (const table of [
    'userSession',
    'loginAttempt',
    'securityEvent',
    'passwordHistory',
    'userPreference',
    'apiToken',
    'phoneNumber',
    'email',
    'auditLog',
    'role',
    'organization',
  ]) {
    db[table] = { deleteMany: jest.fn() }
  }
  db.$transaction = jest.fn(async (work: any) => work(db))
  return db
}

describe('runUnverifiedAccountCleanup', () => {
  const now = new Date('2026-12-06T03:00:00Z')
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY)
  const rows = (): Row[] => [
    // Deactivated and mailed 25 days ago: due for deletion.
    {
      id: 'noticed',
      createdAt: daysAgo(32),
      isActive: false,
      unusedAccountDeactivatedAt: daysAgo(25),
    },
    // Deactivated (by the sweep) only 5 days ago: not yet.
    {
      id: 'recent-notice',
      createdAt: daysAgo(40),
      isActive: false,
      unusedAccountDeactivatedAt: daysAgo(5),
    },
    // Deactivated by an admin: never the sweep's to delete.
    { id: 'admin-off', createdAt: daysAgo(60), isActive: false, unusedAccountDeactivatedAt: null },
    { id: 'week', createdAt: daysAgo(10) },
    { id: 'new', createdAt: daysAgo(2) },
    // A real user, still on the session register gave them, a week after signing up.
    {
      id: 'real',
      createdAt: daysAgo(10),
      sessions: [{ createdAt: daysAgo(10), lastActiveAt: daysAgo(1) }],
    },
  ]

  it('a dry run lists what it would do and changes nothing', async () => {
    const db = sweepDb(rows())

    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: true, now })

    expect(result).toEqual({
      dryRun: true,
      deleteCandidates: 1,
      deactivateCandidates: 1,
      deleted: 0,
      deactivated: 0,
      kept: 0,
      noticeFailed: 0,
      toDelete: [expect.objectContaining({ id: 'noticed', email: 'noticed@x.com' })],
      toDeactivate: [expect.objectContaining({ id: 'week' })],
    })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('deactivates an unused account, mails it once with its deletion date, and deletes a noticed one', async () => {
    const data = rows()
    const db = sweepDb(data)
    const notify = jest.fn().mockResolvedValue(true)

    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: false, now, notify })

    expect(result).toMatchObject({ deleted: 1, deactivated: 1, kept: 0, noticeFailed: 0 })
    expect(db.user.delete).toHaveBeenCalledWith({ where: { id: 'noticed' } })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'week' }),
      // Noticed on day 10, so the full 23-day notice runs past day 30.
      new Date(now.getTime() + 23 * DAY),
    )
    expect(data.find(row => row.id === 'week')).toMatchObject({
      isActive: false,
      unusedAccountDeactivatedAt: now,
    })
    // The real user, the admin's deactivation and the new account are left alone.
    expect(data.find(row => row.id === 'real')?.isActive ?? true).toBe(true)

    // The next run finds the account deactivated, and mails nothing again.
    notify.mockClear()
    const again = await runUnverifiedAccountCleanup(db, settings, { dryRun: false, now, notify })
    expect(again).toMatchObject({ deactivated: 0 })
    expect(notify).not.toHaveBeenCalled()
  })

  it('puts the account back when its notice cannot be sent', async () => {
    const data = rows()
    const db = sweepDb(data)
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    const result = await runUnverifiedAccountCleanup(db, settings, {
      dryRun: false,
      now,
      notify: jest.fn().mockRejectedValue(new Error('mail provider down')),
    })

    expect(result).toMatchObject({ deactivated: 0, noticeFailed: 1 })
    expect(data.find(row => row.id === 'week')).toMatchObject({
      isActive: true,
      unusedAccountDeactivatedAt: null,
    })
    warn.mockRestore()
  })

  it('refuses to deactivate without a notifier', async () => {
    await expect(
      runUnverifiedAccountCleanup(sweepDb(rows()), settings, { dryRun: false, now }),
    ).rejects.toThrow('notifier')
  })

  it('neither deletes nor deactivates an account whose organization holds data', async () => {
    const db = sweepDb(rows())
    db.organizationMember.findMany = jest.fn(async ({ where, select }: any) =>
      select.organization
        ? []
        : where.userId.in.map((userId: string) => ({ userId, organizationId: `org-${userId}` })),
    )
    db.$queryRaw = jest.fn(async (query: { sql: string }) =>
      query.sql.includes('information_schema') ? [{ table_name: 'Project' }] : [{ found: true }],
    )
    resetOrganizationTableCache()
    const notify = jest.fn().mockResolvedValue(true)

    const dryRun = await runUnverifiedAccountCleanup(db, settings, { dryRun: true, now })
    expect(dryRun).toMatchObject({ toDelete: [], toDeactivate: [], deleteCandidates: 0 })

    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: false, now, notify })

    expect(result).toMatchObject({ deleted: 0, kept: 0, deactivated: 0 })
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    resetOrganizationTableCache()
  })
})

describe('reactivateUnusedAccount', () => {
  it('reactivates only an account the sweep deactivated', async () => {
    const tx = { user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } }
    expect(await reactivateUnusedAccount(tx as any, 'user-1')).toBe(true)
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', isActive: false, unusedAccountDeactivatedAt: { not: null } },
      data: { isActive: true, deactivatedAt: null, unusedAccountDeactivatedAt: null },
    })
    tx.user.updateMany.mockResolvedValue({ count: 0 })
    expect(await reactivateUnusedAccount(tx as any, 'user-1')).toBe(false)
  })
})

describe('applyGrandfather', () => {
  it('writes only reviewed accounts still unverified and not excluded', async () => {
    const tx = {
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'a' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      email: { updateMany: jest.fn() },
    }
    const db = { $transaction: jest.fn(async (work: any) => work(tx)) }
    const now = new Date('2026-12-06T00:00:00Z')

    const count = await applyGrandfather(db as any, ['a', 'b'], settings, {
      markEmailVerified: false,
      now,
    })

    expect(count).toBe(1)
    expect(tx.user.findMany.mock.calls[0][0].where).toEqual({
      id: { in: ['a', 'b'] },
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    })
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a'] } },
      data: { accountVerifiedAt: now },
    })
    expect(tx.email.updateMany).not.toHaveBeenCalled()
  })

  it('with --mark-email-verified also verifies the primary address', async () => {
    const tx = {
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'a' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      email: { updateMany: jest.fn() },
    }
    const db = { $transaction: jest.fn(async (work: any) => work(tx)) }

    await applyGrandfather(db as any, ['a'], settings, { markEmailVerified: true })

    expect(tx.email.updateMany).toHaveBeenCalledWith({
      where: { userId: { in: ['a'] }, primary: true },
      data: { verified: true },
    })
  })

  it('writes nothing for an empty list', async () => {
    const db = { $transaction: jest.fn() }
    expect(await applyGrandfather(db as any, [], settings, { markEmailVerified: false })).toBe(0)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})

/** A ConfigService stand-in: the cleanup settings, and REQUIRE_EMAIL_VERIFICATION. */
function cleanupConfig(cleanup: unknown, requireEmailVerification?: boolean) {
  return {
    get: jest.fn((key: string) => {
      if (key === 'unverifiedAccountCleanup') return cleanup
      if (key === 'signupProtection.requireEmailVerification') return requireEmailVerification
      return undefined
    }),
  }
}

describe('UnverifiedAccountCleanupService', () => {
  const auth = () => ({ sendUnusedAccountNotice: jest.fn().mockResolvedValue(true) })

  it('does nothing unless UNVERIFIED_ACCOUNT_CLEANUP_ENABLED is on', async () => {
    const data = { user: { findMany: jest.fn() } }
    for (const configured of [undefined, { ...settings, enabled: false }]) {
      const service = new UnverifiedAccountCleanupService(
        data as any,
        { get: () => configured } as any,
        auth() as any,
      )
      expect(await service.runScheduled()).toBeNull()
    }
    expect(data.user.findMany).not.toHaveBeenCalled()
  })

  it.each([
    ['optional (the default)', undefined],
    ['required', true],
  ])(
    'runs, mails through AuthService and records an audit row whether verification is %s',
    async (_case, required) => {
      const now = Date.now()
      const data = sweepDb([{ id: 'week', createdAt: new Date(now - 10 * DAY) }])
      data.user.findFirst = jest.fn(async ({ where }: any) =>
        where.isSuperAdmin
          ? { id: 'admin-1' }
          : {
              createdAt: new Date(now - 10 * DAY),
              lastSuccessfulLogin: null,
              activeSessions: [],
              organizations: [],
            },
      )
      data.auditLog.create = jest.fn()
      const authService = auth()
      const service = new UnverifiedAccountCleanupService(
        data,
        cleanupConfig({ ...settings, enabled: true }, required) as any,
        authService as any,
      )

      const result = await service.runScheduled()

      expect(result).toMatchObject({ dryRun: false, deactivated: 1 })
      expect(authService.sendUnusedAccountNotice).toHaveBeenCalledWith('week', expect.any(Date))
      expect(data.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'UNVERIFIED_ACCOUNTS_CLEANED',
            userId: 'admin-1',
          }),
        }),
      )
    },
  )
})

describe('cleanup schedule', () => {
  afterEach(() => jest.useRealTimers())

  it('runs next at 03:00 server time', () => {
    expect(msUntilNextRun(new Date(2026, 11, 6, 2, 0, 0))).toBe(60 * 60 * 1000)
    expect(msUntilNextRun(new Date(2026, 11, 6, 3, 0, 0))).toBe(24 * 60 * 60 * 1000)
    expect(msUntilNextRun(new Date(2026, 11, 6, 4, 0, 0))).toBe(23 * 60 * 60 * 1000)
  })

  it('sets no timer unless enabled, and clears it on shutdown', () => {
    jest.useFakeTimers()
    const disabled = new UnverifiedAccountCleanupService(
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    )
    disabled.onApplicationBootstrap()
    expect(jest.getTimerCount()).toBe(0)

    // Enabled on its own: it no longer waits for REQUIRE_EMAIL_VERIFICATION.
    const enabled = new UnverifiedAccountCleanupService(
      {} as any,
      cleanupConfig({ ...settings, enabled: true }) as any,
      {} as any,
    )
    enabled.onApplicationBootstrap()
    expect(jest.getTimerCount()).toBe(1)
    enabled.onApplicationShutdown()
    expect(jest.getTimerCount()).toBe(0)
  })
})

/**
 * A Prisma stand-in for the account-level helpers: `tables` are the tables with an organizationId
 * column, `rowsIn` the ones holding a row for the organization asked about.
 */
function accountDb(options: {
  /** Whether the account still matches the criteria when read under its lock. */
  found?: boolean
  lastSuccessfulLogin?: Date
  lastActiveAt?: Date
  members?: Record<string, number>
  memberships?: string[]
  rowsIn?: string[]
  failDelete?: Error
}) {
  const tables = ['Role', 'OrganizationMember', 'AuditLog', 'Project', 'Invite']
  const createdAt = new Date('2026-10-01T10:00:00Z')
  const db: any = {
    $queryRaw: jest.fn(async (query: { sql: string }) => {
      if (query.sql.includes('information_schema'))
        return tables.map(table_name => ({ table_name }))
      if (query.sql.includes('FOR UPDATE')) return []
      const table = tables.find(name => query.sql.includes(`"${name}"`))
      return [{ found: (options.rowsIn ?? []).includes(table ?? '') }]
    }),
    user: {
      findFirst: jest.fn(async () =>
        options.found === false
          ? null
          : {
              createdAt,
              lastSuccessfulLogin: options.lastSuccessfulLogin ?? null,
              activeSessions: options.lastActiveAt
                ? [{ createdAt, lastActiveAt: options.lastActiveAt }]
                : [],
              organizations: (options.memberships ?? []).map(organizationId => ({
                organizationId,
              })),
            },
      ),
      update: jest.fn(),
      delete: jest.fn(async () => {
        if (options.failDelete) throw options.failDelete
      }),
    },
    organizationMember: {
      findMany: jest
        .fn()
        .mockResolvedValue((options.memberships ?? []).map(organizationId => ({ organizationId }))),
      groupBy: jest.fn(async () =>
        (options.memberships ?? []).map(organizationId => ({
          organizationId,
          _count: { _all: options.members?.[organizationId] ?? 1 },
        })),
      ),
      deleteMany: jest.fn(),
    },
    organization: { deleteMany: jest.fn() },
    role: { deleteMany: jest.fn() },
    auditLog: { deleteMany: jest.fn() },
    userSession: { deleteMany: jest.fn() },
    loginAttempt: { deleteMany: jest.fn() },
    securityEvent: { deleteMany: jest.fn() },
    passwordHistory: { deleteMany: jest.fn() },
    userPreference: { deleteMany: jest.fn() },
    apiToken: { deleteMany: jest.fn() },
    phoneNumber: { deleteMany: jest.fn() },
    email: { deleteMany: jest.fn() },
  }
  db.$transaction = jest.fn(async (work: any) => work(db))
  return db
}

describe('deleteUnusedAccount', () => {
  const now = new Date('2026-12-06T03:00:00Z')
  beforeEach(() => resetOrganizationTableCache())

  it('deletes the account and the organization only it belongs to', async () => {
    const db = accountDb({ memberships: ['org-1'] })

    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('deleted')

    expect(db.organization.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['org-1'] } } })
    expect(db.email.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } })
    expect(db.user.delete).toHaveBeenCalledWith({ where: { id: 'user-1' } })
    // Locked, then re-checked against the criteria at the delete cutoff, for an account the sweep
    // deactivated at least the notice period ago.
    expect(db.$queryRaw.mock.calls[0][0].sql).toContain('FOR UPDATE')
    expect(db.user.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'user-1',
      accountVerifiedAt: null,
      isActive: false,
      createdAt: { lt: new Date(now.getTime() - 30 * DAY) },
      unusedAccountDeactivatedAt: { not: null, lte: new Date(now.getTime() - 23 * DAY) },
    })
  })

  it('keeps an account that no longer matches', async () => {
    const db = accountDb({ found: false })
    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.user.delete).not.toHaveBeenCalled()
  })

  it('keeps a deactivated account whose owner was active after the signup day', async () => {
    const db = accountDb({ lastSuccessfulLogin: new Date('2026-11-20T10:00:00Z') })
    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.user.delete).not.toHaveBeenCalled()
  })

  it('keeps an account whose organization has another member', async () => {
    const db = accountDb({ memberships: ['org-1'], members: { 'org-1': 2 } })
    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.organization.deleteMany).not.toHaveBeenCalled()
  })

  it('keeps an account whose organization holds data in any table', async () => {
    const db = accountDb({ memberships: ['org-1'], rowsIn: ['Project'] })
    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.user.delete).not.toHaveBeenCalled()
  })

  it('keeps an account another table still refers to', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const db = accountDb({ failDelete: new Error('foreign key violation') })
    expect(await deleteUnusedAccount(db, 'user-1', settings, now)).toBe('kept')
    warn.mockRestore()
  })
})

describe('deactivateUnusedAccount', () => {
  const now = new Date('2026-12-06T03:00:00Z')
  beforeEach(() => resetOrganizationTableCache())

  it('deactivates and marks an account still unused under its row lock', async () => {
    const db = accountDb({})
    expect(await deactivateUnusedAccount(db, 'user-1', settings, now)).toBe(true)
    expect(db.user.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'user-1',
      isActive: true,
      unusedAccountDeactivatedAt: null,
      createdAt: { lt: new Date(now.getTime() - 7 * DAY) },
    })
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { isActive: false, deactivatedAt: now, unusedAccountDeactivatedAt: now },
    })
  })

  it('never deactivates an account used after its signup day, or holding data', async () => {
    const used = accountDb({ lastActiveAt: new Date('2026-11-30T09:00:00Z') })
    expect(await deactivateUnusedAccount(used, 'user-1', settings, now)).toBe(false)
    expect(used.user.update).not.toHaveBeenCalled()

    const holding = accountDb({ memberships: ['org-1'], rowsIn: ['Project'] })
    expect(await deactivateUnusedAccount(holding, 'user-1', settings, now)).toBe(false)
    expect(holding.user.update).not.toHaveBeenCalled()
  })
})

describe('organizationHoldsData', () => {
  beforeEach(() => resetOrganizationTableCache())

  it('ignores the rows signup creates (roles, membership, audit)', async () => {
    const db = accountDb({ rowsIn: ['Role', 'OrganizationMember', 'AuditLog'] })
    expect(await organizationHoldsData(db, 'org-1')).toBe(false)
  })

  it('finds a row in any other table', async () => {
    expect(await organizationHoldsData(accountDb({ rowsIn: ['Invite'] }), 'org-1')).toBe(true)
  })

  it('reads the table list once, and again after a failure', async () => {
    const db = accountDb({})
    db.$queryRaw.mockRejectedValueOnce(new Error('connection reset'))
    await expect(organizationHoldsData(db, 'org-1')).rejects.toThrow('connection reset')
    await organizationHoldsData(db, 'org-1')
    await organizationHoldsData(db, 'org-2')
    const listings = db.$queryRaw.mock.calls.filter((call: any) =>
      call[0].sql.includes('information_schema'),
    )
    expect(listings).toHaveLength(2)
  })
})

describe('findUnusedAccounts', () => {
  it('leaves out invited accounts, members of shared organizations and accounts used after signup', async () => {
    const created = new Date('2026-10-01T00:00:00Z')
    const db = {
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'a',
            createdAt: created,
            lastSuccessfulLogin: null,
            activeSessions: [],
            emails: [{ email: 'a@x.com', primary: true }],
          },
          {
            id: 'b',
            createdAt: created,
            lastSuccessfulLogin: null,
            activeSessions: [],
            emails: [{ email: 'B@x.com', primary: true }],
          },
          {
            id: 'c',
            createdAt: created,
            lastSuccessfulLogin: null,
            activeSessions: [],
            emails: [{ email: 'c@x.com', primary: false }],
          },
          {
            id: 'd',
            createdAt: created,
            lastSuccessfulLogin: new Date('2026-10-05T00:00:00Z'),
            activeSessions: [],
            emails: [{ email: 'd@x.com', primary: true }],
          },
        ]),
      },
      invite: { findMany: jest.fn().mockResolvedValue([{ email: 'b@x.com' }]) },
      organizationMember: {
        findMany: jest.fn().mockResolvedValue([
          { userId: 'a', organization: { _count: { members: 1 } } },
          { userId: 'c', organization: { _count: { members: 3 } } },
        ]),
      },
    }

    const accounts = await findUnusedAccounts(db as any, new Date(), settings)

    expect(accounts).toEqual([
      { id: 'a', email: 'a@x.com', createdAt: created, lastSuccessfulLogin: null },
    ])
    expect(db.invite.findMany.mock.calls[0][0].where).toMatchObject({ status: 'ACCEPTED' })
  })
})

describe('findGrandfatherCandidates', () => {
  beforeEach(() => resetOrganizationTableCache())

  it('lists signed-in accounts with data, provider accounts and invited accounts, with reasons', async () => {
    const created = new Date('2025-01-01T00:00:00Z')
    const row = (id: string, extra: object) => ({
      id,
      createdAt: created,
      lastSuccessfulLogin: null,
      emails: [{ email: `${id}@x.com`, primary: true }],
      _count: { oAuthAccounts: 0 },
      organizations: [],
      ...extra,
    })
    const db = accountDb({ memberships: ['org-worker'], rowsIn: ['Project'] })
    db.user.findMany = jest.fn().mockResolvedValue([
      row('worker', {
        lastSuccessfulLogin: created,
        organizations: [{ organizationId: 'org-worker' }],
      }),
      row('idle', { lastSuccessfulLogin: created }),
      row('provider', { _count: { oAuthAccounts: 1 } }),
      row('invited', {}),
      row('bot', {}),
    ])
    db.invite = { findMany: jest.fn().mockResolvedValue([{ email: 'invited@x.com' }]) }

    const candidates = await findGrandfatherCandidates(db, settings)

    expect(candidates.map(candidate => [candidate.id, candidate.reasons])).toEqual([
      ['worker', ['signed-in-with-data']],
      ['provider', ['login-provider']],
      ['invited', ['invited']],
    ])
    expect(db.user.findMany.mock.calls[0][0].where).toEqual({
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    })
  })
})

describe('systemAuditActorId', () => {
  it('is the oldest active super admin, or null', async () => {
    const findFirst = jest.fn().mockResolvedValueOnce({ id: 'admin-1' }).mockResolvedValueOnce(null)
    const db = { user: { findFirst } }
    expect(await systemAuditActorId(db as any)).toBe('admin-1')
    expect(await systemAuditActorId(db as any)).toBeNull()
    expect(findFirst.mock.calls[0][0]).toMatchObject({
      where: { isSuperAdmin: true, isActive: true },
      orderBy: { createdAt: 'asc' },
    })
  })
})
