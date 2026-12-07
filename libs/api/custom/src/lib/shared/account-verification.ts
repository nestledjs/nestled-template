import { defaultPermissions, defaultRoles, type Prisma } from '@nestled-template/api/prisma'

type Tx = Prisma.TransactionClient

/**
 * Whether the account has never verified an email (JwtStrategy, the MCP middleware, login and
 * `@RequireVerifiedEmail()` all ask). Lives in api-utils with the decorator; re-exported here.
 */
export { isAwaitingEmailVerification } from '@nestled-template/api/utils'

export type AccountVerificationOutcome = {
  /** The account had never been verified before this call. */
  firstVerification: boolean
  /** The organization created for a password signup, or null when none was created. */
  organizationId: string | null
}

/**
 * Records that the account has verified an email and, for a password signup, creates the
 * organization it asked for. Call it inside the transaction that verified the account, AFTER a
 * write that locked the User row (the token compare-and-set does): two verify clicks then
 * serialize on that lock, and the second finds `signupOrganizationName` already cleared.
 *
 * Idempotent: the organization is created at most once, only while `signupOrganizationName` is
 * still set (it is cleared by a compare-and-set in this same transaction), and never for an
 * account that already belongs to an organization.
 */
export async function completeAccountVerification(
  tx: Tx,
  userId: string,
  now: Date = new Date(),
): Promise<AccountVerificationOutcome> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      firstName: true,
      isSuperAdmin: true,
      accountVerifiedAt: true,
      signupOrganizationName: true,
    },
  })
  if (!user) return { firstVerification: false, organizationId: null }
  const firstVerification = user.accountVerifiedAt === null
  if (firstVerification) {
    await tx.user.updateMany({
      where: { id: userId, accountVerifiedAt: null },
      data: { accountVerifiedAt: now },
    })
  }
  const organizationId = await bootstrapSignupOrganization(tx, user)
  return { firstVerification, organizationId }
}

/**
 * Creates a password signup's organization, its default roles and the Owner membership, makes it
 * the active organization, and records USER_REGISTERED. Returns the organization's id, or null when
 * there was nothing to create: no pending organization name, another transaction claimed it first,
 * or the account already belongs to an organization.
 */
export async function bootstrapSignupOrganization(
  tx: Tx,
  user: { id: string; isSuperAdmin: boolean; signupOrganizationName: string | null },
): Promise<string | null> {
  const name = user.signupOrganizationName?.trim()
  if (!name) return null

  // The claim: only one transaction clears the pending name, so only one creates the organization.
  const claimed = await tx.user.updateMany({
    where: { id: user.id, signupOrganizationName: { not: null } },
    data: { signupOrganizationName: null },
  })
  if (claimed.count === 0) return null

  const membership = await tx.organizationMember.findFirst({
    where: { userId: user.id },
    select: { id: true },
  })
  if (membership) return null

  const organization = await tx.organization.create({ data: { name } })
  await createDefaultOrganizationRoles(tx, organization.id)

  const ownerRole = await tx.role.findFirst({
    where: { name: 'Owner', organizationId: organization.id },
    select: { id: true },
  })
  if (!ownerRole) {
    throw new Error('Failed to create Owner role for organization')
  }

  await tx.organizationMember.create({
    data: { userId: user.id, organizationId: organization.id, roleId: ownerRole.id },
  })
  await tx.user.update({
    where: { id: user.id },
    data: { activeOrganizationId: organization.id },
  })
  await tx.auditLog.create({
    data: {
      userId: user.id,
      organizationId: organization.id,
      entityId: user.id,
      entityType: 'User',
      action: 'USER_REGISTERED',
      changes: { organizationId: organization.id, isSuperAdmin: user.isSuperAdmin },
    },
  })
  return organization.id
}

/** The default roles (Owner, Admin, Member...) for a new organization, with their permissions. */
export async function createDefaultOrganizationRoles(
  tx: Tx,
  organizationId: string,
): Promise<void> {
  // Global permissions, created where missing (existing ones are left as they are), so this is safe
  // on a fresh database too.
  await tx.permission.createMany({ data: [...defaultPermissions], skipDuplicates: true })

  const allPermissions = await tx.permission.findMany()

  for (const roleTemplate of defaultRoles) {
    const rolePermissions = allPermissions.filter(permission =>
      roleTemplate.permissions.includes(`${permission.subject}:${permission.action}`),
    )
    const role = {
      data: {
        name: roleTemplate.name,
        description: roleTemplate.description,
        isSystem: true,
        organizationId,
        permissions: { connect: rolePermissions.map(permission => ({ id: permission.id })) },
      },
    }
    // One role at a time (typescript:S9382): queries on an interactive transaction run one at a
    // time anyway, and createMany cannot connect permissions.
    await tx.role.create(role) // NOSONAR
  }
}
