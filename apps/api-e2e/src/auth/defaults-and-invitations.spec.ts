import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AxiosInstance } from 'axios'
import { TestHelpers } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { startExtraApi, type ExtraApi } from '../support/extra-api'
import { sql } from '../support/test-db'

// The suite's own API runs with REQUIRE_EMAIL_VERIFICATION=true (global setup). Every app ships with
// it off, so this spec also starts an API with every switch at its default and checks that signup
// and sign-in behave as they did before this release. It also checks invitations: an invitee starts
// unverified, so with verification required it must verify before it gets a session.

const REGISTER = `mutation Register($input: RegisterInput!) {
  register(input: $input) { token status email user { id } }
}`
const LOGIN = `mutation Login($input: LoginInput!) { login(input: $input) { token } }`
const MY_ORGANIZATIONS = `query { myOrganizations { id name } }`
const ME = `query { me { id emailValidated emailVerificationPending } }`
const GENERATE_TOKEN = `mutation Generate($input: GenerateApiTokenInput!, $confirmation: AccountConfirmationInput) { generateApiToken(input: $input, confirmation: $confirmation) { token } }`
const INVITE = `mutation Invite($input: CreateInvitationInput!) { createOrganizationInvitation(input: $input) }`
const REGISTER_INVITED = `mutation RegisterWithInvitation($input: RegisterWithInvitationInput!) {
  registerWithInvitation(input: $input) { token status email user { id } }
}`

function userIdFor(email: string): string {
  return sql(`SELECT "userId" FROM "Email" WHERE "primary" AND lower(email) = lower(:'email')`, {
    email,
  })
}

function as(client: AxiosInstance, token: string, query: string, variables?: object) {
  return client.post(
    '/graphql',
    { query, variables },
    { headers: { Authorization: `Bearer ${token}` } },
  )
}

describe('with every switch at its default (verification optional)', () => {
  let api: ExtraApi

  beforeAll(async () => {
    // Unset, not "false": the defaults themselves.
    api = await startExtraApi(
      {
        REQUIRE_EMAIL_VERIFICATION: '',
        VERIFY_BEFORE_SENSITIVE_ACTIONS: '',
        UNVERIFIED_ACCOUNT_CLEANUP_ENABLED: '',
      },
      3192,
    )
  }, 300_000)

  afterAll(() => api?.stop())

  it('register signs in at once with its organization; the unverified account signs in and works', async () => {
    const user = UserFactory.create()
    const registered = await api.client.post('/graphql', {
      query: REGISTER,
      variables: {
        input: {
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          password: user.password,
          organizationName: user.organizationName,
        },
      },
    })
    expect(registered.data.errors).toBeUndefined()
    const result = registered.data.data.register
    expect(result.status).toBe('SIGNED_IN')
    expect(result.token).toBeTruthy()
    expect(result.user.id).toBe(userIdFor(user.email))

    const organizations = await as(api.client, result.token, MY_ORGANIZATIONS)
    expect(organizations.data.errors).toBeUndefined()
    expect(organizations.data.data.myOrganizations).toHaveLength(1)

    // Never verified, and still signs in with its password.
    const login = await api.client.post('/graphql', {
      query: LOGIN,
      variables: { input: { email: user.email, password: user.password } },
    })
    expect(login.data.errors).toBeUndefined()
    const session = login.data.data.login.token as string
    expect(session).toBeTruthy()

    // The verification guard lets it through: the app works, tokens included.
    const me = await as(api.client, session, ME)
    expect(me.data.errors).toBeUndefined()
    expect(me.data.data.me).toMatchObject({
      emailValidated: false,
      emailVerificationPending: false,
    })
    const token = await as(api.client, session, GENERATE_TOKEN, {
      input: { name: 'defaults' },
      confirmation: { currentPassword: user.password },
    })
    expect(token.data.errors).toBeUndefined()
    const viaToken = await as(api.client, token.data.data.generateApiToken.token, MY_ORGANIZATIONS)
    expect(viaToken.data.errors).toBeUndefined()
  })
})

describe('an invited account (REQUIRE_EMAIL_VERIFICATION on)', () => {
  it('starts unverified and gets no session until it verifies its email', async () => {
    const inviter = await TestHelpers.registerUser()
    const organizationId = sql(
      `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'id' LIMIT 1`,
      { id: inviter.id },
    )
    const roleId = sql(
      `SELECT id FROM "Role" WHERE name = 'Member'
         AND ("organizationId" = :'org' OR "organizationId" IS NULL)
       ORDER BY "organizationId" NULLS LAST LIMIT 1`,
      { org: organizationId },
    )
    const invitee = UserFactory.create()
    const invited = await TestHelpers.authenticatedGraphql<{
      createOrganizationInvitation: string
    }>(INVITE, inviter, { input: { organizationId, roleId, email: invitee.email } })
    expect(invited.data.errors).toBeUndefined()
    // The mutation answers with the invitation id; the token is only in the mailed link.
    const invitationToken = TestHelpers.invitationTokenFor(
      invited.data.data.createOrganizationInvitation,
    )

    const registered = await TestHelpers.graphql<{
      registerWithInvitation: { token: string | null; status: string; email: string }
    }>(REGISTER_INVITED, {
      input: {
        invitationToken,
        email: invitee.email,
        firstName: invitee.firstName,
        lastName: invitee.lastName,
        password: invitee.password,
      },
    })
    expect(registered.data.errors).toBeUndefined()
    expect(registered.data.data.registerWithInvitation).toMatchObject({
      status: 'VERIFICATION_REQUIRED',
      token: null,
    })
    const id = userIdFor(invitee.email)
    expect(sql(`SELECT "accountVerifiedAt" IS NULL FROM "User" WHERE id = :'id'`, { id })).toBe('t')
    // It joined the organization, but cannot sign in yet.
    expect(sql(`SELECT count(*) FROM "OrganizationMember" WHERE "userId" = :'id'`, { id })).toBe(
      '1',
    )
    const refused = await TestHelpers.graphql(LOGIN, {
      input: { email: invitee.email, password: invitee.password },
    })
    expect(refused.data.errors?.[0]?.extensions?.code).toBe('EMAIL_NOT_VERIFIED')

    // The verification email's link (its token, read from the database) lets it in.
    await TestHelpers.verifyEmail(TestHelpers.verificationTokenFor(invitee.email))
    const signedIn = await TestHelpers.loginUser(invitee.email, invitee.password)
    const organizations = await TestHelpers.authenticatedGraphql<{
      myOrganizations: Array<{ id: string }>
    }>(MY_ORGANIZATIONS, signedIn)
    expect(organizations.data.data.myOrganizations.map(org => org.id)).toEqual([organizationId])
  })
})
