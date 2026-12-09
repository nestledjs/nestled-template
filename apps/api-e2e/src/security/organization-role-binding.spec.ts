import { beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { AxiosResponse } from 'axios'
import { TestHelpers, type GraphQLResponse, type TestUser } from '../support/test-helpers'
import { DEFAULT_TEST_PASSWORD } from '../support/factories/user.factory'
import { sql, testDatabaseUrl } from '../support/test-db'

// Organization roles are per organization, the Owner role is handed out by owners only, an
// invitation's token is never returned by the API, and a member list shows colleagues, not
// accounts. One organization with an owner, an Admin and a Member; the Admin also owns an
// organization of their own, whose roles must be worthless here.

const ADD_MEMBER = `mutation Add($input: AddOrganizationMemberInput!) { addOrganizationMember(input: $input) }`
const UPDATE_ROLE = `mutation Update($input: UpdateMemberRoleInput!) { updateOrganizationMemberRole(input: $input) }`
const INVITE = `mutation Invite($input: CreateInvitationInput!) { createOrganizationInvitation(input: $input) }`

type Errors = { message: string }[] | undefined

/** The GraphQL errors of a request, whether it answered 200 with errors or 400 (validation). */
async function errorsOf(
  request: Promise<AxiosResponse<GraphQLResponse<unknown>>>,
): Promise<Errors> {
  try {
    return (await request).data.errors
  } catch (error) {
    const response = (error as { response?: AxiosResponse<GraphQLResponse<unknown>> }).response
    if (!response) throw error
    return response.data.errors
  }
}

/** A script on a connection of its own that does not block the test: resolves with its error text, or ''. */
function sqlInBackground(statement: string, variables: Record<string, string>): Promise<string> {
  return new Promise(done => {
    const runner = spawn(process.execPath, [resolve(__dirname, '../support/sql-runner.mjs')], {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let stderr = ''
    runner.stderr.on('data', chunk => (stderr += chunk))
    runner.on('close', () => done(stderr.trim()))
    runner.stdin.end(JSON.stringify({ url: testDatabaseUrl, statement, variables }))
  })
}

function organizationOf(userId: string): string {
  return sql(
    `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'id' ORDER BY "createdAt" LIMIT 1`,
    { id: userId },
  )
}

function roleOf(organizationId: string, name: string): string {
  return sql(`SELECT id FROM "Role" WHERE "organizationId" = :'org' AND name = :'name'`, {
    org: organizationId,
    name,
  })
}

function membershipCount(userId: string, organizationId: string): string {
  return sql(
    `SELECT count(*) FROM "OrganizationMember" WHERE "userId" = :'id' AND "organizationId" = :'org'`,
    { id: userId, org: organizationId },
  )
}

describe('organization role assignment, invitation tokens and member profiles', () => {
  let owner: TestUser
  let admin: TestUser
  let member: TestUser
  let organizationId: string
  let otherOrganizationId: string
  let roles: { owner: string; admin: string; member: string }
  let otherOwnerRoleId: string

  beforeAll(async () => {
    owner = await TestHelpers.registerUser()
    admin = await TestHelpers.registerUser()
    member = await TestHelpers.registerUser()
    organizationId = organizationOf(owner.id)
    otherOrganizationId = organizationOf(admin.id)
    roles = {
      owner: roleOf(organizationId, 'Owner'),
      admin: roleOf(organizationId, 'Admin'),
      member: roleOf(organizationId, 'Member'),
    }
    otherOwnerRoleId = roleOf(otherOrganizationId, 'Owner')

    for (const [user, roleId] of [
      [admin, roles.admin],
      [member, roles.member],
    ] as const) {
      const added = await TestHelpers.authenticatedGraphql(ADD_MEMBER, owner, {
        input: { organizationId, userId: user.id, roleId },
      })
      expect(added.data.errors).toBeUndefined()
    }
  })

  describe('a role is assigned only when it belongs to the organization', () => {
    it('an Admin cannot add a member as Owner', async () => {
      const target = await TestHelpers.registerUser()
      const errors = await errorsOf(
        TestHelpers.authenticatedGraphql(ADD_MEMBER, admin, {
          input: { organizationId, userId: target.id, roleId: roles.owner },
        }),
      )
      expect(errors?.[0]?.message).toMatch(/only organization owners/i)
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })

    it('an Admin cannot add a member with a role of another organization, or an unknown role', async () => {
      const target = await TestHelpers.registerUser()
      for (const roleId of [otherOwnerRoleId, randomUUID()]) {
        const errors = await errorsOf(
          TestHelpers.authenticatedGraphql(ADD_MEMBER, admin, {
            input: { organizationId, userId: target.id, roleId },
          }),
        )
        expect(errors?.[0]?.message).toMatch(/role not found in this organization/i)
      }
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })

    it('an Admin cannot invite with a role of another organization, or as Owner', async () => {
      const email = TestHelpers.generateTestEmail('bound-invite')
      const foreign = await errorsOf(
        TestHelpers.authenticatedGraphql(INVITE, admin, {
          input: { organizationId, email, roleId: otherOwnerRoleId },
        }),
      )
      expect(foreign?.[0]?.message).toMatch(/role not found in this organization/i)
      const asOwner = await errorsOf(
        TestHelpers.authenticatedGraphql(INVITE, admin, {
          input: { organizationId, email, roleId: roles.owner },
        }),
      )
      expect(asOwner?.[0]?.message).toMatch(/only organization owners/i)
      expect(sql(`SELECT count(*) FROM "Invite" WHERE email = :'email'`, { email })).toBe('0')
    })

    it('an owner cannot change a member to a role of another organization', async () => {
      const errors = await errorsOf(
        TestHelpers.authenticatedGraphql(UPDATE_ROLE, owner, {
          input: { organizationId, userId: member.id, roleId: otherOwnerRoleId },
        }),
      )
      expect(errors?.[0]?.message).toMatch(/role not found in this organization/i)
      expect(
        sql(
          `SELECT "roleId" FROM "OrganizationMember" WHERE "userId" = :'id' AND "organizationId" = :'org'`,
          { id: member.id, org: organizationId },
        ),
      ).toBe(roles.member)
    })

    it('an Admin still adds a member with a role they may grant', async () => {
      const target = await TestHelpers.registerUser()
      const added = await TestHelpers.authenticatedGraphql<{ addOrganizationMember: boolean }>(
        ADD_MEMBER,
        admin,
        { input: { organizationId, userId: target.id, roleId: roles.member } },
      )
      expect(added.data.errors).toBeUndefined()
      expect(added.data.data.addOrganizationMember).toBe(true)
      expect(membershipCount(target.id, organizationId)).toBe('1')
    })

    it('the database refuses a membership or an invitation with a role of another organization', async () => {
      const target = await TestHelpers.registerUser()
      expect(() =>
        sql(
          `INSERT INTO "OrganizationMember" (id, "updatedAt", "userId", "organizationId", "roleId")
           VALUES (gen_random_uuid(), now(), :'user', :'org', :'role')`,
          { user: target.id, org: organizationId, role: otherOwnerRoleId },
        ),
      ).toThrow()
      expect(() =>
        sql(
          `UPDATE "OrganizationMember" SET "roleId" = :'role'
           WHERE "userId" = :'user' AND "organizationId" = :'org'`,
          { user: member.id, org: organizationId, role: otherOwnerRoleId },
        ),
      ).toThrow()
      expect(() =>
        sql(
          `INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, token, "inviterId", "organizationId", "roleId")
           VALUES (gen_random_uuid(), now(), now() + interval '1 day', :'email', :'token', :'user', :'org', :'role')`,
          {
            email: TestHelpers.generateTestEmail('trigger'),
            token: randomUUID(),
            user: owner.id,
            org: organizationId,
            role: otherOwnerRoleId,
          },
        ),
      ).toThrow()
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })
  })

  describe('the invitation token', () => {
    it('is not what creating an invitation returns, and no invitation field carries it', async () => {
      const email = TestHelpers.generateTestEmail('secret-invite')
      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, admin, { input: { organizationId, email, roleId: roles.member } })
      expect(invited.data.errors).toBeUndefined()
      const invitationId = invited.data.data.createOrganizationInvitation
      const token = TestHelpers.invitationTokenFor(invitationId)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      expect(invitationId).not.toBe(token)

      // The field does not exist: asking for it is refused before anything runs.
      const asked = await errorsOf(
        TestHelpers.authenticatedGraphql(
          `query Q($organizationId: String!) { organizationInvitations(organizationId: $organizationId) { id token } }`,
          member,
          { organizationId },
        ),
      )
      expect(asked?.[0]?.message).toMatch(/cannot query field "token"/i)

      const listed = await TestHelpers.authenticatedGraphql<{
        organizationInvitations: { id: string; email: string }[]
      }>(
        `query Q($organizationId: String!) {
          organizationInvitations(organizationId: $organizationId) {
            id email status expiresAt role { id name } inviter { id firstName lastName }
          }
        }`,
        member,
        { organizationId },
      )
      expect(listed.data.errors).toBeUndefined()
      expect(listed.data.data.organizationInvitations.map(invite => invite.id)).toContain(
        invitationId,
      )
      expect(JSON.stringify(listed.data)).not.toContain(token)

      // The mailed link still works for the invitee.
      const details = await TestHelpers.graphql<{ getInvitationDetails: { email: string } }>(
        `query D($token: String!) { getInvitationDetails(token: $token) { email } }`,
        { token },
      )
      expect(details.data.data.getInvitationDetails.email).toBe(email)
    })
  })

  describe('a member list', () => {
    it('shows who the colleagues are', async () => {
      const listed = await TestHelpers.authenticatedGraphql<{
        userOrganizationMembers: {
          userId: string
          user: { id: string; firstName: string; emails: { email: string; primary: boolean }[] }
          role: { name: string }
        }[]
      }>(
        `query M($organizationId: String!) {
          userOrganizationMembers(organizationId: $organizationId) {
            id userId roleId createdAt
            user { id firstName lastName displayName emails { id email primary } }
            role { id name }
          }
        }`,
        member,
        { organizationId },
      )
      expect(listed.data.errors).toBeUndefined()
      const ownerRow = listed.data.data.userOrganizationMembers.find(row => row.userId === owner.id)
      expect(ownerRow?.role.name).toBe('Owner')
      expect(ownerRow?.user.emails).toEqual([
        expect.objectContaining({ email: owner.email, primary: true }),
      ])
    })

    it('does not carry how a colleague secures or uses their account', async () => {
      // The owner has signed in and verified, so the columns hold values to leak.
      expect(
        sql(
          `SELECT "lastSuccessfulLogin" IS NOT NULL AND "accountVerifiedAt" IS NOT NULL
             AND "activeOrganizationId" IS NOT NULL FROM "User" WHERE id = :'id'`,
          { id: owner.id },
        ),
      ).toBe('t')

      const nullable = await TestHelpers.authenticatedGraphql<{
        userOrganizationMembers: { user: Record<string, unknown> }[]
      }>(
        `query M($organizationId: String!) {
          userOrganizationMembers(organizationId: $organizationId) {
            user { id lastSuccessfulLogin lastFailedLogin lockedUntil accountVerifiedAt activeOrganizationId }
          }
        }`,
        member,
        { organizationId },
      )
      expect(nullable.data.errors).toBeUndefined()
      for (const row of nullable.data.data.userOrganizationMembers) {
        expect(row.user).toEqual({
          id: expect.any(String),
          lastSuccessfulLogin: null,
          lastFailedLogin: null,
          lockedUntil: null,
          accountVerifiedAt: null,
          activeOrganizationId: null,
        })
      }

      for (const field of [
        'isSuperAdmin',
        'twoFactorEnabled',
        'twoFactorMethod',
        'failedLoginCount',
        'emailValidated',
        'isActive',
        'emails { verified }',
      ]) {
        const response = await TestHelpers.authenticatedGraphql<{
          userOrganizationMembers: { user: unknown }[] | null
        }>(
          `query M($organizationId: String!) {
            userOrganizationMembers(organizationId: $organizationId) { user { ${field} } }
          }`,
          member,
          { organizationId },
        )
        // A non-null field that was not loaded: an error, and no value anywhere in the answer.
        expect(response.data.errors, field).toBeDefined()
        expect(JSON.stringify(response.data.data ?? null), field).not.toMatch(/true|false|NONE|\d/)
      }
    })
  })

  describe('grant ceiling through the API', () => {
    it('an Admin invites another Admin', async () => {
      const email = TestHelpers.generateTestEmail('admin-invites-admin')
      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, admin, { input: { organizationId, email, roleId: roles.admin } })
      expect(invited.data.errors).toBeUndefined()
      expect(
        sql(`SELECT "roleId" FROM "Invite" WHERE id = :'id'`, {
          id: invited.data.data.createOrganizationInvitation,
        }),
      ).toBe(roles.admin)
    })

    it('a member who may invite cannot resend an invitation for a role above their own', async () => {
      // A custom role that may invite and read, held by a new member.
      const created = await TestHelpers.authenticatedGraphql<{
        userCreateOrganizationRole: { id: string }
      }>(
        `mutation R($input: CreateOrganizationRoleInput!) { userCreateOrganizationRole(input: $input) { id } }`,
        owner,
        {
          input: {
            organizationId,
            name: `Inviter ${randomUUID().slice(0, 8)}`,
            // Everything the Member role holds, plus inviting: enough to invite Members only.
            permissionKeys: [
              'member:invite',
              'member:read',
              'organization:read',
              'role:read',
              'team:read',
            ],
          },
        },
      )
      expect(created.data.errors).toBeUndefined()
      const inviterRoleId = created.data.data.userCreateOrganizationRole.id
      const inviter = await TestHelpers.registerUser()
      const added = await TestHelpers.authenticatedGraphql(ADD_MEMBER, owner, {
        input: { organizationId, userId: inviter.id, roleId: inviterRoleId },
      })
      expect(added.data.errors).toBeUndefined()

      // The owner's invitation for an Admin: more than the inviter role holds.
      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, owner, {
        input: {
          organizationId,
          email: TestHelpers.generateTestEmail('above-ceiling'),
          roleId: roles.admin,
        },
      })
      expect(invited.data.errors).toBeUndefined()
      const invitationId = invited.data.data.createOrganizationInvitation
      const tokenBefore = TestHelpers.invitationTokenFor(invitationId)

      const RESEND = `mutation Resend($input: ResendInvitationInput!) { resendOrganizationInvitation(input: $input) }`
      const refused = await errorsOf(
        TestHelpers.authenticatedGraphql(RESEND, inviter, { input: { invitationId } }),
      )
      expect(refused?.[0]?.message).toMatch(/cannot grant permissions above your own/i)
      expect(TestHelpers.invitationTokenFor(invitationId)).toBe(tokenBefore)

      // Within its own permissions the same member resends, and so does the owner here.
      const own = await TestHelpers.authenticatedGraphql<{ createOrganizationInvitation: string }>(
        INVITE,
        inviter,
        {
          input: {
            organizationId,
            email: TestHelpers.generateTestEmail('within-ceiling'),
            roleId: roles.member,
          },
        },
      )
      expect(own.data.errors).toBeUndefined()
      const resent = await TestHelpers.authenticatedGraphql(RESEND, inviter, {
        input: { invitationId: own.data.data.createOrganizationInvitation },
      })
      expect(resent.data.errors).toBeUndefined()
      const byOwner = await TestHelpers.authenticatedGraphql(RESEND, owner, {
        input: { invitationId },
      })
      expect(byOwner.data.errors).toBeUndefined()
      expect(TestHelpers.invitationTokenFor(invitationId)).not.toBe(tokenBefore)
    })
  })

  describe('one membership per user', () => {
    it('adding the same user many times at once creates one membership', async () => {
      const target = await TestHelpers.registerUser()
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          errorsOf(
            TestHelpers.authenticatedGraphql(ADD_MEMBER, owner, {
              input: { organizationId, userId: target.id, roleId: roles.member },
            }),
          ),
        ),
      )
      expect(results.filter(errors => errors === undefined)).toHaveLength(1)
      expect(membershipCount(target.id, organizationId)).toBe('1')
    })

    it('accepting the same invitation many times at once, while being added, creates one membership', async () => {
      const invitee = await TestHelpers.registerUser()
      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, owner, {
        input: { organizationId, email: invitee.email, roleId: roles.member },
      })
      expect(invited.data.errors).toBeUndefined()
      const token = TestHelpers.invitationTokenFor(invited.data.data.createOrganizationInvitation)

      const ACCEPT = `mutation Accept($input: AcceptInvitationInput!) { acceptOrganizationInvitation(input: $input) { id } }`
      const results = await Promise.all([
        ...Array.from({ length: 6 }, () =>
          errorsOf(TestHelpers.authenticatedGraphql(ACCEPT, invitee, { input: { token } })),
        ),
        errorsOf(
          TestHelpers.authenticatedGraphql(ADD_MEMBER, owner, {
            input: { organizationId, userId: invitee.id, roleId: roles.member },
          }),
        ),
      ])
      expect(results.filter(errors => errors === undefined)).toHaveLength(1)
      expect(membershipCount(invitee.id, organizationId)).toBe('1')
    })

    it('removing or re-roling a member acts on every row they have', async () => {
      const target = await TestHelpers.registerUser()
      // Two rows for one user, as a double submit could leave them before this release.
      for (let row = 0; row < 2; row++) {
        sql(
          `INSERT INTO "OrganizationMember" (id, "updatedAt", "userId", "organizationId", "roleId")
           VALUES (gen_random_uuid(), now(), :'user', :'org', :'role')`,
          { user: target.id, org: organizationId, role: roles.member },
        )
      }
      expect(membershipCount(target.id, organizationId)).toBe('2')

      const changed = await TestHelpers.authenticatedGraphql(UPDATE_ROLE, owner, {
        input: { organizationId, userId: target.id, roleId: roles.admin },
      })
      expect(changed.data.errors).toBeUndefined()
      expect(
        sql(
          `SELECT count(*) FROM "OrganizationMember"
           WHERE "userId" = :'user' AND "organizationId" = :'org' AND "roleId" = :'role'`,
          { user: target.id, org: organizationId, role: roles.admin },
        ),
      ).toBe('2')

      const removed = await TestHelpers.authenticatedGraphql(
        `mutation Remove($input: RemoveOrganizationMemberInput!) { removeOrganizationMember(input: $input) }`,
        owner,
        { input: { organizationId, userId: target.id } },
      )
      expect(removed.data.errors).toBeUndefined()
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })

    it('two ownership transfers at once leave exactly one owner', async () => {
      const founder = await TestHelpers.registerUser()
      const org = organizationOf(founder.id)
      const ownerRoleId = roleOf(org, 'Owner')
      const candidates = [await TestHelpers.registerUser(), await TestHelpers.registerUser()]
      for (const candidate of candidates) {
        const added = await TestHelpers.authenticatedGraphql(ADD_MEMBER, founder, {
          input: { organizationId: org, userId: candidate.id, roleId: roleOf(org, 'Member') },
        })
        expect(added.data.errors).toBeUndefined()
      }

      // A transfer is confirmed with the owner's password, so both requests carry it.
      const TRANSFER = `mutation T($input: TransferOwnershipInput!, $confirmation: AccountConfirmationInput) {
        transferOrganizationOwnership(input: $input, confirmation: $confirmation)
      }`
      const results = await Promise.all(
        candidates.map(candidate =>
          errorsOf(
            TestHelpers.authenticatedGraphql(TRANSFER, founder, {
              input: { organizationId: org, newOwnerUserId: candidate.id },
              confirmation: { currentPassword: DEFAULT_TEST_PASSWORD },
            }),
          ),
        ),
      )
      expect(results.filter(errors => errors === undefined)).toHaveLength(1)
      expect(
        sql(
          `SELECT count(*) FROM "OrganizationMember" WHERE "organizationId" = :'org' AND "roleId" = :'role'`,
          { org, role: ownerRoleId },
        ),
      ).toBe('1')
    })
  })

  describe('an invitation stored with a role of another organization', () => {
    // The state a deployment could hold from before the binding existed. The trigger refuses to
    // write it now, so the row is planted with the trigger off, inside one transaction.
    function plantForeignRoleInvitation(email: string): string {
      const token = `${randomUUID()}${randomUUID()}`.replaceAll('-', '')
      sql(
        `BEGIN;
         ALTER TABLE "Invite" DISABLE TRIGGER "Invite_role_binding";
         INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, token, "inviterId", "organizationId", "roleId")
         VALUES (gen_random_uuid(), now(), now() + interval '1 day', :'email', :'token', :'inviter', :'org', :'role');
         ALTER TABLE "Invite" ENABLE TRIGGER "Invite_role_binding";
         COMMIT;`,
        { email, token, inviter: admin.id, org: organizationId, role: otherOwnerRoleId },
      )
      return token
    }

    it('cannot be used to register: no account, no membership', async () => {
      const email = TestHelpers.generateTestEmail('foreign-role-register')
      const token = plantForeignRoleInvitation(email)

      const errors = await errorsOf(
        TestHelpers.graphql(
          `mutation R($input: RegisterWithInvitationInput!) { registerWithInvitation(input: $input) { token status } }`,
          {
            input: {
              invitationToken: token,
              email,
              firstName: 'Foreign',
              lastName: 'Role',
              password: 'SecurePass123!',
            },
          },
        ),
      )
      expect(errors?.[0]?.message).toMatch(/invitation is missing a role/i)
      expect(
        sql(`SELECT count(*) FROM "Email" WHERE lower(email) = lower(:'email')`, { email }),
      ).toBe('0')
      expect(sql(`SELECT status FROM "Invite" WHERE token = :'token'`, { token })).toBe('PENDING')
    })

    it('cannot be accepted by an existing account', async () => {
      const invitee = await TestHelpers.registerUser()
      const token = plantForeignRoleInvitation(invitee.email)

      const errors = await errorsOf(
        TestHelpers.authenticatedGraphql(
          `mutation Accept($input: AcceptInvitationInput!) { acceptOrganizationInvitation(input: $input) { id } }`,
          invitee,
          { input: { token } },
        ),
      )
      expect(errors?.[0]?.message).toMatch(/invitation is missing a role/i)
      expect(membershipCount(invitee.id, organizationId)).toBe('0')
    })
  })

  describe('the database keeps roles, members and teams in one organization', () => {
    it('refuses moving a membership or an invitation to another organization', async () => {
      expect(() =>
        sql(
          `UPDATE "OrganizationMember" SET "organizationId" = :'other'
           WHERE "userId" = :'user' AND "organizationId" = :'org'`,
          { other: otherOrganizationId, user: member.id, org: organizationId },
        ),
      ).toThrow(/does not belong to this organization/)

      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, owner, {
        input: {
          organizationId,
          email: TestHelpers.generateTestEmail('moved-invite'),
          roleId: roles.member,
        },
      })
      expect(invited.data.errors).toBeUndefined()
      expect(() =>
        sql(`UPDATE "Invite" SET "organizationId" = :'other' WHERE id = :'id'`, {
          other: otherOrganizationId,
          id: invited.data.data.createOrganizationInvitation,
        }),
      ).toThrow(/does not belong to this organization/)
    })

    it('refuses moving a role that is in use to another organization', async () => {
      expect(() =>
        sql(`UPDATE "Role" SET "organizationId" = :'other' WHERE id = :'role'`, {
          other: otherOrganizationId,
          role: roles.member,
        }),
      ).toThrow(/cannot move to another organization/)
      expect(
        sql(`SELECT "organizationId" FROM "Role" WHERE id = :'role'`, { role: roles.member }),
      ).toBe(organizationId)
    })

    const insertRole = (roleOrganizationId: string) => {
      const roleId = randomUUID()
      sql(`INSERT INTO "Role" (id, name, "organizationId") VALUES (:'id', :'name', :'org')`, {
        id: roleId,
        name: `Binding ${roleId}`,
        org: roleOrganizationId,
      })
      return roleId
    }
    const insertInvite = (roleId: string) =>
      sql(
        `INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, "inviterId", "organizationId", "roleId")
         VALUES (gen_random_uuid(), now(), now() + interval '1 day', :'email', :'inviter', :'org', :'role')`,
        {
          email: TestHelpers.generateTestEmail('binding-invite'),
          inviter: owner.id,
          org: organizationId,
          role: roleId,
        },
      )

    it('lets a role that is in use be detached from its organization', async () => {
      // What deleting an organization does to its roles (ON DELETE SET NULL): not a move.
      const roleId = insertRole(organizationId)
      insertInvite(roleId)
      sql(`UPDATE "Role" SET "organizationId" = NULL WHERE id = :'role'`, { role: roleId })
      expect(sql(`SELECT "organizationId" FROM "Role" WHERE id = :'role'`, { role: roleId })).toBe(
        '',
      )
    })

    it('does not let a role move away while a write that uses it is being checked', async () => {
      const roleId = insertRole(organizationId)
      // Another connection moves the still unused role and holds its transaction open.
      const move = sqlInBackground(
        `BEGIN;
         UPDATE "Role" SET "organizationId" = :'other' WHERE id = :'role';
         SELECT pg_sleep(1.5);
         COMMIT;`,
        { other: otherOrganizationId, role: roleId },
      )
      await new Promise(done => setTimeout(done, 500))
      // The invitation waits for the move, then sees the role is no longer this organization's.
      expect(() => insertInvite(roleId)).toThrow(/does not belong to this organization/)
      expect(await move).toBe('')
      expect(sql(`SELECT count(*) FROM "Invite" WHERE "roleId" = :'role'`, { role: roleId })).toBe(
        '0',
      )
    })

    it('refuses a team member whose role belongs to another organization, and moving such a team', async () => {
      const teamId = randomUUID()
      sql(
        `INSERT INTO "Team" (id, "updatedAt", name, "organizationId") VALUES (:'team', now(), 'Binding', :'org')`,
        { team: teamId, org: organizationId },
      )
      const insertTeamMember = (roleId: string) =>
        sql(
          `INSERT INTO "TeamMember" (id, "updatedAt", "teamId", "userId", "roleId")
           VALUES (gen_random_uuid(), now(), :'team', :'user', :'role')`,
          { team: teamId, user: member.id, role: roleId },
        )
      expect(() => insertTeamMember(otherOwnerRoleId)).toThrow(
        /does not belong to the organization of this team/,
      )
      insertTeamMember(roles.member)
      expect(() =>
        sql(`UPDATE "TeamMember" SET "roleId" = :'role' WHERE "teamId" = :'team'`, {
          role: otherOwnerRoleId,
          team: teamId,
        }),
      ).toThrow(/does not belong to the organization of this team/)
      expect(() =>
        sql(`UPDATE "Team" SET "organizationId" = :'other' WHERE id = :'team'`, {
          other: otherOrganizationId,
          team: teamId,
        }),
      ).toThrow(/cannot move to another organization/)
    })
  })

  describe('Organization.members, the field on an organization', () => {
    const MEMBERS_OF = (userFields: string) => `query {
      myOrganizations { id members { userId role { name } user { ${userFields} } } }
    }`
    const usersIn = (data: unknown) =>
      (
        (data as { myOrganizations?: { members?: { user: unknown }[] | null }[] } | null)
          ?.myOrganizations ?? []
      ).flatMap(org => (org.members ?? []).map(row => row.user))

    it('shows colleagues by name and primary email', async () => {
      const listed = await TestHelpers.authenticatedGraphql<{
        myOrganizations: {
          id: string
          members: { userId: string; user: { firstName: string; emails: { email: string }[] } }[]
        }[]
      }>(MEMBERS_OF('id firstName lastName emails { email primary }'), member)
      expect(listed.data.errors).toBeUndefined()
      const here = listed.data.data.myOrganizations.find(org => org.id === organizationId)
      const ownerRow = here?.members.find(row => row.userId === owner.id)
      expect(ownerRow?.user.emails).toEqual([{ email: owner.email, primary: true }])
    })

    it('does not carry how a colleague secures or uses their account', async () => {
      const nullable = await TestHelpers.authenticatedGraphql<{
        myOrganizations: { members: { user: Record<string, unknown> }[] }[]
      }>(
        MEMBERS_OF(
          'id lastSuccessfulLogin lockedUntil accountVerifiedAt activeOrganizationId emailVerificationPending',
        ),
        member,
      )
      expect(nullable.data.errors).toBeUndefined()
      for (const org of nullable.data.data.myOrganizations) {
        for (const row of org.members) {
          expect(row.user).toEqual({
            id: expect.any(String),
            lastSuccessfulLogin: null,
            lockedUntil: null,
            accountVerifiedAt: null,
            activeOrganizationId: null,
            // Unknown for a colleague, not "false".
            emailVerificationPending: null,
          })
        }
      }

      for (const field of [
        'isSuperAdmin',
        'twoFactorEnabled',
        'failedLoginCount',
        'emailValidated',
      ]) {
        const response = await TestHelpers.authenticatedGraphql<unknown>(MEMBERS_OF(field), member)
        // A non-null field that was not loaded: an error, and no value for any colleague.
        expect(response.data.errors, field).toBeDefined()
        expect(
          usersIn(response.data.data).every(user => user === null),
          field,
        ).toBe(true)
      }
    })
  })

  describe('generic lists for a platform superadmin', () => {
    let superAdmin: TestUser

    beforeAll(async () => {
      superAdmin = await TestHelpers.registerUser()
      sql(`UPDATE "User" SET "isSuperAdmin" = true WHERE id = :'id'`, { id: superAdmin.id })
    })

    it('refuse to search a column the API does not return', async () => {
      const cases: [string, string][] = [
        ['invitesCount', 'token'],
        ['usersCount', 'password'],
        ['usersCount', 'twoFactorSecret'],
        ['usersCount', 'passwordResetToken'],
        ['emailsCount', 'verifyToken'],
      ]
      for (const [operation, field] of cases) {
        const errors = await errorsOf(
          TestHelpers.authenticatedGraphql(
            `query C($input: ${operation === 'invitesCount' ? 'ListInviteInput' : operation === 'usersCount' ? 'ListUserInput' : 'ListEmailInput'}) {
              ${operation}(input: $input) { filteredTotal total }
            }`,
            superAdmin,
            { input: { search: 'a', searchFields: [field] } },
          ),
        )
        expect(errors?.[0]?.message, `${operation} ${field}`).toMatch(/cannot be searched/i)
      }
      const list = await errorsOf(
        TestHelpers.authenticatedGraphql(
          `query L($input: ListInviteInput) { invites(input: $input) { id } }`,
          superAdmin,
          { input: { search: 'a', searchFields: ['email', 'token'] } },
        ),
      )
      expect(list?.[0]?.message).toMatch(/cannot be searched/i)
    })

    it('still search a readable column', async () => {
      const email = TestHelpers.generateTestEmail('searchable-invite')
      const invited = await TestHelpers.authenticatedGraphql(INVITE, owner, {
        input: { organizationId, email, roleId: roles.member },
      })
      expect(invited.data.errors).toBeUndefined()
      const counted = await TestHelpers.authenticatedGraphql<{
        invitesCount: { filteredTotal: number }
      }>(
        `query C($input: ListInviteInput) { invitesCount(input: $input) { filteredTotal } }`,
        superAdmin,
        { input: { search: email, searchFields: ['email'] } },
      )
      expect(counted.data.errors).toBeUndefined()
      expect(counted.data.data.invitesCount.filteredTotal).toBe(1)
    })

    it('load a list whose stored search fields include a column that is not text', async () => {
      const query = `query L($input: ListUserInput) { users(input: $input) { id } }`
      // No search term (every list load of the data browser): the names are not looked at.
      const loaded = await TestHelpers.authenticatedGraphql(query, superAdmin, {
        input: { search: '', searchFields: ['firstName', 'isSuperAdmin', 'createdAt'] },
      })
      expect(loaded.data.errors).toBeUndefined()
      // With a term, the readable non-text names are left out and the text one is searched.
      const searched = await TestHelpers.authenticatedGraphql<{ users: { id: string }[] }>(
        query,
        superAdmin,
        {
          input: { search: 'a', searchFields: ['isSuperAdmin', 'firstName', 'createdAt'] },
        },
      )
      expect(searched.data.errors).toBeUndefined()
    })

    it('create an invitation without ever holding its token', async () => {
      const email = TestHelpers.generateTestEmail('generic-invite')
      const created = await TestHelpers.authenticatedGraphql<{ createInvite: { id: string } }>(
        `mutation C($input: CreateInviteInput!) { createInvite(input: $input) { id email status } }`,
        superAdmin,
        {
          input: {
            email,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            inviterId: owner.id,
            organizationId,
            roleId: roles.member,
          },
        },
      )
      expect(created.data.errors).toBeUndefined()
      // The database gave it a random token nobody was shown.
      expect(TestHelpers.invitationTokenFor(created.data.data.createInvite.id)).toMatch(
        /^[0-9a-f]{64}$/,
      )
      expect(JSON.stringify(created.data)).not.toMatch(/[0-9a-f]{64}/)
    })
  })
})
