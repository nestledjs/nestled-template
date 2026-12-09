import {
  issueOAuthState,
  OAUTH_STATE_TTL_MS,
  oauthNonceFor,
  oauthStateCookieName,
  oauthStateCookieOptions,
  oauthStateMatches,
} from './oauth-state'

const SECRET = 'state-signing-secret'

describe('OAuth state', () => {
  it('accepts the state a browser was given, for the provider it was given for', () => {
    const { state, cookieValue } = issueOAuthState(SECRET, 'google')

    expect(oauthStateMatches(SECRET, 'google', state, [cookieValue])).toBe(true)
  })

  it('issues unguessable, different states', () => {
    const first = issueOAuthState(SECRET, 'google')
    const second = issueOAuthState(SECRET, 'google')

    expect(first.state).not.toBe(second.state)
    expect(Buffer.from(first.state, 'base64url')).toHaveLength(32)
  })

  it.each([
    ['no cookie', (_state: string, _cookie: string) => [] as string[]],
    ['two cookies', (_state: string, cookie: string) => [cookie, cookie]],
    ['an empty cookie', () => ['']],
    ['a cookie with a missing part', (_state: string, cookie: string) => [cookie.split('.')[0]]],
    ['a cookie with an extra part', (_state: string, cookie: string) => [`${cookie}.x`]],
  ])('refuses with %s', (_name, cookies) => {
    const { state, cookieValue } = issueOAuthState(SECRET, 'google')

    expect(oauthStateMatches(SECRET, 'google', state, cookies(state, cookieValue))).toBe(false)
  })

  it.each([[undefined], [null], ['']])('refuses a callback whose state is %p', state => {
    const { cookieValue } = issueOAuthState(SECRET, 'google')

    expect(oauthStateMatches(SECRET, 'google', state, [cookieValue])).toBe(false)
  })

  it('refuses another state, another provider, another secret', () => {
    const { state, cookieValue } = issueOAuthState(SECRET, 'google')
    const other = issueOAuthState(SECRET, 'google')

    expect(oauthStateMatches(SECRET, 'google', other.state, [cookieValue])).toBe(false)
    expect(oauthStateMatches(SECRET, 'github', state, [cookieValue])).toBe(false)
    expect(oauthStateMatches('another-secret', 'google', state, [cookieValue])).toBe(false)
  })

  it('refuses a cookie whose state or expiry was edited after signing', () => {
    const { state, cookieValue } = issueOAuthState(SECRET, 'google')
    const [, expires, signature] = cookieValue.split('.')

    expect(oauthStateMatches(SECRET, 'google', 'chosen', [`chosen.${expires}.${signature}`])).toBe(
      false,
    )
    const later = Number(expires) + 60_000
    expect(oauthStateMatches(SECRET, 'google', state, [`${state}.${later}.${signature}`])).toBe(
      false,
    )
  })

  it('expires', () => {
    const issuedAt = 1_000_000
    const { state, cookieValue } = issueOAuthState(SECRET, 'google', issuedAt)

    expect(
      oauthStateMatches(SECRET, 'google', state, [cookieValue], issuedAt + OAUTH_STATE_TTL_MS - 1),
    ).toBe(true)
    expect(
      oauthStateMatches(SECRET, 'google', state, [cookieValue], issuedAt + OAUTH_STATE_TTL_MS),
    ).toBe(false)
  })

  it('derives a stable nonce that differs per state and is not the state', () => {
    expect(oauthNonceFor('a')).toBe(oauthNonceFor('a'))
    expect(oauthNonceFor('a')).not.toBe(oauthNonceFor('b'))
    expect(oauthNonceFor('a')).not.toBe('a')
  })

  it('keeps the cookie from scripts and host-only, as a __Host- cookie must be', () => {
    // Path=/ and no Domain: a browser refuses a __Host- cookie set any other way.
    expect(oauthStateCookieOptions(true)).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      path: '/',
    })
    expect(oauthStateCookieOptions(false).secure).toBe(false)
  })

  it('names the cookie with the __Host- prefix over HTTPS, one per provider', () => {
    expect(oauthStateCookieName('google', true)).toBe('__Host-nestled_oauth_state_google')
    expect(oauthStateCookieName('github', true)).toBe('__Host-nestled_oauth_state_github')
  })

  it('uses the bare name over plain HTTP, where a browser refuses the prefix', () => {
    expect(oauthStateCookieName('google', false)).toBe('nestled_oauth_state_google')
  })
})
