import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AxiosInstance } from 'axios'
import { TestHelpers } from '../support/test-helpers'
import { DEFAULT_TEST_PASSWORD, UserFactory } from '../support/factories/user.factory'
import { startExtraApi, type ExtraApi } from '../support/extra-api'
import { sql } from '../support/test-db'
import { verificationCodeHash } from '../support/verification'

// The 6-digit code in every verification email, and VERIFY_BEFORE_SENSITIVE_ACTIONS. The suite's API
// runs with REQUIRE_EMAIL_VERIFICATION on, so the signed-out form is tested there; the signed-in
// form and the verify-later gate need an unverified account with a session, so they run against
// APIs started with verification optional (one with the gate on, one with it off).

const CODE = '482913'
const VERIFY_CODE = `mutation VerifyEmailCode($input: VerifyEmailCodeInput!) { verifyEmailCode(input: $input) }`
const VERIFY_MY_CODE = `mutation VerifyMyEmailCode($code: String!) { verifyMyEmailCode(code: $code) { id emailValidated } }`
const GENERATE_TOKEN = `mutation Generate($input: GenerateApiTokenInput!, $confirmation: AccountConfirmationInput) { generateApiToken(input: $input, confirmation: $confirmation) { token } }`
// Issuing a token asks for the account's password.
const CONFIRMED = { confirmation: { currentPassword: DEFAULT_TEST_PASSWORD } }
const INVITE = `mutation Invite($input: CreateInvitationInput!) { createOrganizationInvitation(input: $input) }`
const REGISTER = `mutation Register($input: RegisterInput!) { register(input: $input) { token status user { id } } }`

type Errors = Array<{ message: string; extensions?: Record<string, unknown> }> | undefined

function codes(errors: Errors): unknown[] {
  return (errors ?? []).map(error => error.extensions?.code)
}

function userIdFor(email: string): string {
  return sql(`SELECT "userId" FROM "Email" WHERE "primary" AND lower(email) = lower(:'email')`, {
    email,
  })
}

function isVerified(id: string): boolean {
  return sql(`SELECT "accountVerifiedAt" IS NOT NULL FROM "User" WHERE id = :'id'`, { id }) === 't'
}

/** Store `code` as the account's pending code, for `email` (its primary unless a spec says not). */
function plantCode(userId: string, email: string, code = CODE, expiresInMinutes = 15): void {
  sql(
    `UPDATE "User" SET "emailVerificationCodeHash" = :'hash',
       "emailVerificationCodeExpires" = now() + (:'minutes' || ' minutes')::interval,
       "emailVerificationCodeAttempts" = 0 WHERE id = :'id'`,
    {
      id: userId,
      hash: verificationCodeHash(userId, email.toLowerCase(), code),
      minutes: String(expiresInMinutes),
    },
  )
}

async function signedOutUnverified(): Promise<{ id: string; email: string }> {
  const { email } = await TestHelpers.registerUnverified()
  return { id: userIdFor(email), email }
}

function verifyCode(email: string, code: string) {
  return TestHelpers.graphql<{ verifyEmailCode: boolean }>(VERIFY_CODE, { input: { email, code } })
}

describe('6-digit verification code, signed out', () => {
  it('verifies the account, once', async () => {
    const user = await signedOutUnverified()
    plantCode(user.id, user.email)

    // Typed with a space, as people do.
    const result = await verifyCode(user.email.toUpperCase(), '482 913')
    expect(result.data.errors).toBeUndefined()
    expect(result.data.data.verifyEmailCode).toBe(true)
    expect(isVerified(user.id)).toBe(true)
    // The same as the link: the account now signs in and has its organization.
    const signedIn = await TestHelpers.loginUser(user.email)
    expect(signedIn.id).toBe(user.id)

    const reused = await verifyCode(user.email, CODE)
    expect(reused.data.errors?.[0]?.message).toMatch(/not valid or has expired/)
  })

  it('refuses an expired code', async () => {
    const user = await signedOutUnverified()
    plantCode(user.id, user.email, CODE, -1)
    const result = await verifyCode(user.email, CODE)
    expect(result.data.errors?.[0]?.message).toMatch(/not valid or has expired/)
    expect(isVerified(user.id)).toBe(false)
  })

  it('throws the code away after 5 wrong attempts', async () => {
    const user = await signedOutUnverified()
    plantCode(user.id, user.email)
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await verifyCode(user.email, '000000')
      expect(wrong.data.errors?.[0]?.message).toMatch(/not valid or has expired/)
    }
    const right = await verifyCode(user.email, CODE)
    expect(right.data.errors?.[0]?.message).toMatch(/not valid or has expired/)
    expect(isVerified(user.id)).toBe(false)
  })

  it("refuses another account's code, and says nothing about whether an address exists", async () => {
    const owner = await signedOutUnverified()
    const other = await signedOutUnverified()
    plantCode(owner.id, owner.email)
    // The right code, sent with another account's address.
    const crossed = await verifyCode(other.email, CODE)
    // A code issued for one account, stored on another.
    plantCode(other.id, owner.email)
    const misbound = await verifyCode(other.email, CODE)
    const unknown = await verifyCode(UserFactory.create().email, CODE)

    for (const result of [crossed, misbound, unknown]) {
      expect(result.data.errors?.[0]?.message).toBe(
        'That code is not valid or has expired. Request a new one.',
      )
    }
    expect(isVerified(owner.id)).toBe(false)
    expect(isVerified(other.id)).toBe(false)
  })
})

