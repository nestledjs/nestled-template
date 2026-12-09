import { describe, expect, it } from 'vitest'
import * as speakeasy from 'speakeasy'
import { TestHelpers } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql } from '../support/test-db'

// The code step of a two-factor sign-in allows a handful of attempts per pending sign-in, counted
// one by one however they arrive: as separate requests, or as several fields of one GraphQL
// document. Past them the pending sign-in is void, and the right code no longer completes it.

const ATTEMPTS_PER_SIGN_IN = 5

async function accountWithTwoFactor() {
  const userData = UserFactory.create()
  const user = await TestHelpers.registerUser(userData)
  const setup = await TestHelpers.authenticatedGraphql<{ setup2FA: { secret: string } }>(
    `mutation Setup2FA { setup2FA { secret } }`,
    user,
  )
  const secret = setup.data.data.setup2FA.secret
  const code = () => speakeasy.totp({ secret, encoding: 'base32' })
  const enabled = await TestHelpers.authenticatedGraphql(
    `mutation Enable2FA($input: Verify2FAInput!) { enable2FA(input: $input) { success } }`,
    user,
    { input: { code: code(), currentPassword: userData.password } },
  )
  expect(enabled.data.errors).toBeUndefined()

  const pendingSignIn = async (): Promise<string> => {
    const login = await TestHelpers.graphql<{ login: { tempToken: string } }>(
      `mutation Login($input: LoginInput!) { login(input: $input) { tempToken } }`,
      { input: { email: userData.email, password: userData.password } },
    )
    expect(login.data.errors).toBeUndefined()
    return login.data.data.login.tempToken
  }
  return { user, code, pendingSignIn }
}

const COMPLETE = `mutation Complete2FA($tempToken: String!, $code: String!) {
  complete2FALogin(tempToken: $tempToken, code: $code) { token }
}`

/** Codes that are not the current one, nor one the verification window would accept. */
function wrongCodes(count: number, valid: string): string[] {
  const codes: string[] = []
  for (let value = 0; codes.length < count; value++) {
    const code = String(100000 + value * 7919).slice(0, 6)
    if (code !== valid) codes.push(code)
  }
  return codes
}

describe('Authentication: attempts at the two-factor step are limited', () => {
  it('counts every field of one request as its own attempt', async () => {
    const { code, pendingSignIn } = await accountWithTwoFactor()
    const tempToken = await pendingSignIn()
    const guesses = wrongCodes(8, code())

    // One document, many attempts: each field names its own code.
    const fields = guesses
      .map(
        (guess, index) =>
          `a${index}: complete2FALogin(tempToken: $tempToken, code: "${guess}") { token }`,
      )
      .join('\n')
    const response = await TestHelpers.graphql<Record<string, { token: string } | null>>(
      `mutation Many($tempToken: String!) {\n${fields}\n}`,
      { tempToken },
    )

    const errors = response.data.errors ?? []
    expect(errors).toHaveLength(guesses.length)
    const voided = errors.filter(
      error => error.extensions?.['code'] === 'TWO_FACTOR_ATTEMPTS_EXCEEDED',
    )
    expect(voided).toHaveLength(guesses.length - ATTEMPTS_PER_SIGN_IN)
    expect(Object.values(response.data.data ?? {}).every(value => value === null)).toBe(true)

    // The pending sign-in is spent: the right code does not complete it.
    const late = await TestHelpers.graphql(COMPLETE, { tempToken, code: code() })
    expect(late.data.errors?.[0]?.extensions?.['code']).toBe('TWO_FACTOR_ATTEMPTS_EXCEEDED')
    expect(JSON.stringify(late.data.data ?? {})).not.toMatch(/"token":"/)
  })

  it('voids the pending sign-in after its wrong codes, and a new sign-in works', async () => {
    const { code, pendingSignIn } = await accountWithTwoFactor()
    const tempToken = await pendingSignIn()

    for (const guess of wrongCodes(ATTEMPTS_PER_SIGN_IN, code())) {
      const wrong = await TestHelpers.graphql(COMPLETE, { tempToken, code: guess })
      expect(wrong.data.errors?.[0]?.message).toMatch(/invalid 2fa code/i)
    }
    const spent = await TestHelpers.graphql(COMPLETE, { tempToken, code: code() })
    expect(spent.data.errors?.[0]?.extensions?.['code']).toBe('TWO_FACTOR_ATTEMPTS_EXCEEDED')

    // Not a lockout: signing in again gives a new pending sign-in, and the right code completes it.
    const fresh = await TestHelpers.graphql<{ complete2FALogin: { token: string } }>(COMPLETE, {
      tempToken: await pendingSignIn(),
      code: code(),
    })
    expect(fresh.data.errors).toBeUndefined()
    expect(fresh.data.data.complete2FALogin.token).toEqual(expect.any(String))
  })

  it('limits the account across sign-ins, and gives backup codes no way around it', async () => {
    const { user, code, pendingSignIn } = await accountWithTwoFactor()
    // Two pending sign-ins' worth of wrong codes: the per-account limit for the window.
    for (let signIn = 0; signIn < 2; signIn++) {
      const tempToken = await pendingSignIn()
      for (const guess of wrongCodes(ATTEMPTS_PER_SIGN_IN, code())) {
        await TestHelpers.graphql(COMPLETE, { tempToken, code: guess })
      }
    }
    const recoveryCodesBefore = sql(
      `SELECT cardinality("twoFactorRecoveryCodes") FROM "User" WHERE id = :'userId'`,
      { userId: user.id },
    )

    // A new sign-in does not start a new run, for an authenticator code or a backup code.
    for (const attempt of [code(), 'ABCD-EFGH-IJKL']) {
      const limited = await TestHelpers.graphql(COMPLETE, {
        tempToken: await pendingSignIn(),
        code: attempt,
      })
      expect(limited.data.errors?.[0]?.message).toMatch(/too many incorrect codes/i)
      expect(JSON.stringify(limited.data.data ?? {})).not.toMatch(/"token":"/)
    }
    expect(
      sql(`SELECT cardinality("twoFactorRecoveryCodes") FROM "User" WHERE id = :'userId'`, {
        userId: user.id,
      }),
    ).toBe(recoveryCodesBefore)
  })
})
