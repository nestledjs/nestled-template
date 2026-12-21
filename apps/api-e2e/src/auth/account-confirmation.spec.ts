import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TestHelpers, type TestUser } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql } from '../support/test-db'
import { accountConfirmationCodeHash } from '../support/verification'

// A session alone must not be able to add a way into the account, mint a credential that outlives
// the session, delete the account or hand an organization on. Each of these mutations asks for
// the current password first, or, for an account with no password, the code mailed to it.

const CONFIRMATION = `$confirmation: AccountConfirmationInput`
const GENERATE_TOKEN = `mutation($input: GenerateApiTokenInput!, ${CONFIRMATION}) {
  generateApiToken(input: $input, confirmation: $confirmation) { token apiToken { id } }
}`
const ROTATE_TOKEN = `mutation($input: RotateApiTokenInput!, ${CONFIRMATION}) {
  rotateApiToken(input: $input, confirmation: $confirmation) { token }
}`
const LINK_PROVIDER = `mutation($input: LinkOAuthInput!, ${CONFIRMATION}) {
  linkOAuthAccount(input: $input, confirmation: $confirmation)
}`
const UNLINK_PROVIDER = `mutation($input: UnlinkOAuthInput!, ${CONFIRMATION}) {
  unlinkOAuthAccount(input: $input, confirmation: $confirmation)
}`
const TRANSFER = `mutation($input: TransferOwnershipInput!, ${CONFIRMATION}) {
  transferOrganizationOwnership(input: $input, confirmation: $confirmation)
}`
const DELETE_ACCOUNT = `mutation(${CONFIRMATION}) { deleteUserAccount(confirmation: $confirmation) }`

type Confirmation = { currentPassword?: string; emailCode?: string }

function count(statement: string, userId: string): string {
  return sql(statement, { userId })
}

async function account() {
  const userData = UserFactory.create()
  const user = await TestHelpers.registerUser(userData)
  return { user, password: userData.password }
}

/** The code of the first error, or its message when it has none. */
function refusal(response: { data: { errors?: Array<Record<string, any>> } }): string {
  const error = response.data.errors?.[0]
  return String(error?.['extensions']?.['code'] ?? error?.['message'] ?? 'no error')
}

function message(response: { data: { errors?: Array<Record<string, any>> } }): string {
  return String(response.data.errors?.[0]?.['message'] ?? 'no error')
}