async function registerOn(
  client: AxiosInstance,
): Promise<{ id: string; email: string; token: string }> {
  const user = UserFactory.create()
  const response = await client.post('/graphql', {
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
  expect(response.data.errors).toBeUndefined()
  const { token } = response.data.data.register as { token: string }
  expect(token).toBeTruthy()
  return { id: userIdFor(user.email), email: user.email.toLowerCase(), token }
}

function as(client: AxiosInstance, token: string, query: string, variables?: object) {
  return client.post(
    '/graphql',
    { query, variables },
    { headers: { Authorization: `Bearer ${token}` } },
  )
}

function inviteInput(userId: string) {
  const [organizationId, roleId] = sql(
    `SELECT "organizationId", "roleId" FROM "OrganizationMember" WHERE "userId" = :'id' LIMIT 1`,
    { id: userId },
  ).split('|')
  return { input: { organizationId, roleId, email: UserFactory.create().email } }
}

describe('VERIFY_BEFORE_SENSITIVE_ACTIONS', () => {
  let gateOn: ExtraApi
  let gateOff: ExtraApi

  beforeAll(async () => {
    const optional = { REQUIRE_EMAIL_VERIFICATION: 'false' }
    gateOn = await startExtraApi({ ...optional, VERIFY_BEFORE_SENSITIVE_ACTIONS: 'true' }, 3190)
    gateOff = await startExtraApi({ ...optional, VERIFY_BEFORE_SENSITIVE_ACTIONS: 'false' }, 3191)
  }, 300_000)

  afterAll(() => {
    gateOn?.stop()
    gateOff?.stop()
  })

  it('on: an unverified account may sign in, but not invite or mint tokens until it verifies', async () => {
    const user = await registerOn(gateOn.client)

    const token = await as(gateOn.client, user.token, GENERATE_TOKEN, {
      input: { name: 'gate' },
      ...CONFIRMED,
    })
    expect(codes(token.data.errors)).toContain('EMAIL_VERIFICATION_REQUIRED_FOR_ACTION')
    const invite = await as(gateOn.client, user.token, INVITE, inviteInput(user.id))
    expect(codes(invite.data.errors)).toContain('EMAIL_VERIFICATION_REQUIRED_FOR_ACTION')
    // Everything else answers.
    const organizations = await as(gateOn.client, user.token, `query { myOrganizations { id } }`)
    expect(organizations.data.errors).toBeUndefined()

    // The signed-in code entry: the same effect as the link.
    plantCode(user.id, user.email)
    const verified = await as(gateOn.client, user.token, VERIFY_MY_CODE, { code: CODE })
    expect(verified.data.errors).toBeUndefined()
    expect(verified.data.data.verifyMyEmailCode).toMatchObject({
      id: user.id,
      emailValidated: true,
    })
    expect(isVerified(user.id)).toBe(true)

    const after = await as(gateOn.client, user.token, GENERATE_TOKEN, {
      input: { name: 'gate' },
      ...CONFIRMED,
    })
    expect(after.data.errors).toBeUndefined()
    expect(after.data.data.generateApiToken.token).toBeTruthy()
  })

  it('on: the signed-in code is bound to the account and spent after 5 wrong tries', async () => {
    const user = await registerOn(gateOn.client)
    const other = await registerOn(gateOn.client)
    plantCode(other.id, other.email)
    const foreign = await as(gateOn.client, user.token, VERIFY_MY_CODE, { code: CODE })
    expect(foreign.data.errors?.[0]?.message).toMatch(/not valid or has expired/)

    plantCode(user.id, user.email)
    for (let attempt = 0; attempt < 5; attempt++) {
      await as(gateOn.client, user.token, VERIFY_MY_CODE, { code: '000000' })
    }
    const right = await as(gateOn.client, user.token, VERIFY_MY_CODE, { code: CODE })
    expect(right.data.errors?.[0]?.message).toMatch(/not valid or has expired/)
    expect(isVerified(user.id)).toBe(false)
  })

  it('off (the default): an unverified account invites and mints tokens as before', async () => {
    const user = await registerOn(gateOff.client)
    const token = await as(gateOff.client, user.token, GENERATE_TOKEN, {
      input: { name: 'gate' },
      ...CONFIRMED,
    })
    expect(token.data.errors).toBeUndefined()
    expect(token.data.data.generateApiToken.token).toBeTruthy()
    const invite = await as(gateOff.client, user.token, INVITE, inviteInput(user.id))
    expect(codes(invite.data.errors)).not.toContain('EMAIL_VERIFICATION_REQUIRED_FOR_ACTION')
  })
})
