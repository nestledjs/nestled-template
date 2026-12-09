import { describe, expect, it } from 'vitest'
import axios from 'axios'
import { TestHelpers, type TestUser } from '../support/test-helpers'
import { DEFAULT_TEST_PASSWORD, UserFactory } from '../support/factories/user.factory'
import { sql } from '../support/test-db'

// REQUIRE_EMAIL_VERIFICATION (off by default; global-setup turns it on for this suite): a new password signup gets no session and no
// organization until it verifies its email, and an unverified account can do nothing but verify.

const REGISTER = `
  mutation Register($input: RegisterInput!) {
    register(input: $input) { token status email user { id } }
  }
`
const LOGIN = `
  mutation Login($input: LoginInput!) {
    login(input: $input) { token status user { id } }
  }
`
const VERIFY = `
  mutation VerifyEmail($input: VerifyEmailInput!) {
    verifyEmail(input: $input) { id emailValidated }
  }
`
const MY_ORGANIZATIONS = `query { myOrganizations { id name } }`
const ME = `query { me { id emailVerificationPending } }`

type Registered = {
  register: {
    token: string | null
    status: string | null
    email: string | null
    user: { id: string } | null
  }
}

function errorCodes(
  errors: Array<{ extensions?: Record<string, unknown> }> | undefined,
): unknown[] {
  return (errors ?? []).map(error => error.extensions?.code)
}

function userIdFor(email: string): string {
  return sql(`SELECT "userId" FROM "Email" WHERE "primary" AND lower(email) = lower(:'email')`, {
    email,
  })
}

function membershipCount(userId: string): number {
  return Number(
    sql(`SELECT count(*) FROM "OrganizationMember" WHERE "userId" = :'id'`, { id: userId }),
  )
}

async function registerRaw(userData = UserFactory.create()) {
  const response = await axios.post('/graphql', {
    query: REGISTER,
    variables: {
      input: {
        firstName: userData.firstName,
        lastName: userData.lastName,
        email: userData.email,
        password: userData.password,
        organizationName: userData.organizationName,
      },
    },
  })
  return { response, userData }
}

describe('Signup requires email verification', () => {
  it('a new signup gets no session and no organization', async () => {
    const { response, userData } = await registerRaw()

    expect(response.data.errors).toBeUndefined()
    const result = (response.data.data as Registered).register
    expect(result.status).toBe('VERIFICATION_REQUIRED')
    expect(result.token).toBeNull()
    expect(result.user).toBeNull()
    expect(result.email).toBe(userData.email.toLowerCase())
    // No session cookie of any kind.
    expect(response.headers['set-cookie'] ?? []).toEqual([])

    const userId = userIdFor(userData.email)
    expect(userId).not.toBe('')
    expect(membershipCount(userId)).toBe(0)
    expect(
      sql(`SELECT "accountVerifiedAt" IS NULL FROM "User" WHERE id = :'id'`, { id: userId }),
    ).toBe('t')
  })

  it('login before verifying is refused with EMAIL_NOT_VERIFIED and resends the link, throttled', async () => {
    const { userData } = await registerRaw()
    const userId = userIdFor(userData.email)
    const tokenAfterRegister = TestHelpers.verificationTokenFor(userData.email)

    const first = await TestHelpers.graphql(LOGIN, {
      input: { email: userData.email, password: userData.password },
    })
    expect(errorCodes(first.data.errors)).toContain('EMAIL_NOT_VERIFIED')
    expect(first.headers['set-cookie'] ?? []).toEqual([])
    // The first refused sign-in sends a fresh link.
    const tokenAfterFirstLogin = TestHelpers.verificationTokenFor(userData.email)
    expect(tokenAfterFirstLogin).not.toBe(tokenAfterRegister)

    const second = await TestHelpers.graphql(LOGIN, {
      input: { email: userData.email, password: userData.password },
    })
    expect(errorCodes(second.data.errors)).toContain('EMAIL_NOT_VERIFIED')
    // Within the resend window, no second email: the token is unchanged.
    expect(TestHelpers.verificationTokenFor(userData.email)).toBe(tokenAfterFirstLogin)
    expect(membershipCount(userId)).toBe(0)
  })

  it('after the verify link the account has exactly one organization and can sign in', async () => {
    const { userData } = await registerRaw()
    const userId = userIdFor(userData.email)

    await TestHelpers.verifyEmail(TestHelpers.verificationTokenFor(userData.email))
    expect(membershipCount(userId)).toBe(1)
    expect(
      sql(
        `SELECT o.name FROM "OrganizationMember" m JOIN "Organization" o ON o.id = m."organizationId"
          WHERE m."userId" = :'id'`,
        { id: userId },
      ),
    ).toBe(userData.organizationName)

    const user = await TestHelpers.loginUser(userData.email, userData.password)
    const organizations = await TestHelpers.authenticatedGraphql<{
      myOrganizations: Array<{ id: string }>
    }>(MY_ORGANIZATIONS, user)
    expect(organizations.data.errors).toBeUndefined()
    expect(organizations.data.data.myOrganizations).toHaveLength(1)
  })

  it('two verify clicks at once create one organization', async () => {
    const { userData } = await registerRaw()
    const userId = userIdFor(userData.email)
    const token = TestHelpers.verificationTokenFor(userData.email)

    const results = await Promise.all(
      Array.from({ length: 4 }, () => TestHelpers.graphql(VERIFY, { input: { token } })),
    )

    // At least one click verified; the others found the token spent.
    expect(results.some(result => !result.data.errors)).toBe(true)
    expect(membershipCount(userId)).toBe(1)
    expect(
      Number(
        sql(
          `SELECT count(*) FROM "AuditLog" WHERE "userId" = :'id' AND action = 'USER_REGISTERED'`,
          {
            id: userId,
          },
        ),
      ),
    ).toBe(1)
  })
})

