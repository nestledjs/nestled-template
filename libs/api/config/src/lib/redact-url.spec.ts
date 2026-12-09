import { redactUrl } from './redact-url'

// Plain words on purpose: a literal that looks like a credential trips the secret scanners.
const SECRET = 'value-that-must-never-be-logged'

describe('redactUrl', () => {
  it.each([
    [
      'the provider sign-in callback',
      `/api/auth/google/callback?code=${SECRET}&state=${SECRET}&scope=email+profile`,
      '/api/auth/google/callback?code=[redacted]&state=[redacted]&scope=email+profile',
    ],
    [
      'the MCP authorization request',
      `/api/mcp/authorize?response_type=code&client_id=abc&code_challenge=${SECRET}&state=${SECRET}`,
      '/api/mcp/authorize?response_type=code&client_id=abc&code_challenge=[redacted]&state=[redacted]',
    ],
    [
      'the pending MCP consent lookup',
      `/api/mcp/authorize/pending?request=${SECRET}`,
      '/api/mcp/authorize/pending?request=[redacted]',
    ],
    [
      'an emailed link',
      `/verify-email?token=${SECRET}&type=change`,
      '/verify-email?token=[redacted]&type=change',
    ],
    [
      'names that say what they are, in any case',
      `/x?Access_Token=${SECRET}&client_secret=${SECRET}&password=${SECRET}&session_id=${SECRET}`,
      '/x?Access_Token=[redacted]&client_secret=[redacted]&password=[redacted]&session_id=[redacted]',
    ],
  ])('redacts %s', (_case, url, expected) => {
    expect(redactUrl(url)).toBe(expected)
  })

  it('redacts a secret inside a URL carried as a parameter, and keeps that URL readable', () => {
    const authorize = `/api/mcp/authorize?client_id=abc&state=${SECRET}`
    const login = `/login?return_url=${encodeURIComponent(authorize)}`

    expect(redactUrl(login)).toBe(
      `/login?return_url=${encodeURIComponent('/api/mcp/authorize?client_id=abc&state=[redacted]')}`,
    )
  })

  it('replaces the whole value when URLs are nested deeper than it reads', () => {
    let url = `/accept-invitation?token=${SECRET}`
    for (let depth = 0; depth < 6; depth++) url = `/login?return_url=${encodeURIComponent(url)}`

    expect(redactUrl(url)).not.toContain(SECRET)
    expect(decodeURIComponent(decodeURIComponent(decodeURIComponent(redactUrl(url))))).toContain(
      'return_url=[redacted]',
    )
  })

  it('leaves URLs without a secret exactly as they came', () => {
    for (const url of [
      '/api/uptime',
      '/graphql',
      '/api/auth/google/authorize?redirect=%2Fdashboard',
      '/uploads/a.png?v=3&empty=',
      '/api/x?flag',
    ]) {
      expect(redactUrl(url)).toBe(url)
    }
  })

  it.each([
    'api_key',
    'apikey',
    'key',
    'jwt',
    'auth',
    'authorization',
    'session',
    'sessionid',
    'assertion',
    'client_assertion',
    'SAMLResponse',
    'SAMLRequest',
  ])('redacts a parameter named %s', name => {
    expect(redactUrl(`/x?${name}=${SECRET}&page=2`)).toBe(`/x?${name}=[redacted]&page=2`)
  })

  it('redacts a secret inside a nested URL that was encoded twice', () => {
    const twice = encodeURIComponent(encodeURIComponent(`/accept-invitation?token=${SECRET}`))

    expect(redactUrl(`/login?return_url=${twice}`)).toBe(
      `/login?return_url=${encodeURIComponent('/accept-invitation?token=[redacted]')}`,
    )
  })

  it('redacts a secret in a bare query string or a fragment carried as a parameter', () => {
    expect(redactUrl(`/login?next=${encodeURIComponent(`token=${SECRET}&x=1`)}`)).toBe(
      `/login?next=${encodeURIComponent('token=[redacted]&x=1')}`,
    )
    expect(redactUrl(`/login?next=${encodeURIComponent(`/app#access_token=${SECRET}`)}`)).toBe(
      `/login?next=${encodeURIComponent('/app')}`,
    )
  })

  it('redacts the whole value when it cannot be decoded: what cannot be read is not printed', () => {
    expect(redactUrl(`/login?return_url=%2Fx%3Ftoken%3D${SECRET}%E0%A4%A&y=%zz&ok=1`)).toBe(
      '/login?return_url=[redacted]&y=[redacted]&ok=1',
    )
    expect(redactUrl(`/login?%E0%A4%A=${SECRET}`)).toBe('/login?%E0%A4%A=[redacted]')
  })

  it('copes with a malformed escape, an empty secret, a fragment and a missing URL', () => {
    expect(redactUrl('/x?token=%E0%A4%A&y=%zz')).toBe('/x?token=[redacted]&y=[redacted]')
    expect(redactUrl('/x?token=')).toBe('/x?token=')
    expect(redactUrl(`/x?a=1#access_token=${SECRET}`)).toBe('/x?a=1')
    expect(redactUrl(undefined)).toBe('')
  })
})
