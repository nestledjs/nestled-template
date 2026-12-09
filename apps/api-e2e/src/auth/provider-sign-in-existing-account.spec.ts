import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as speakeasy from 'speakeasy'
import { TestHelpers, type TestUser } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql, testDatabaseUrl } from '../support/test-db'
import { accountConfirmationCodeHash } from '../support/verification'

// A provider sign-in with a verified address that matches an account whose primary address was
// never proven gives the account to the provider user and removes every credential issued before:
// whoever set the account up proved nothing. This spec runs that write (the API's own
// claimUnprovenAccount, through a fixture: the suite's API has no provider to sign in with) on an
// account with a password, sessions, an API token, a second factor and data, and checks through
// the API what the earlier credentials can still do (nothing) and what was kept (everything else).

const workspaceRoot = resolve(__dirname, '../../../..')

type ClaimResult =
  | {
      result: 'claimed'
      revokedSessions: number
      revokedApiTokens: number
      removedProviders: number
      authGeneration: number
    }
  | { result: 'changed' }

function providerSignIn(
  email: string,
  providerUserId = `g-${randomUUID()}`,
  environment: NodeJS.ProcessEnv = {},
): ClaimResult {
  const output = execFileSync(
    'pnpm',
    [
      'exec',
      'tsx',
      '--tsconfig',
      'apps/api-e2e/tsconfig.fixtures.json',
      'apps/api-e2e/src/support/claim-unproven-account.fixture.ts',
      JSON.stringify({ email, provider: 'google', providerUserId }),
    ],
    {
      cwd: workspaceRoot,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: testDatabaseUrl, ...environment },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
  // The fixture's answer is its last line; a library may log before it.
  const lines = output.trim().split('\n')
  return JSON.parse(lines[lines.length - 1] || '{}') as ClaimResult
}

const ME = `query Me { me { id firstName hasPassword twoFactorEnabled } }`

type MeResult = {
  me: { id: string; firstName: string; hasPassword: boolean | null; twoFactorEnabled: boolean }
}

function row(statement: string, userId: string): string {
  return sql(statement, { userId })
}

/** What must survive: the account's own rows and everything it belongs to. */
function dataOf(userId: string): Record<string, string> {
  return {
    user: row(
      `SELECT "firstName", "lastName", "displayName", "isActive", "createdAt" FROM "User" WHERE id = :'userId'`,
      userId,
    ),
    memberships: row(
      `SELECT "organizationId", "roleId" FROM "OrganizationMember" WHERE "userId" = :'userId' ORDER BY 1`,
      userId,
    ),
    organizations: row(
      `SELECT o.id, o.name FROM "Organization" o JOIN "OrganizationMember" m ON m."organizationId" = o.id
        WHERE m."userId" = :'userId' ORDER BY 1`,
      userId,
    ),
    emails: row(
      `SELECT id, email, "primary" FROM "Email" WHERE "userId" = :'userId' ORDER BY id`,
      userId,
    ),
    apiTokens: row(
      `SELECT id, name FROM "ApiToken" WHERE "userId" = :'userId' ORDER BY id`,
      userId,
    ),
    sessions: row(`SELECT count(*) FROM "UserSession" WHERE "userId" = :'userId'`, userId),
    passwordHistory: row(
      `SELECT count(*) FROM "PasswordHistory" WHERE "userId" = :'userId'`,
      userId,
    ),
  }
}

/**
 * An account as someone who does not own the address could have set it up: a password, a session,
 * an API token, an authenticator, a provider link of their own, a pending password reset and a
 * pending second address, on a primary address that was never verified.
 */
async function accountSetUpWithoutProof() {
  const userData = UserFactory.create()
  const user = await TestHelpers.registerUser(userData)

  const generated = await TestHelpers.authenticatedGraphql<{ generateApiToken: { token: string } }>(
    `mutation Generate($input: GenerateApiTokenInput!, $confirmation: AccountConfirmationInput) { generateApiToken(input: $input, confirmation: $confirmation) { token } }`,
    user,
    {
      input: { name: 'set up before proof' },
      confirmation: { currentPassword: userData.password },
    },
  )
  expect(generated.data.errors).toBeUndefined()
  const apiTokenUser: TestUser = {
    ...user,
    tokens: { accessToken: generated.data.data.generateApiToken.token },
  }

  const setup = await TestHelpers.authenticatedGraphql<{ setup2FA: { secret: string } }>(
    `mutation Setup2FA { setup2FA { secret } }`,
    user,
  )
  const secret = setup.data.data.setup2FA.secret
  const enabled = await TestHelpers.authenticatedGraphql(
    `mutation Enable2FA($input: Verify2FAInput!) { enable2FA(input: $input) { success } }`,
    user,
    {
      input: {
        code: speakeasy.totp({ secret, encoding: 'base32' }),
        currentPassword: userData.password,
      },
    },
  )
  expect(enabled.data.errors).toBeUndefined()

  // The state REQUIRE_EMAIL_VERIFICATION=false leaves a signup in (the suite's API requires
  // verification, so the account is set up verified and then put back), plus what cannot be made
  // through this API: another provider's link and a pending second address.
  sql(
    `UPDATE "Email" SET verified = false WHERE "userId" = :'userId' AND "primary";
     UPDATE "User" SET "accountVerifiedAt" = NULL, "emailValidated" = false,
       "passwordResetToken" = :'reset', "passwordResetExpires" = now() + interval '1 hour'
       WHERE id = :'userId';
     INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'linkId', now(), 'github', :'linkId', :'userId');
     INSERT INTO "Email" (id, "updatedAt", email, "primary", verified, "verifyToken", "verifyExpires", "userId")
       VALUES (:'emailId', now(), :'second', false, false, :'emailId', now() + interval '1 day', :'userId');`,
    {
      userId: user.id,
      reset: `reset-${randomUUID()}`,
      linkId: randomUUID(),
      emailId: randomUUID(),
      second: `second-${randomUUID()}@example.com`,
    },
  )
  return { user, userData, apiTokenUser }
}

describe('Provider sign-in onto an account that never proved its address', () => {
  it('gives the account to the provider user: earlier credentials stop working, the data stays', async () => {
    const { user, userData, apiTokenUser } = await accountSetUpWithoutProof()
    const before = dataOf(user.id)
    const generationBefore = Number(
      row(`SELECT "authGeneration" FROM "User" WHERE id = :'userId'`, user.id),
    )
    // Both credentials work until the address is proven.
    expect(
      (await TestHelpers.authenticatedGraphql<MeResult>(ME, apiTokenUser)).data.data.me.id,
    ).toBe(user.id)

    const ownerIdentity = `g-owner-${randomUUID()}`
    const claim = providerSignIn(userData.email.toUpperCase(), ownerIdentity)

    expect(claim).toMatchObject({
      result: 'claimed',
      revokedApiTokens: 1,
      removedProviders: 1,
      authGeneration: generationBefore + 1,
    })
    expect((claim as { revokedSessions: number }).revokedSessions).toBeGreaterThanOrEqual(1)

    // Nothing of the account was deleted or rewritten.
    expect(dataOf(user.id)).toEqual(before)

    // The credentials themselves are gone.
    expect(
      row(
        `SELECT password IS NULL, "twoFactorEnabled", "twoFactorSecret" IS NULL,
                cardinality("twoFactorRecoveryCodes"), "twoFactorMethod",
                "passwordResetToken" IS NULL, "emailValidated", "accountVerifiedAt" IS NOT NULL
           FROM "User" WHERE id = :'userId'`,
        user.id,
      ),
    ).toBe('t|f|t|0|NONE|t|t|t')
    expect(
      row(`SELECT verified FROM "Email" WHERE "userId" = :'userId' AND "primary"`, user.id),
    ).toBe('t')
    expect(
      row(
        `SELECT count(*) FROM "Email" WHERE "userId" = :'userId' AND "verifyToken" IS NOT NULL`,
        user.id,
      ),
    ).toBe('0')
    expect(
      row(`SELECT count(*) FROM "UserSession" WHERE "userId" = :'userId' AND "isValid"`, user.id),
    ).toBe('0')
    expect(
      row(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId' AND NOT revoked`, user.id),
    ).toBe('0')
    expect(
      row(
        `SELECT provider, "providerUserId" FROM "OAuthAccount" WHERE "userId" = :'userId'`,
        user.id,
      ),
    ).toBe(`google|${ownerIdentity}`)

    // And the API refuses each of them.
    for (const credential of [user, apiTokenUser]) {
      const refused = await TestHelpers.authenticatedGraphql<MeResult>(ME, credential)
      expect(refused.data.data?.me ?? null).toBeNull()
      expect(refused.data.errors?.[0]?.extensions?.['code']).toBe('UNAUTHENTICATED')
    }
    const login = await TestHelpers.graphql<{ login: { token: string | null } | null }>(
      `mutation Login($input: LoginInput!) { login(input: $input) { token requires2FA tempToken } }`,
      { input: { email: userData.email, password: userData.password } },
    )
    expect(login.data.data?.login?.token ?? null).toBeNull()
    expect(login.data.errors?.[0]?.message).toBeDefined()
    // No pending two-factor sign-in either: the authenticator enrolled before the proof is gone.
    expect(JSON.stringify(login.data)).not.toContain('tempToken":"')
  })

  it('leaves the owner an account that works: a password through the normal reset, then sign-in', async () => {
    const { user, userData } = await accountSetUpWithoutProof()
    providerSignIn(userData.email)

    expect(await TestHelpers.requestPasswordReset(userData.email)).toBe(true)
    const resetToken = randomBytes(32).toString('hex')
    sql(
      `UPDATE "User" SET "passwordResetToken" = :'token', "passwordResetExpires" = now() + interval '1 hour' WHERE id = :'userId'`,
      { userId: user.id, token: resetToken },
    )
    const reset = await TestHelpers.graphql(
      `mutation ResetPassword($input: ResetPasswordInput!) { resetPassword(input: $input) { id } }`,
      { input: { token: resetToken, password: 'OwnersOwnPassword123!' } },
    )
    expect(reset.data.errors).toBeUndefined()

    // No second factor is asked for: the one enrolled before the proof is gone.
    const owner = await TestHelpers.loginUser(userData.email, 'OwnersOwnPassword123!')
    const me = await TestHelpers.authenticatedGraphql<MeResult>(ME, owner)
    expect(me.data.errors).toBeUndefined()
    expect(me.data.data.me).toMatchObject({
      id: user.id,
      firstName: userData.firstName,
      hasPassword: true,
      twoFactorEnabled: false,
    })
  })

  it('writes nothing when the address was proven meanwhile (the claim runs once)', async () => {
    const { user, userData } = await accountSetUpWithoutProof()
    const firstIdentity = `g-first-${randomUUID()}`
    expect(providerSignIn(userData.email, firstIdentity).result).toBe('claimed')
    const after = row(
      `SELECT "authGeneration", "updatedAt" FROM "User" WHERE id = :'userId'`,
      user.id,
    )

    // A second provider identity arriving with the same address finds it proven.
    expect(providerSignIn(userData.email)).toEqual({ result: 'changed' })

    expect(
      row(`SELECT "authGeneration", "updatedAt" FROM "User" WHERE id = :'userId'`, user.id),
    ).toBe(after)
    expect(
      row(`SELECT "providerUserId" FROM "OAuthAccount" WHERE "userId" = :'userId'`, user.id),
    ).toBe(firstIdentity)
  })
})

// An email change rewrites the primary address in place as unverified, so the Email row alone
// looks like a signup that never verified. Such an account is somebody's: a provider sign-in at
// the new (possibly mistyped) address must not take it, and must change nothing.
describe('Provider sign-in onto an established account whose primary address is unverified', () => {
  /** Everything a claim would rewrite. */
  function credentialsOf(userId: string): string {
    return [
      row(
        `SELECT password, "authGeneration", "twoFactorEnabled", "emailValidated",
                "accountVerifiedAt" IS NOT NULL FROM "User" WHERE id = :'userId'`,
        userId,
      ),
      row(
        `SELECT email, verified, "verifyToken" FROM "Email" WHERE "userId" = :'userId' ORDER BY id`,
        userId,
      ),
      row(`SELECT count(*) FROM "UserSession" WHERE "userId" = :'userId' AND "isValid"`, userId),
      row(`SELECT count(*) FROM "OAuthAccount" WHERE "userId" = :'userId'`, userId),
    ].join(' / ')
  }

  it('refuses, and alters nothing, while a verified account has an email change pending', async () => {
    const userData = UserFactory.create()
    const user = await TestHelpers.registerUser(userData)
    const newEmail = `moved-${randomUUID()}@example.com`
    const changed = await TestHelpers.authenticatedGraphql(
      `mutation($input: ChangeEmailInput!) { changeEmail(input: $input) }`,
      user,
      { input: { newEmail, currentPassword: userData.password } },
    )
    expect(changed.data.errors).toBeUndefined()
    // The state the change leaves: the new address is primary, unverified, with a link pending.
    expect(
      row(
        `SELECT email, verified, "verifyToken" IS NOT NULL FROM "Email" WHERE "userId" = :'userId' AND "primary"`,
        user.id,
      ),
    ).toBe(`${newEmail}|f|t`)
    const before = credentialsOf(user.id)

    // Whoever owns the new address signs in with a provider that verified it.
    expect(providerSignIn(newEmail)).toEqual({ result: 'changed' })

    expect(credentialsOf(user.id)).toBe(before)
    // The owner's session and password still work.
    const me = await TestHelpers.authenticatedGraphql<MeResult>(ME, user)
    expect(me.data.data.me.id).toBe(user.id)
    const owner = await TestHelpers.loginUser(newEmail, userData.password)
    expect(owner.id).toBe(user.id)
  })

  it('refuses a verified account whose changed address has no link pending any more', async () => {
    const userData = UserFactory.create()
    const user = await TestHelpers.registerUser(userData)
    sql(
      `UPDATE "Email" SET verified = false WHERE "userId" = :'userId' AND "primary";
       UPDATE "User" SET "emailValidated" = false WHERE id = :'userId';`,
      { userId: user.id },
    )
    const before = credentialsOf(user.id)

    expect(providerSignIn(userData.email)).toEqual({ result: 'changed' })

    expect(credentialsOf(user.id)).toBe(before)
  })

  it('refuses an account with an unverified primary address and a verified secondary one', async () => {
    const { user, userData } = await accountSetUpWithoutProof()
    sql(
      `INSERT INTO "Email" (id, "updatedAt", email, "primary", verified, "userId")
         VALUES (:'emailId', now(), :'second', false, true, :'userId');`,
      {
        userId: user.id,
        emailId: randomUUID(),
        second: `proven-${randomUUID()}@example.com`,
      },
    )
    const before = credentialsOf(user.id)

    expect(providerSignIn(userData.email)).toEqual({ result: 'changed' })

    expect(credentialsOf(user.id)).toBe(before)
    expect((await TestHelpers.authenticatedGraphql<MeResult>(ME, user)).data.data.me.id).toBe(
      user.id,
    )
  })
})

// The fixture above ships with every project made from the template.
describe('The provider sign-in fixture', () => {
  it.each([['development'], ['production'], ['']])(
    'refuses to run with NODE_ENV=%s, and writes nothing',
    async nodeEnv => {
      const { user, userData } = await accountSetUpWithoutProof()
      const before = row(
        `SELECT password, "authGeneration" FROM "User" WHERE id = :'userId'`,
        user.id,
      )

      expect(() => providerSignIn(userData.email, undefined, { NODE_ENV: nodeEnv })).toThrow(
        /NODE_ENV=test/,
      )

      expect(
        row(`SELECT password, "authGeneration" FROM "User" WHERE id = :'userId'`, user.id),
      ).toBe(before)
    },
  )

  it('refuses a database that is not a disposable test database on this machine', () => {
    expect(() =>
      providerSignIn('nobody@example.com', undefined, {
        DATABASE_URL: 'postgresql://user:pw@db.example.com:5432/app',
        DIRECT_URL: '',
      }),
    ).toThrow(/Refusing to run/)
  })
})

describe('An account with no password (it signs in through a provider)', () => {
  /** A signed-in account whose password was removed, as after a provider sign-in proved it. */
  async function providerOnlyAccount() {
    const userData = UserFactory.create()
    const user = await TestHelpers.registerUser(userData)
    sql(`UPDATE "User" SET password = NULL WHERE id = :'userId'`, { userId: user.id })
    return { user, userData }
  }

  function plantConfirmationCode(user: TestUser, code: string) {
    sql(
      `UPDATE "User" SET "emailVerificationCodeHash" = :'hash',
         "emailVerificationCodeExpires" = now() + interval '10 minutes',
         "emailVerificationCodeAttempts" = 0 WHERE id = :'userId'`,
      {
        userId: user.id,
        hash: accountConfirmationCodeHash(user.id, user.email.toLowerCase(), code),
      },
    )
  }

  const CHANGE_EMAIL = `mutation($input: ChangeEmailInput!) { changeEmail(input: $input) }`

  it('is told it has none, and is not given a password by registering the address again', async () => {
    const { user, userData } = await providerOnlyAccount()

    const me = await TestHelpers.authenticatedGraphql<MeResult>(ME, user)
    expect(me.data.data.me.hasPassword).toBe(false)

    // The mirror image of the provider rule: a password signup for the address gains nothing.
    const again = await TestHelpers.graphql(
      `mutation Register($input: RegisterInput!) { register(input: $input) { token status } }`,
      {
        input: {
          firstName: 'Someone',
          lastName: 'Else',
          email: userData.email.toUpperCase(),
          password: 'SomeoneElses123!',
          organizationName: 'Elsewhere',
        },
      },
    )
    expect(JSON.stringify(again.data.data ?? {})).not.toMatch(/"token":"/)
    expect(row(`SELECT password IS NULL FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')
    expect(
      sql(`SELECT count(*) FROM "Email" WHERE lower(email) = lower(:'email')`, {
        email: userData.email,
      }),
    ).toBe('1')
    const login = await TestHelpers.graphql<{ login: { token: string | null } | null }>(
      `mutation Login($input: LoginInput!) { login(input: $input) { token } }`,
      { input: { email: userData.email, password: 'SomeoneElses123!' } },
    )
    expect(login.data.data?.login?.token ?? null).toBeNull()
  })

  it('changes its email only with the code mailed to its current address', async () => {
    const { user } = await providerOnlyAccount()
    const newEmail = `moved-${randomUUID()}@example.com`
    const change = (input: Record<string, string>) =>
      TestHelpers.authenticatedGraphql<{ changeEmail: boolean }>(CHANGE_EMAIL, user, {
        input: { newEmail, ...input },
      })
    const primary = () =>
      row(`SELECT email FROM "Email" WHERE "userId" = :'userId' AND "primary"`, user.id)

    const without = await change({})
    expect(without.data.errors?.[0]?.extensions?.['code']).toBe('REAUTHENTICATION_REQUIRED')

    const requested = await TestHelpers.authenticatedGraphql<{
      requestAccountConfirmationCode: boolean
    }>(`mutation { requestAccountConfirmationCode }`, user)
    expect(requested.data.errors).toBeUndefined()
    expect(requested.data.data.requestAccountConfirmationCode).toBe(true)
    expect(
      row(
        `SELECT "emailVerificationCodeHash" IS NOT NULL FROM "User" WHERE id = :'userId'`,
        user.id,
      ),
    ).toBe('t')

    // The mail is mocked, so the spec plants a code it knows in place of the one sent.
    plantConfirmationCode(user, '482913')
    const wrong = await change({ emailCode: '000000' })
    expect(wrong.data.errors?.[0]?.message).toBeDefined()
    expect(primary()).toBe(user.email.toLowerCase())

    const confirmed = await change({ emailCode: '482913' })
    expect(confirmed.data.errors).toBeUndefined()
    expect(primary()).toBe(newEmail)
    // Single use.
    expect(
      row(`SELECT "emailVerificationCodeHash" IS NULL FROM "User" WHERE id = :'userId'`, user.id),
    ).toBe('t')
  })
})

describe('An account with a password confirms sensitive changes with it', () => {
  it('refuses an email change, and enabling 2FA, on the session alone', async () => {
    const userData = UserFactory.create()
    const user = await TestHelpers.registerUser(userData)
    const newEmail = `moved-${randomUUID()}@example.com`
    const primary = () =>
      row(`SELECT email FROM "Email" WHERE "userId" = :'userId' AND "primary"`, user.id)

    const bare = await TestHelpers.authenticatedGraphql(
      `mutation($input: ChangeEmailInput!) { changeEmail(input: $input) }`,
      user,
      { input: { newEmail } },
    )
    expect(bare.data.errors?.[0]?.extensions?.['code']).toBe('REAUTHENTICATION_REQUIRED')
    const guessed = await TestHelpers.authenticatedGraphql(
      `mutation($input: ChangeEmailInput!) { changeEmail(input: $input) }`,
      user,
      { input: { newEmail, currentPassword: 'NotThePassword123!' } },
    )
    expect(guessed.data.errors?.[0]?.message).toMatch(/password is incorrect/i)
    expect(primary()).toBe(user.email.toLowerCase())

    // No code is mailed to stand in for a password the account has.
    const code = await TestHelpers.authenticatedGraphql(
      `mutation { requestAccountConfirmationCode }`,
      user,
    )
    expect(code.data.errors?.[0]?.message).toMatch(/password/i)

    const setup = await TestHelpers.authenticatedGraphql<{ setup2FA: { secret: string } }>(
      `mutation Setup2FA { setup2FA { secret } }`,
      user,
    )
    const totp = () =>
      speakeasy.totp({ secret: setup.data.data.setup2FA.secret, encoding: 'base32' })
    const enable = (input: Record<string, string>) =>
      TestHelpers.authenticatedGraphql<{ enable2FA: { success: boolean } }>(
        `mutation Enable2FA($input: Verify2FAInput!) { enable2FA(input: $input) { success } }`,
        user,
        { input: { code: totp(), ...input } },
      )
    expect((await enable({})).data.errors?.[0]?.extensions?.['code']).toBe(
      'REAUTHENTICATION_REQUIRED',
    )
    expect(row(`SELECT "twoFactorEnabled" FROM "User" WHERE id = :'userId'`, user.id)).toBe('f')
    const enabled = await enable({ currentPassword: userData.password as string })
    expect(enabled.data.errors).toBeUndefined()
    expect(row(`SELECT "twoFactorEnabled" FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')

    const me = await TestHelpers.authenticatedGraphql<MeResult>(ME, user)
    expect(me.data.data.me.hasPassword).toBe(true)
  })
})