/**
 * An account that has never verified: its primary address unverified first (the database derives
 * `emailValidated` from it, and sets `accountVerifiedAt` whenever `emailValidated` is true), then
 * `accountVerifiedAt` cleared.
 */
function markNeverVerified(userId: string): void {
  sql(
    `UPDATE "Email" SET verified = false WHERE "userId" = :'id' AND "primary";
     UPDATE "User" SET "accountVerifiedAt" = NULL WHERE id = :'id';`,
    { id: userId },
  )
}

describe('An unverified account can only verify', () => {
  async function verifiedUserThenUnverified(): Promise<TestUser> {
    const user = await TestHelpers.registerUser()
    // As an account from before verification was required would be: a working session, never
    // verified.
    markNeverVerified(user.id)
    return user
  }

  it('an existing session reaches me (to show the verify screen) and nothing else', async () => {
    const user = await verifiedUserThenUnverified()

    const me = await TestHelpers.authenticatedGraphql<{
      me: { id: string; emailVerificationPending: boolean }
    }>(ME, user)
    expect(me.data.errors).toBeUndefined()
    expect(me.data.data.me.emailVerificationPending).toBe(true)

    const organizations = await TestHelpers.authenticatedGraphql(MY_ORGANIZATIONS, user)
    expect(errorCodes(organizations.data.errors)).toContain('EMAIL_NOT_VERIFIED')

    const resend = await TestHelpers.authenticatedGraphql(
      `mutation { resendMyVerificationEmail }`,
      user,
    )
    expect(resend.data.errors).toBeUndefined()
  })

  // Every field of one GraphQL document shares the request: an allowed field must not open the
  // fields after it.
  it('an allowed mutation does not open the next mutation in the same document', async () => {
    const user = await verifiedUserThenUnverified()

    const response = await TestHelpers.authenticatedGraphql<{
      resendMyVerificationEmail: boolean | null
      updateMyProfile: { id: string } | null
    }>(
      `mutation {
        resendMyVerificationEmail
        updateMyProfile(input: { firstName: "Bypassed" }) { id }
      }`,
      user,
    )

    const refused = (response.data.errors ?? []).filter(
      error => error.path?.[0] === 'updateMyProfile',
    )
    expect(errorCodes(refused)).toContain('EMAIL_NOT_VERIFIED')
    expect(
      (response.data.errors ?? []).some(error => error.path?.[0] === 'resendMyVerificationEmail'),
    ).toBe(false)
    expect(sql(`SELECT "firstName" FROM "User" WHERE id = :'id'`, { id: user.id })).not.toBe(
      'Bypassed',
    )
  })

  it('an allowed query (me) does not open the next query in the same document', async () => {
    const user = await verifiedUserThenUnverified()

    const response = await TestHelpers.authenticatedGraphql<{
      me: { id: string } | null
      myOrganizations: Array<{ id: string }> | null
    }>(`query { me { id } myOrganizations { id name } }`, user)

    const refused = (response.data.errors ?? []).filter(
      error => error.path?.[0] === 'myOrganizations',
    )
    expect(errorCodes(refused)).toContain('EMAIL_NOT_VERIFIED')
    expect(response.data.data?.myOrganizations ?? null).toBeNull()
  })

  it('an API token whose owner is unverified is refused', async () => {
    const owner = await TestHelpers.registerUser()
    const generated = await TestHelpers.authenticatedGraphql<{
      generateApiToken: { token: string }
    }>(
      `mutation Generate($input: GenerateApiTokenInput!, $confirmation: AccountConfirmationInput) {
        generateApiToken(input: $input, confirmation: $confirmation) { token }
      }`,
      owner,
      {
        input: { name: 'verification check' },
        confirmation: { currentPassword: DEFAULT_TEST_PASSWORD },
      },
    )
    expect(generated.data.errors).toBeUndefined()
    const tokenUser: TestUser = {
      ...owner,
      tokens: { accessToken: generated.data.data.generateApiToken.token },
    }

    const before = await TestHelpers.authenticatedGraphql(MY_ORGANIZATIONS, tokenUser)
    expect(before.data.errors).toBeUndefined()

    markNeverVerified(owner.id)
    const after = await TestHelpers.authenticatedGraphql(MY_ORGANIZATIONS, tokenUser)
    expect(errorCodes(after.data.errors)).toContain('EMAIL_NOT_VERIFIED')
  })

  it('public operations still answer', async () => {
    const settings = await TestHelpers.graphql<{
      signupSettings: { publicSignupEnabled: boolean; requireEmailVerification: boolean }
    }>(`query { signupSettings { publicSignupEnabled requireEmailVerification } }`)
    expect(settings.data.errors).toBeUndefined()
    expect(settings.data.data.signupSettings).toEqual({
      publicSignupEnabled: true,
      requireEmailVerification: true,
    })
  })
})
