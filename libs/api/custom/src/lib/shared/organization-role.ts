import { randomInt } from 'node:crypto'
import { Prisma } from '@nestled-template/api/prisma'

/** The name of the role every organization's owners hold. */
export const OWNER_ROLE_NAME = 'Owner'

type RoleReader = {
  role: {
    findFirst(args: {
      where: { id: string; organizationId: string }
      select: typeof ORGANIZATION_ROLE_SELECT
    }): Promise<OrganizationRole | null>
  }
}

const ORGANIZATION_ROLE_SELECT = {
  id: true,
  name: true,
  organizationId: true,
  permissions: { select: { subject: true, action: true } },
} satisfies Prisma.RoleSelect

export type OrganizationRole = {
  id: string
  name: string
  organizationId: string | null
  permissions: { subject: string; action: string }[]
}

/**
 * The role, only when it belongs to the organization. Roles are per organization: an id from
 * another organization, or one that does not exist, is null here and must be refused by the
 * caller, never treated as "some ordinary role".
 */
export async function findOrganizationRole(
  data: RoleReader,
  organizationId: string,
  roleId: string,
): Promise<OrganizationRole | null> {
  return data.role.findFirst({
    where: { id: roleId, organizationId },
    select: ORGANIZATION_ROLE_SELECT,
  })
}

/**
 * Whether the role is the organization's own Owner role. The name alone is not enough: every
 * organization has a role called Owner, and only this organization's one makes an owner here.
 */
export function isOrganizationOwnerRole(
  role: { name: string; organizationId?: string | null } | null | undefined,
  organizationId: string,
): boolean {
  return role?.name === OWNER_ROLE_NAME && role.organizationId === organizationId
}

/**
 * What one organization member may see of another: who they are, nothing about how their account
 * is secured (second factor, verification, sign-in history, lockout) or what else they belong to.
 */
export const ORGANIZATION_MEMBER_USER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  displayName: true,
  avatar: {
    select: {
      id: true,
      url: true,
      publicUrl: true,
      isPublic: true,
      filename: true,
      mimeType: true,
      createdAt: true,
    },
  },
  emails: {
    where: { primary: true },
    select: { id: true, email: true, primary: true },
  },
} satisfies Prisma.UserSelect

/**
 * Serializes every change to who belongs to an organization and with which role. Call it first
 * in the transaction that adds, removes or re-roles a member or moves ownership, then read the
 * memberships again inside that transaction: what was checked before the lock may be stale.
 *
 * Accounts first, in id order, then the organization: the order account maintenance and the
 * membership triggers use, so two of these transactions never wait on each other in a cycle.
 * NO KEY UPDATE, so inserts that only reference the rows are not held up.
 */
export async function lockOrganizationMemberships(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  userIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(userIds)]
  if (ids.length > 0) {
    await tx.$queryRaw`
      SELECT id FROM "User" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR NO KEY UPDATE
    `
  }
  await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR NO KEY UPDATE`
}

/**
 * Run a membership transaction, starting it again (at most five more times, backing off) when the
 * database reports a write conflict or a deadlock (P2034). Prisma rolled everything back by then,
 * so each attempt reads the memberships afresh.
 */
export async function retryMembershipTransaction<T>(
  data: { $transaction<R>(work: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R> },
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  attempt = 0,
): Promise<T> {
  try {
    return await data.$transaction(work)
  } catch (error) {
    if (
      attempt >= 5 ||
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2034'
    ) {
      throw error
    }
    await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt + randomInt(50)))
    return retryMembershipTransaction(data, work, attempt + 1)
  }
}
