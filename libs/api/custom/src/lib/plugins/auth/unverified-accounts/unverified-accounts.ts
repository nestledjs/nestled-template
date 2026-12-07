import { Logger } from '@nestjs/common'
import { Prisma, type PrismaClient } from '@nestled-template/api/prisma'

/**
 * Account maintenance around email verification, shared by the daily unused-account sweep and the
 * two operator scripts (scripts/backfill-verified-accounts.ts, scripts/cleanup-unverified-accounts.ts).
 * Every function takes the database client, so the scripts run it without the Nest app; the one
 * step that needs the app (mailing the "keep my account" notice) is passed in as a callback.
 */

type Db = PrismaClient
type Tx = Prisma.TransactionClient

const logger = new Logger('UnverifiedAccounts')

const DAY_MS = 24 * 60 * 60 * 1000

/** Thrown inside the delete transaction to roll it back and keep the account. */
class KeepAccount extends Error {}

/**
 * Accounts neither the backfill nor the cleanup may ever touch, beyond the excluded email domains:
 * return a condition here for any field your installation uses to mark a service or agent identity
 * (`[{ isAgent: true }]`, say). The template has no such field.
 */
export function protectedAccountConditions(): Prisma.UserWhereInput[] {
  return []
}

/** Tables whose `organizationId` rows a freshly bootstrapped organization holds by itself. */
const ORGANIZATION_SCAFFOLDING_TABLES = new Set(['Role', 'OrganizationMember', 'AuditLog'])

export type MaintenanceSettings = {
  /** CLEANUP_EXCLUDED_EMAIL_DOMAINS: accounts with any address in these domains are never touched. */
  excludedEmailDomains: string[]
}

export type CleanupSettings = MaintenanceSettings & {
  deactivateDays: number
  deleteDays: number
}

export type AccountSummary = {
  id: string
  email: string | null
  createdAt: Date
  lastSuccessfulLogin: Date | null
}

export type GrandfatherCandidate = AccountSummary & {
  reasons: Array<'signed-in-with-data' | 'login-provider' | 'invited'>
}

/** What the sweep does to an account: deactivate it and mail the notice, or delete it. */
export type SweepAction = 'deactivate-and-email' | 'delete'

export type CleanupResult = {
  dryRun: boolean
  /** Deactivated unused accounts whose notice is old enough for deletion. */
  deleteCandidates: number
  /** Active unused accounts past UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS. */
  deactivateCandidates: number
  deleted: number
  /** Deactivated, and their notice mailed. */
  deactivated: number
  /** Deletion candidates left deactivated: no longer unused, or holding data, or still referred to. */
  kept: number
  /** Deactivation candidates left active because their notice could not be sent (retried next run). */
  noticeFailed: number
  /** The accounts selected for deletion, for the owner to review (the dry run prints them). */
  toDelete: AccountSummary[]
  /** The accounts selected for deactivation and the notice. */
  toDeactivate: AccountSummary[]
}

/**
 * Mails the "we deactivate unused accounts, click to keep yours" notice, with the date the account
 * will be deleted. Resolves true once it is sent, false (or a throw) when it was not: the sweep then
 * puts the account back as it was, so no account is ever deactivated without its notice.
 */
export type UnusedAccountNotifier = (account: AccountSummary, deleteOn: Date) => Promise<boolean>

/** A Prisma condition matching an address in one of `domains` or a subdomain of one. */
function inDomains(domains: string[]): Prisma.EmailWhereInput {
  return {
    OR: domains.flatMap(domain => [
      { email: { endsWith: `@${domain}`, mode: 'insensitive' as const } },
      { email: { endsWith: `.${domain}`, mode: 'insensitive' as const } },
    ]),
  }
}

/** Conditions that keep excluded-domain and protected accounts out of any maintenance query. */
export function protectedAccountExclusions(settings: MaintenanceSettings): Prisma.UserWhereInput[] {
  const exclusions: Prisma.UserWhereInput[] = protectedAccountConditions().map(condition => ({
    NOT: condition,
  }))
  if (settings.excludedEmailDomains.length > 0) {
    exclusions.push({ emails: { none: inDomains(settings.excludedEmailDomains) } })
  }
  return exclusions
}

/**
 * The part of "unused" a query can say: never verified, not a super admin, no login-provider
 * account, no platform role, no API token, created before `cutoff`, and not protected. The rest
 * (no activity after the signup day, not invited, no shared organization, no data) is checked on
 * the rows; see findUnusedAccounts.
 */
