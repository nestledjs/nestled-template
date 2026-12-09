import { describe, it, expect } from 'vitest'
import * as speakeasy from 'speakeasy'
import { TestHelpers } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'

/**
 * The token `login` returns to a 2FA user stands for the password step only. It is signed with the
 * same secret as a session, so it must be refused everywhere a session is accepted, and only
 * `complete2FALogin`, with the code, may turn it into one.
 */
describe('Authentication: the 2FA hand-off token is not a session', () => {
  it('is refused as a bearer token, and the code step still signs the user in', async () => {
    const userData = UserFactory.create()
    const user = await TestHelpers.registerUser(userData)

    const setup = await TestHelpers.authenticatedGraphql<{ setup2FA: { secret: string } }>(
      `mutation Setup2FA { setup2FA { secret } }`,
      user,
    )
    expect(setup.data.errors).toBeUndefined()
    const secret: string = setup.data.data.setup2FA.secret
    const code = () => speakeasy.totp({ secret, encoding: 'base32' })

    const enable = await TestHelpers.authenticatedGraphql(
      `mutation Enable2FA($input: Verify2FAInput!) { enable2FA(input: $input) { success } }`,
      user,
      { input: { code: code(), currentPassword: userData.password } },
    )
    expect(enable.data.errors).toBeUndefined()

    const login = await TestHelpers.graphql<{
      login: { requires2FA: boolean; tempToken: string; token: string | null }
    }>(
      `mutation Login($input: LoginInput!) { login(input: $input) { requires2FA tempToken token } }`,
      { input: { email: userData.email, password: userData.password } },
    )
    expect(login.data.errors).toBeUndefined()
    expect(login.data.data.login.requires2FA).toBe(true)
    expect(login.data.data.login.token).toBeNull()
    const tempToken: string = login.data.data.login.tempToken

    const asBearer = await TestHelpers.authenticatedGraphql<{ me: { id: string } }>(
      `query Me { me { id } }`,
      { ...user, tokens: { ...user.tokens, accessToken: tempToken } as typeof user.tokens },
    )
    expect(asBearer.data.data?.me ?? null).toBeNull()
    expect(asBearer.data.errors?.[0]?.extensions?.['code']).toBe('UNAUTHENTICATED')

    const complete = await TestHelpers.graphql<{ complete2FALogin: { token: string } }>(
      `mutation Complete2FA($tempToken: String!, $code: String!) {
        complete2FALogin(tempToken: $tempToken, code: $code) { token }
      }`,
      { tempToken, code: code() },
    )
    expect(complete.data.errors).toBeUndefined()
    const sessionToken = complete.data.data.complete2FALogin.token

    const asSession = await TestHelpers.authenticatedGraphql<{ me: { id: string } }>(
      `query Me { me { id } }`,
      { ...user, tokens: { ...user.tokens, accessToken: sessionToken } as typeof user.tokens },
    )
    expect(asSession.data.errors).toBeUndefined()
    expect(asSession.data.data.me.id).toBe(user.id)
  })
})
