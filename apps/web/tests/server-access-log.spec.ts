// @vitest-environment node
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { accessLog, REDACTED, redactUrl } from '../access-log.js'

// The links the API emails put a single-use secret in the query string, and morgan's formats print
// the whole URL. These pin what the web server's access log prints instead.

// Plain words on purpose: a literal that looks like a credential trips the secret scanners.
const SECRET = 'value-that-must-never-be-logged'

// morgan ships no type declarations; this is the part of it server.js uses.
type Morgan = ((format: string, options?: object) => express.RequestHandler) & {
  token: (
    name: string,
    callback: (req: { originalUrl?: string; url?: string }) => string,
  ) => unknown
}
const morgan = createRequire(import.meta.url)('morgan') as Morgan

describe('redactUrl', () => {
  it.each([
    [
      'the password reset link',
      `/reset-password?token=${SECRET}`,
      '/reset-password?token=[redacted]',
    ],
    [
      'the email verification link',
      `/verify-email?token=${SECRET}&type=initial`,
      '/verify-email?token=[redacted]&type=initial',
    ],
    [
      'the keep-my-account link',
      `/verify-email?type=keep&token=${SECRET}`,
      '/verify-email?type=keep&token=[redacted]',
    ],
    [
      'the invitation link',
      `/accept-invitation?token=${SECRET}`,
      '/accept-invitation?token=[redacted]',
    ],
    [
      'the provider sign-in 2FA hand-off',
      `/login?oauth_2fa=${SECRET}&provider=google`,
      '/login?oauth_2fa=[redacted]&provider=google',
    ],
    [
      'the MCP consent request',
      `/mcp-connect?request=${SECRET}`,
      '/mcp-connect?request=[redacted]',
    ],
    [
      'the checkout return',
      `/checkout/success?session_id=${SECRET}`,
      '/checkout/success?session_id=[redacted]',
    ],
    [
      'an OAuth callback',
      `/callback?code=${SECRET}&state=${SECRET}&scope=email`,
      '/callback?code=[redacted]&state=[redacted]&scope=email',
    ],
    [
      'names that say what they are, in any case',
      `/x?Access_Token=${SECRET}&client_secret=${SECRET}&code_verifier=${SECRET}&password=${SECRET}`,
      '/x?Access_Token=[redacted]&client_secret=[redacted]&code_verifier=[redacted]&password=[redacted]',
    ],
  ])('redacts %s', (_case, url, expected) => {
    expect(redactUrl(url)).toBe(expected)
    expect(redactUrl(url)).not.toContain(SECRET)
  })

  it('redacts a token inside a URL carried as a parameter, and keeps that URL readable', () => {
    const invitation = `/accept-invitation?token=${SECRET}`
    const login = `/login?return_url=${encodeURIComponent(invitation)}`

    expect(redactUrl(login)).toBe(
      `/login?return_url=${encodeURIComponent('/accept-invitation?token=[redacted]')}`,
    )
    // ...and one level further in (logout -> login -> invitation).
    const logout = `/logout?return_url=${encodeURIComponent(login)}`
    expect(redactUrl(logout)).not.toContain(SECRET)
    expect(decodeURIComponent(decodeURIComponent(redactUrl(logout)))).toContain(
      '/accept-invitation?token=[redacted]',
    )
  })

  it('replaces the whole value when URLs are nested deeper than it reads', () => {
    let url = `/accept-invitation?token=${SECRET}`
    for (let depth = 0; depth < 6; depth++) url = `/login?return_url=${encodeURIComponent(url)}`

    expect(redactUrl(url)).not.toContain(SECRET)
    expect(decodeURIComponent(decodeURIComponent(decodeURIComponent(redactUrl(url))))).toContain(
      `return_url=${REDACTED}`,
    )
  })

  it('leaves URLs without a secret exactly as they came', () => {
    for (const url of [
      '/',
      '/dashboard',
      '/login?expired',
      '/login?return_url=%2Fsettings%2Fmembers',
      '/pricing?plan=pro&interval=year',
      '/auth/oauth-error?error=access_denied&provider=github',
      '/search?q=a%20b+c&empty=',
    ]) {
      expect(redactUrl(url)).toBe(url)
    }
  })

  it.each([
    'api_key',
    'apikey',
    'key',
    'jwt',
    'id_jwt',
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

  it('redacts a token inside a nested URL that was encoded twice', () => {
    const invitation = `/accept-invitation?token=${SECRET}`
    const twice = encodeURIComponent(encodeURIComponent(invitation))

    const logged = redactUrl(`/login?return_url=${twice}`)

    expect(logged).not.toContain(SECRET)
    expect(logged).toBe(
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
    // A nested URL cut off in the middle of an escape, and a name that does not decode.
    expect(redactUrl(`/login?return_url=%2Fx%3Ftoken%3D${SECRET}%E0%A4%A&x=%zz&ok=1`)).toBe(
      '/login?return_url=[redacted]&x=[redacted]&ok=1',
    )
    expect(redactUrl(`/login?%E0%A4%A=${SECRET}`)).toBe('/login?%E0%A4%A=[redacted]')
  })

  it('copes with a malformed escape, an empty secret and a missing URL', () => {
    expect(redactUrl(`/reset-password?token=%E0%A4%A&x=%zz`)).toBe(
      '/reset-password?token=[redacted]&x=[redacted]',
    )
    expect(redactUrl('/reset-password?token=')).toBe('/reset-password?token=')
    expect(redactUrl(undefined)).toBe('')
  })

  it('drops a fragment instead of printing it', () => {
    expect(redactUrl(`/login?next=1#access_token=${SECRET}`)).toBe('/login?next=1')
  })
})

describe.each(['tiny', 'dev'])('the access log, morgan(%s) as server.js sets it up', format => {
  const lines: string[] = []
  let server: Server
  let port = 0

  beforeAll(async () => {
    const app = express()
    app.use(
      accessLog(morgan, format, { stream: { write: (line: string) => void lines.push(line) } }),
    )
    app.use((_req, res) => void res.status(200).send('ok'))
    server = createServer(app)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    )
  })

  const get = (path: string) =>
    new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path }, res => {
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      req.end()
    })

  it('still logs the request, with its path, and never the token', async () => {
    await get(`/reset-password?token=${SECRET}`)
    await get(`/login?return_url=${encodeURIComponent(`/accept-invitation?token=${SECRET}`)}`)
    await get('/dashboard?tab=billing')

    const logged = lines.join('')
    expect(lines).toHaveLength(3)
    expect(logged).not.toContain(SECRET)
    expect(lines[0]).toContain('GET /reset-password?token=[redacted]')
    expect(lines[0]).toContain('200')
    expect(lines[1]).toContain('GET /login?return_url=')
    expect(lines[2]).toContain('GET /dashboard?tab=billing')
  })
})

// The logger above is built the way server.js builds its own. This pins that server.js does: a
// plain `morgan('tiny')` there would print every token again, and nothing else would notice.
describe('apps/web/server.js', () => {
  const source = readFileSync(new URL('../server.js', import.meta.url), 'utf8')
  const code = source
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')

  it('builds every access logger with accessLog', () => {
    expect(code).toContain("import { accessLog } from './access-log.js'")
    expect(code.match(/app\.use\(accessLog\(morgan, '[a-z]+'\)\)/g)).toHaveLength(2)
  })

  it('never calls morgan itself', () => {
    expect(code).not.toMatch(/\bmorgan\s*\(/)
    expect(code).not.toMatch(/morgan\.(token|format|compile)/)
  })
})