export function unusedAccountWhere(
  cutoff: Date,
  settings: MaintenanceSettings,
): Prisma.UserWhereInput {
  return {
    accountVerifiedAt: null,
    emailValidated: false,
    isSuperAdmin: false,
    createdAt: { lt: cutoff },
    oAuthAccounts: { none: {} },
    platformRoleAssignments: { none: {} },
    apiTokens: { none: {} },
    AND: protectedAccountExclusions(settings),
  }
}

/** The first instant after the (UTC) day the account was created. */
export function endOfSignupDay(createdAt: Date): Date {
  return new Date(
    Date.UTC(createdAt.getUTCFullYear(), createdAt.getUTCMonth(), createdAt.getUTCDate() + 1),
  )
}

/** The activity "unused" looks at: sign-ins and the most recently used session. */
const activitySelect = {
  createdAt: true,
  lastSuccessfulLogin: true,
  // lastActiveAt starts at the session's creation and only moves forward, so the session used
  // last also carries the latest creation time that matters.
  activeSessions: {
    select: { createdAt: true, lastActiveAt: true },
    orderBy: { lastActiveAt: 'desc' },
    take: 1,
  },
} as const

type ActivityRow = {
  createdAt: Date
  lastSuccessfulLogin: Date | null
  activeSessions: Array<{ createdAt: Date; lastActiveAt: Date }>
}

/**
 * Whether the account was used after the day it signed up: a sign-in, or a session created or
 * used, on a later day. Activity on the signup day itself does not count (register signs the new
 * account in), so a bot that signed up and left looks unused, and a person who came back does not.
 */
export function usedAfterSignupDay(row: ActivityRow): boolean {
  const dayEnd = endOfSignupDay(row.createdAt).getTime()
  if (row.lastSuccessfulLogin && row.lastSuccessfulLogin.getTime() >= dayEnd) return true
  return row.activeSessions.some(
    session => session.createdAt.getTime() >= dayEnd || session.lastActiveAt.getTime() >= dayEnd,
  )
}

const summarySelect = {
  id: true,
  createdAt: true,
  lastSuccessfulLogin: true,
  emails: { select: { email: true, primary: true } },
} as const

type SummaryRow = {
  id: string
  createdAt: Date
  lastSuccessfulLogin: Date | null
  emails: Array<{ email: string | null; primary: boolean }>
}

function summarize(row: SummaryRow): AccountSummary {
  const primary = row.emails.find(entry => entry.primary) ?? row.emails[0]
  return {
    id: row.id,
    email: primary?.email ?? null,
    createdAt: row.createdAt,
    lastSuccessfulLogin: row.lastSuccessfulLogin,
  }
}

/** The lower-cased addresses that accepted an invitation, among `emails`. */
async function acceptedInvitationEmails(db: Db | Tx, emails: string[]): Promise<Set<string>> {
  if (emails.length === 0) return new Set()
  const invites = await db.invite.findMany({
    where: { status: 'ACCEPTED', email: { in: emails, mode: 'insensitive' } },
    select: { email: true },
  })
  return new Set(invites.map(invite => invite.email.toLowerCase()))
}

/**
 * The organizations among `userIds`' memberships that have another member: such an account was
 * invited or added by someone, so it is never abandoned signup debris.
 */
async function usersSharingAnOrganization(db: Db | Tx, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, organization: { select: { _count: { select: { members: true } } } } },
  })
  return new Set(
    memberships
      .filter(membership => membership.organization._count.members > 1)
      .map(membership => membership.userId),
  )
}

/**
 * The unused accounts among those matching unusedAccountWhere(cutoff) and `extra`: not used after
 * their signup day, no accepted invitation for their address, and no organization shared with
 * anyone. Whether their organization holds data is checked separately (accountsHoldingData).
 */
export async function findUnusedAccounts(
  db: Db,
  cutoff: Date,
  settings: MaintenanceSettings,
  extra: Prisma.UserWhereInput = {},
): Promise<AccountSummary[]> {
  const rows = await db.user.findMany({
    where: { ...unusedAccountWhere(cutoff, settings), ...extra },
    select: { ...summarySelect, ...activitySelect },
    orderBy: { createdAt: 'asc' },
  })
  const unused = rows.filter(row => !usedAfterSignupDay(row))
  const allEmails = unused.flatMap(row => row.emails.flatMap(entry => entry.email ?? []))
  const invited = await acceptedInvitationEmails(db, allEmails)
  const sharing = await usersSharingAnOrganization(
    db,
    unused.map(row => row.id),
  )
  return unused
    .filter(row => !sharing.has(row.id))
    .filter(row => !row.emails.some(entry => entry.email && invited.has(entry.email.toLowerCase())))
    .map(summarize)
}