describe('Mutations that would let a borrowed session keep the account', () => {
  /** Each mutation with harmless input: none of them gets as far as acting on it unconfirmed. */
  function attempts(user: TestUser, organizationId: string) {
    const run =
      (query: string, variables: Record<string, unknown>) => (confirmation?: Confirmation) =>
        TestHelpers.authenticatedGraphql<Record<string, unknown>>(query, user, {
          ...variables,
          ...(confirmation && { confirmation }),
        })
    return {
      generateApiToken: run(GENERATE_TOKEN, { input: { name: 'unconfirmed' } }),
      rotateApiToken: run(ROTATE_TOKEN, { input: { tokenId: randomUUID() } }),
      linkOAuthAccount: run(LINK_PROVIDER, { input: { provider: 'GOOGLE', token: 'not-a-token' } }),
      unlinkOAuthAccount: run(UNLINK_PROVIDER, { input: { provider: 'GOOGLE' } }),
      transferOrganizationOwnership: run(TRANSFER, {
        input: { organizationId, newOwnerUserId: user.id },
      }),
      deleteUserAccount: run(DELETE_ACCOUNT, {}),
    }
  }

  function organizationOf(userId: string): string {
    return count(
      `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'userId' LIMIT 1`,
      userId,
    )
  }

  it('are refused on the session alone, and nothing happens', async () => {
    const { user } = await account()
    const mutations = attempts(user, organizationOf(user.id))

    for (const [name, attempt] of Object.entries(mutations)) {
      expect(`${name}: ${refusal(await attempt())}`).toBe(`${name}: REAUTHENTICATION_REQUIRED`)
    }

    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
    expect(count(`SELECT count(*) FROM "OAuthAccount" WHERE "userId" = :'userId'`, user.id)).toBe(
      '0',
    )
    expect(count(`SELECT "isActive" FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')
  })

  it('are refused with a wrong password', async () => {
    const { user } = await account()
    const { generateApiToken, deleteUserAccount } = attempts(user, organizationOf(user.id))

    expect(message(await generateApiToken({ currentPassword: 'NotThePassword123!' }))).toMatch(
      /password is incorrect/i,
    )
    expect(message(await deleteUserAccount({ currentPassword: 'NotThePassword123!' }))).toMatch(
      /password is incorrect/i,
    )

    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
    expect(count(`SELECT "isActive" FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')
  })

  it('are not confirmed by an emailed code when the account has a password', async () => {
    const { user } = await account()
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    expect(refusal(await generateApiToken({ emailCode: '482913' }))).toBe(
      'REAUTHENTICATION_REQUIRED',
    )
  })

  it('go through with the current password: a token is issued, rotated, and the account deleted', async () => {
    const { user, password } = await account()
    const confirmation = { currentPassword: password }

    const generated = await TestHelpers.authenticatedGraphql<{
      generateApiToken: { token: string; apiToken: { id: string } }
    }>(GENERATE_TOKEN, user, { input: { name: 'confirmed' }, confirmation })
    expect(generated.data.errors).toBeUndefined()
    expect(generated.data.data.generateApiToken.token).toBeTruthy()

    const rotated = await TestHelpers.authenticatedGraphql<{ rotateApiToken: { token: string } }>(
      ROTATE_TOKEN,
      user,
      { input: { tokenId: generated.data.data.generateApiToken.apiToken.id }, confirmation },
    )
    expect(rotated.data.errors).toBeUndefined()
    expect(rotated.data.data.rotateApiToken.token).toBeTruthy()

    // Confirmed, so each of these reaches its own checks and answers with its own error.
    const mutations = attempts(user, organizationOf(user.id))
    expect(refusal(await mutations.unlinkOAuthAccount(confirmation))).not.toBe(
      'REAUTHENTICATION_REQUIRED',
    )
    expect(refusal(await mutations.linkOAuthAccount(confirmation))).not.toBe(
      'REAUTHENTICATION_REQUIRED',
    )

    const deleted = await mutations.deleteUserAccount(confirmation)
    expect(refusal(deleted)).not.toBe('REAUTHENTICATION_REQUIRED')
  })

  it('stop checking passwords after the attempts allowed, the right one included', async () => {
    const { user, password } = await account()
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    const answers: string[] = []
    for (let index = 0; index < 10; index++) {
      answers.push(message(await generateApiToken({ currentPassword: `Guess${index}Guess123!` })))
    }
    expect(answers.every(answer => /password is incorrect/i.test(answer))).toBe(true)

    // The eleventh attempt in the window is not checked at all.
    expect(message(await generateApiToken({ currentPassword: password }))).toMatch(/too many/i)
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
  })

  it('are confirmed, for an account with no password, by the code mailed to it, once', async () => {
    const { user } = await account()
    sql(`UPDATE "User" SET password = NULL WHERE id = :'userId'`, { userId: user.id })
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    expect(refusal(await generateApiToken())).toBe('REAUTHENTICATION_REQUIRED')
    expect(refusal(await generateApiToken({ currentPassword: 'AnyPassword123!' }))).toBe(
      'REAUTHENTICATION_REQUIRED',
    )

    // The mail is mocked, so the spec plants a code it knows in place of the one sent.
    sql(
      `UPDATE "User" SET "confirmationCodeHash" = :'hash',
         "confirmationCodeExpires" = now() + interval '10 minutes',
         "confirmationCodeAttempts" = 0 WHERE id = :'userId'`,
      {
        userId: user.id,
        hash: accountConfirmationCodeHash(user.id, user.email.toLowerCase(), '482913'),
      },
    )
    const confirmed = await generateApiToken({ emailCode: '482913' })
    expect(confirmed.data.errors).toBeUndefined()
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('1')

    // Single use.
    expect(refusal(await generateApiToken({ emailCode: '482913' }))).not.toBe('no error')
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('1')
  })

  it('leave a confirmation code alone when the public verification form is given wrong codes', async () => {
    const { user } = await account()
    sql(`UPDATE "User" SET password = NULL WHERE id = :'userId'`, { userId: user.id })
    const stored = accountConfirmationCodeHash(user.id, user.email.toLowerCase(), '482913')
    sql(
      `UPDATE "User" SET "confirmationCodeHash" = :'hash',
         "confirmationCodeExpires" = now() + interval '10 minutes',
         "confirmationCodeAttempts" = 0 WHERE id = :'userId'`,
      { userId: user.id, hash: stored },
    )

    // Anyone who knows the address can submit these, signed out.
    for (const code of ['000000', '111111', '222222', '333333', '444444', '482913']) {
      const guess = await TestHelpers.graphql(
        `mutation($input: VerifyEmailCodeInput!) { verifyEmailCode(input: $input) }`,
        { input: { email: user.email, code } },
      )
      expect(guess.data.errors?.[0]?.message).toBeDefined()
    }

    expect(
      count(
        `SELECT "confirmationCodeHash" || '|' || "confirmationCodeAttempts" FROM "User" WHERE id = :'userId'`,
        user.id,
      ),
    ).toBe(`${stored}|0`)
    const { generateApiToken } = attempts(user, organizationOf(user.id))
    expect((await generateApiToken({ emailCode: '482913' })).data.errors).toBeUndefined()
  })

  it('keep their confirmation code when a stranger asks for a verification email', async () => {
    const { user } = await account()
    // An unverified primary, as after an email change, so the resend really does store a new code.
    sql(`UPDATE "User" SET password = NULL, "emailValidated" = false WHERE id = :'userId'`, {
      userId: user.id,
    })
    sql(`UPDATE "Email" SET verified = false WHERE "userId" = :'userId'`, { userId: user.id })
    sql(
      `UPDATE "User" SET "confirmationCodeHash" = :'hash',
         "confirmationCodeExpires" = now() + interval '10 minutes',
         "confirmationCodeAttempts" = 0 WHERE id = :'userId'`,
      {
        userId: user.id,
        hash: accountConfirmationCodeHash(user.id, user.email.toLowerCase(), '482913'),
      },
    )
    const verificationCode = () =>
      count(`SELECT "emailVerificationCodeHash" FROM "User" WHERE id = :'userId'`, user.id)
    const before = verificationCode()

    const resend = await TestHelpers.graphql(
      `mutation($email: String!) { resendVerificationEmail(email: $email) }`,
      { email: user.email },
    )
    expect(resend.data.errors).toBeUndefined()
    expect(verificationCode()).not.toBe(before)

    const { generateApiToken } = attempts(user, organizationOf(user.id))
    expect((await generateApiToken({ emailCode: '482913' })).data.errors).toBeUndefined()
  })

  it('are refused outright for a request authenticated with an API token, the right password included', async () => {
    const { user, password } = await account()
    const confirmation = { currentPassword: password }
    const { generateApiToken } = attempts(user, organizationOf(user.id))
    const issued = await generateApiToken(confirmation)
    const apiToken = (issued.data.data as { generateApiToken: { token: string } }).generateApiToken
      .token

    const withToken = await TestHelpers.authenticatedGraphql<Record<string, unknown>>(
      GENERATE_TOKEN,
      { ...user, tokens: { accessToken: apiToken } } as TestUser,
      { input: { name: 'minted by a token' }, confirmation },
    )

    expect(message(withToken)).toMatch(/signed-in session, not an API token/)
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('1')
  })
})

// Making someone an Owner lasts beyond the session that did it, like transferring the organization
// does: the owner confirms it is them. Every other role is handed out as before.
describe('Handing out the Owner role of an organization', () => {
  const INVITE = `mutation($input: CreateInvitationInput!, ${CONFIRMATION}) {
    createOrganizationInvitation(input: $input, confirmation: $confirmation)
  }`
  const UPDATE_ROLE = `mutation($input: UpdateMemberRoleInput!, ${CONFIRMATION}) {
    updateOrganizationMemberRole(input: $input, confirmation: $confirmation)
  }`

  async function organizationWithOwner() {
    const owner = await account()
    const organizationId = sql(
      `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'userId' LIMIT 1`,
      { userId: owner.user.id },
    )
    const role = (name: string) =>
      sql(`SELECT id FROM "Role" WHERE "organizationId" = :'id' AND name = :'name'`, {
        id: organizationId,
        name,
      })
    return { ...owner, organizationId, ownerRoleId: role('Owner'), memberRoleId: role('Member') }
  }

  function invitesFor(email: string): string {
    return sql(`SELECT count(*) FROM "Invite" WHERE email = :'email'`, { email })
  }

  it('by invitation: asks the owner to confirm, and only for the Owner role', async () => {
    const { user, password, organizationId, ownerRoleId, memberRoleId } =
      await organizationWithOwner()
    const invite = (email: string, roleId: string, confirmation?: Confirmation) =>
      TestHelpers.authenticatedGraphql<Record<string, unknown>>(INVITE, user, {
        input: { organizationId, email, roleId },
        ...(confirmation && { confirmation }),
      })
    const email = TestHelpers.generateTestEmail('owner-invite')

    expect(refusal(await invite(email, ownerRoleId))).toBe('REAUTHENTICATION_REQUIRED')
    const wrong = { currentPassword: `${password}-but-wrong` }
    expect(message(await invite(email, ownerRoleId, wrong))).toMatch(/password is incorrect/i)
    expect(invitesFor(email)).toBe('0')

    expect((await invite(email, ownerRoleId, { currentPassword: password })).data.errors).toBe(
      undefined,
    )
    expect(invitesFor(email)).toBe('1')

    // Any other role: nothing to confirm.
    const colleague = TestHelpers.generateTestEmail('member-invite')
    expect((await invite(colleague, memberRoleId)).data.errors).toBeUndefined()
    expect(invitesFor(colleague)).toBe('1')
  })

  it('by role change: no member becomes an Owner on the session alone', async () => {
    const { user, password, organizationId, ownerRoleId, memberRoleId } =
      await organizationWithOwner()
    const member = await TestHelpers.registerUser()
    sql(
      `INSERT INTO "OrganizationMember" (id, "createdAt", "updatedAt", "userId", "organizationId", "roleId")
       VALUES (:'id', NOW(), NOW(), :'userId', :'organizationId', :'roleId');`,
      { id: randomUUID(), userId: member.id, organizationId, roleId: memberRoleId },
    )
    const makeOwner = (confirmation?: Confirmation) =>
      TestHelpers.authenticatedGraphql<Record<string, unknown>>(UPDATE_ROLE, user, {
        input: { organizationId, userId: member.id, roleId: ownerRoleId },
        ...(confirmation && { confirmation }),
      })
    const roleOfMember = () =>
      sql(
        `SELECT "roleId" FROM "OrganizationMember" WHERE "userId" = :'userId' AND "organizationId" = :'organizationId'`,
        { userId: member.id, organizationId },
      )

    expect(refusal(await makeOwner())).toBe('REAUTHENTICATION_REQUIRED')
    expect(roleOfMember()).toBe(memberRoleId)

    expect((await makeOwner({ currentPassword: password })).data.errors).toBeUndefined()
    expect(roleOfMember()).toBe(ownerRoleId)
  })
})