let organizationTables: Promise<string[]> | undefined

/** Every table with an `organizationId` column, product tables included, read from the database. */
function tablesWithOrganizationId(db: Db | Tx): Promise<string[]> {
  organizationTables ??= db
    .$queryRaw<Array<{ table_name: string }>>(
      Prisma.sql`SELECT DISTINCT table_name FROM information_schema.columns
        WHERE column_name = 'organizationId' AND table_schema = current_schema()`,
    )
    .then(rows => rows.map(row => row.table_name))
    .catch((error: unknown) => {
      organizationTables = undefined
      throw error
    })
  return organizationTables
}

/** Forget the cached table list (specs, and a long-running process after a migration). */
export function resetOrganizationTableCache(): void {
  organizationTables = undefined
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Whether an organization holds anything beyond what signup created for it (its default roles, its
 * one membership, its audit rows): any row, in any table with an `organizationId` column, so an
 * installation's own tables count without listing them. Used to decide that an organization is
 * empty enough to delete with its only member.
 */
export async function organizationHoldsData(db: Db | Tx, organizationId: string): Promise<boolean> {
  const tables = (await tablesWithOrganizationId(db)).filter(
    table => !ORGANIZATION_SCAFFOLDING_TABLES.has(table),
  )
  for (const table of tables) {
    // The table name comes from information_schema, quoted as an identifier; the id is a parameter.
    const [row] = await db.$queryRaw<Array<{ found: boolean }>>(
      Prisma.sql`SELECT EXISTS (SELECT 1 FROM ${Prisma.raw(quoteIdentifier(table))}
        WHERE "organizationId" = ${organizationId}) AS found`,
    )
    if (row?.found) return true
  }
  return false
}

/** Locks the User row for the rest of the transaction: a sign-in or a verify racing this waits. */
async function lockUser(tx: Tx, userId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`)
}

/**
 * Whether the account, read again under its row lock, is still unused: matches
 * unusedAccountWhere(cutoff) and `extra`, not used after its signup day, and no organization it
 * belongs to holds data or has another member.
 */
async function stillUnused(
  tx: Tx,
  userId: string,
  cutoff: Date,
  settings: MaintenanceSettings,
  extra: Prisma.UserWhereInput,
): Promise<{ organizationIds: string[] } | null> {
  const row = await tx.user.findFirst({
    where: { id: userId, ...unusedAccountWhere(cutoff, settings), ...extra },
    select: { ...activitySelect, organizations: { select: { organizationId: true } } },
  })
  if (!row || usedAfterSignupDay(row)) return null
  const organizationIds = row.organizations.map(membership => membership.organizationId)
  if (await anyOrganizationHoldsData(tx, organizationIds)) return null
  return { organizationIds }
}

/** The days between the notice and the deletion: never less than one. */
function noticeDays(settings: CleanupSettings): number {
  return Math.max(1, settings.deleteDays - settings.deactivateDays)
}

/**
 * When an account deactivated at `deactivatedAt` will be deleted: UNVERIFIED_ACCOUNT_DELETE_DAYS
 * after signup, but never sooner than the notice period after the notice (so turning the sweep on
 * for an old database still gives every account its full notice).
 */
export function deletionDate(
  account: { createdAt: Date },
  deactivatedAt: Date,
  settings: CleanupSettings,
): Date {
  const bySignup = account.createdAt.getTime() + settings.deleteDays * DAY_MS
  const byNotice = deactivatedAt.getTime() + noticeDays(settings) * DAY_MS
  return new Date(Math.max(bySignup, byNotice))
}

/** Which deactivated accounts are due for deletion at `now`. */
function deletionWhere(now: Date, settings: CleanupSettings): Prisma.UserWhereInput {
  return {
    isActive: false,
    unusedAccountDeactivatedAt: {
      not: null,
      lte: new Date(now.getTime() - noticeDays(settings) * DAY_MS),
    },
  }
}

/**
 * Deletes one unused account the sweep deactivated (and mailed) at least the notice period ago,
 * with any organization it is the only member of, in a transaction. Returns 'kept' (and changes
 * nothing) when the account is no longer unused, when an organization it belongs to has another
 * member or holds data, or when some other table still refers to it. A kept account stays
 * deactivated.
 */
export async function deleteUnusedAccount(
  db: Db,
  userId: string,
  settings: CleanupSettings,
  now: Date,
): Promise<'deleted' | 'kept'> {
  const cutoff = new Date(now.getTime() - settings.deleteDays * DAY_MS)
  try {
    return await db.$transaction(async (tx): Promise<'deleted'> => {
      // Every way out short of the delete throws KeepAccount, so nothing written here survives.
      await lockUser(tx, userId)
      const unused = await stillUnused(tx, userId, cutoff, settings, deletionWhere(now, settings))
      if (!unused) throw new KeepAccount()

      const { organizationIds } = unused
      await tx.user.update({ where: { id: userId }, data: { activeOrganizationId: null } })
      if (organizationIds.length > 0) {
        const inOrganizations = { organizationId: { in: organizationIds } }
        await tx.auditLog.deleteMany({ where: inOrganizations })
        await tx.organizationMember.deleteMany({ where: inOrganizations })
        await tx.role.deleteMany({ where: inOrganizations })
        await tx.organization.deleteMany({ where: { id: { in: organizationIds } } })
      }
      await deleteAccountRecords(tx, userId)
      await tx.user.delete({ where: { id: userId } })
      return 'deleted'
    })
  } catch (error) {
    if (error instanceof KeepAccount) return 'kept'
    // A table the sweep does not know about still refers to the account (a foreign key), or the
    // delete failed some other way. The account stays, deactivated; the next run tries again.
    logger.warn(
      `Kept unused account ${userId}: ${error instanceof Error ? error.message : 'unknown error'}`,
    )
    return 'kept'
  }
}

/**
 * Deactivates one unused account (`isActive=false`, `deactivatedAt`, `unusedAccountDeactivatedAt`)
 * after re-checking, under its row lock, that it is still unused. Deactivation also retires any
 * session or token it holds. Returns whether it was deactivated.
 */
export async function deactivateUnusedAccount(
  db: Db,
  userId: string,
  settings: CleanupSettings,
  now: Date,
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - settings.deactivateDays * DAY_MS)
  return db.$transaction(async tx => {
    await lockUser(tx, userId)
    const unused = await stillUnused(tx, userId, cutoff, settings, {
      isActive: true,
      unusedAccountDeactivatedAt: null,
    })
    if (!unused) return false
    await tx.user.update({
      where: { id: userId },
      data: { isActive: false, deactivatedAt: now, unusedAccountDeactivatedAt: now },
    })
    return true
  })
}

/**
 * Puts back an account deactivated at `deactivatedAt` whose notice could not be sent: no account is
 * deactivated without its notice. Only an account still in exactly that state is touched.
 */
async function undoDeactivation(db: Db, userId: string, deactivatedAt: Date): Promise<void> {
  await db.user.updateMany({
    where: { id: userId, isActive: false, unusedAccountDeactivatedAt: deactivatedAt },
    data: { isActive: true, deactivatedAt: null, unusedAccountDeactivatedAt: null },
  })
}

/**
 * Reactivates an account the sweep deactivated, inside the transaction that verified its email
 * (the keep link, the verification link or the code). An account deactivated any other way (an
 * admin, the owner's own deletion request) has no `unusedAccountDeactivatedAt` and is left alone.
 * Returns whether it was reactivated.
 */
export async function reactivateUnusedAccount(tx: Tx, userId: string): Promise<boolean> {
  const reactivated = await tx.user.updateMany({
    where: { id: userId, isActive: false, unusedAccountDeactivatedAt: { not: null } },
    data: { isActive: true, deactivatedAt: null, unusedAccountDeactivatedAt: null },
  })
  return reactivated.count > 0
}

/** The account's own auth records: everything that refers to a user who never signed in. */
async function deleteAccountRecords(tx: Tx, userId: string): Promise<void> {
  await tx.userSession.deleteMany({ where: { userId } })
  await tx.loginAttempt.deleteMany({ where: { userId } })
  await tx.securityEvent.deleteMany({ where: { userId } })
  await tx.passwordHistory.deleteMany({ where: { userId } })
  await tx.userPreference.deleteMany({ where: { userId } })
  await tx.apiToken.deleteMany({ where: { userId } })
  await tx.phoneNumber.deleteMany({ where: { userId } })
  await tx.email.deleteMany({ where: { userId } })
  await tx.auditLog.deleteMany({ where: { userId } })
}

/**
 * One pass of the unused-account sweep.
 *
 * An account is unused when it never verified its email, was not signed in to and had no session
 * created or used after the day it signed up, and nothing was created in its organization beyond
 * what signup made (see organizationHoldsData). Never touched: super admins, login-provider and
 * invited accounts, accounts with a platform role or an API token, members of an organization with
 * someone else in it, excluded email domains and protectedAccountConditions().
 *
 * - Active unused accounts older than UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS are deactivated, one at a
 *   time, and `notify` mails each one its "keep my account" notice. When the notice is not sent the
 *   deactivation is undone, and the next run tries again.
 * - Accounts this sweep deactivated are deleted once they are older than
 *   UNVERIFIED_ACCOUNT_DELETE_DAYS and their notice is at least the notice period old (see
 *   deletionDate), and only while they are still unused with no data; otherwise they stay
 *   deactivated.
 *
 * A dry run lists both and changes nothing (it needs no `notify`).
 */
export async function runUnverifiedAccountCleanup(
  db: Db,
  settings: CleanupSettings,
  options: { dryRun: boolean; now?: Date; notify?: UnusedAccountNotifier },
): Promise<CleanupResult> {
  const now = options.now ?? new Date()
  const deleteCutoff = new Date(now.getTime() - settings.deleteDays * DAY_MS)
  const deactivateCutoff = new Date(now.getTime() - settings.deactivateDays * DAY_MS)

  const deletable = await findUnusedAccounts(
    db,
    deleteCutoff,
    settings,
    deletionWhere(now, settings),
  )
  const deactivatable = await findUnusedAccounts(db, deactivateCutoff, settings, {
    isActive: true,
    unusedAccountDeactivatedAt: null,
  })
  // An account whose organization holds data is not unused: neither deleted nor deactivated, and
  // the dry run does not list it.
  const holdingData = await accountsHoldingData(db, [
    ...deletable.map(account => account.id),
    ...deactivatable.map(account => account.id),
  ])
  const toDelete = deletable.filter(account => !holdingData.has(account.id))
  const toDeactivate = deactivatable.filter(account => !holdingData.has(account.id))

  const result: CleanupResult = {
    dryRun: options.dryRun,
    deleteCandidates: toDelete.length,
    deactivateCandidates: toDeactivate.length,
    deleted: 0,
    deactivated: 0,
    kept: 0,
    noticeFailed: 0,
    toDelete,
    toDeactivate,
  }
  if (options.dryRun) return result
  if (toDeactivate.length > 0 && !options.notify) {
    throw new Error('The unused-account sweep needs a notifier to deactivate accounts')
  }

  // One account at a time: each is its own transaction, and a nightly pass of a few rows gains
  // nothing from holding many connections at once.
  for (const account of toDelete) {
    const outcome = await deleteUnusedAccount(db, account.id, settings, now) // NOSONAR typescript:S9382
    if (outcome === 'deleted') result.deleted++
    else result.kept++
  }

  for (const account of toDeactivate) {
    const deactivated = await deactivateUnusedAccount(db, account.id, settings, now) // NOSONAR typescript:S9382
    if (!deactivated) continue
    const sent = await sendNotice(options.notify, account, deletionDate(account, now, settings)) // NOSONAR typescript:S9382
    if (sent) {
      result.deactivated++
    } else {
      await undoDeactivation(db, account.id, now) // NOSONAR typescript:S9382
      result.noticeFailed++
    }
  }
  return result
}

/** Runs the notifier, turning a throw into "not sent" (logged). */
async function sendNotice(
  notify: UnusedAccountNotifier | undefined,
  account: AccountSummary,
  deleteOn: Date,
): Promise<boolean> {
  try {
    return (await notify?.(account, deleteOn)) === true
  } catch (error) {
    logger.warn(
      `Unused-account notice to ${account.id} not sent: ${error instanceof Error ? error.message : 'unknown error'}`,
    )
    return false
  }
}

/**
 * The accounts the grandfather backfill would mark verified: not verified yet, not protected, and
 * either signed in at least once and a member of an organization that holds data, or holding a
 * login-provider account, or invited (their address accepted an invitation).
 */
export async function findGrandfatherCandidates(
  db: Db,
  settings: MaintenanceSettings,
): Promise<GrandfatherCandidate[]> {
  const rows = await db.user.findMany({
    where: { accountVerifiedAt: null, AND: protectedAccountExclusions(settings) },
    select: {
      ...summarySelect,
      _count: { select: { oAuthAccounts: true } },
      organizations: { select: { organizationId: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  const invited = await acceptedInvitationEmails(
    db,
    rows.flatMap(row => row.emails.flatMap(entry => entry.email ?? [])),
  )

  const candidates: GrandfatherCandidate[] = []
  for (const row of rows) {
    const reasons: GrandfatherCandidate['reasons'] = []
    const organizationIds = row.organizations.map(membership => membership.organizationId)
    // Sequential on purpose (typescript:S9382): one connection for the whole dry run.
    const holdsData =
      row.lastSuccessfulLogin && (await anyOrganizationHoldsData(db, organizationIds)) // NOSONAR
    if (holdsData) {
      reasons.push('signed-in-with-data')
    }
    if (row._count.oAuthAccounts > 0) reasons.push('login-provider')
    if (row.emails.some(entry => entry.email && invited.has(entry.email.toLowerCase()))) {
      reasons.push('invited')
    }
    if (reasons.length > 0) candidates.push({ ...summarize(row), reasons })
  }
  return candidates
}

/** Among `userIds`, the accounts that belong to an organization holding data. */
async function accountsHoldingData(db: Db, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, organizationId: true },
  })
  const byUser = new Map<string, string[]>()
  for (const membership of memberships) {
    byUser.set(membership.userId, [
      ...(byUser.get(membership.userId) ?? []),
      membership.organizationId,
    ])
  }
  const holding = new Set<string>()
  for (const [userId, organizationIds] of byUser) {
    // Sequential on purpose (typescript:S9382): a nightly pass of a few rows, one connection.
    if (await anyOrganizationHoldsData(db, organizationIds)) holding.add(userId) // NOSONAR
  }
  return holding
}

/**
 * Whether any of these organizations holds real data: another member, or any row beyond the
 * scaffolding signup created (see organizationHoldsData).
 */
async function anyOrganizationHoldsData(db: Db | Tx, organizationIds: string[]): Promise<boolean> {
  if (organizationIds.length === 0) return false
  const shared = await db.organizationMember.groupBy({
    by: ['organizationId'],
    where: { organizationId: { in: organizationIds } },
    _count: { _all: true },
  })
  if (shared.some(group => group._count._all > 1)) return true
  // One at a time, and stopping at the first: on a transaction client queries run one at a time
  // anyway, and most organizations are answered by the first table that holds a row.
  for (const organizationId of organizationIds) {
    if (await organizationHoldsData(db, organizationId)) return true // NOSONAR typescript:S9382
  }
  return false
}

/**
 * Marks the reviewed accounts verified (`accountVerifiedAt`), so they keep working once
 * REQUIRE_EMAIL_VERIFICATION is on. Only accounts still unverified and not protected are written.
 * With `markEmailVerified`, their primary address is recorded as verified too (which sets
 * `emailValidated`); without it, the settings page keeps offering them a verification link.
 */
export async function applyGrandfather(
  db: Db,
  userIds: string[],
  settings: MaintenanceSettings,
  options: { markEmailVerified: boolean; now?: Date },
): Promise<number> {
  if (userIds.length === 0) return 0
  const now = options.now ?? new Date()
  return db.$transaction(async tx => {
    const where: Prisma.UserWhereInput = {
      id: { in: userIds },
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    }
    const eligible = await tx.user.findMany({ where, select: { id: true } })
    const ids = eligible.map(user => user.id)
    if (ids.length === 0) return 0
    const updated = await tx.user.updateMany({
      where: { id: { in: ids } },
      data: { accountVerifiedAt: now },
    })
    if (options.markEmailVerified) {
      await tx.email.updateMany({
        where: { userId: { in: ids }, primary: true },
        data: { verified: true },
      })
    }
    return updated.count
  })
}

/** The oldest active super admin, the actor a system job's audit row is attributed to. */
export async function systemAuditActorId(db: Db): Promise<string | null> {
  const admin = await db.user.findFirst({
    where: { isSuperAdmin: true, isActive: true },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  return admin?.id ?? null
}
