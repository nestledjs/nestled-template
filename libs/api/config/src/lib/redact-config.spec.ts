import { configuration } from './configuration'
import { redactConfig } from './redact-config'

// Every secret the template's configuration() reads, with a value that cannot occur by accident.
const SECRET_ENV: Record<string, string> = {
  API_COOKIE_SECRET: 'cookie-secret-do-not-log',
  JWT_SECRET: 'jwt-secret-do-not-log',
  SMTP_PASS: 'smtp-pass-do-not-log',
  TWO_FACTOR_ENCRYPTION_KEY: 'two-factor-key-do-not-log',
  TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: 'previous-two-factor-key-do-not-log',
  GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret-do-not-log',
  GITHUB_OAUTH_CLIENT_SECRET: 'github-secret-do-not-log',
  TURNSTILE_SECRET_KEY: 'turnstile-secret-do-not-log',
}

describe('redactConfig', () => {
  const saved = Object.fromEntries(Object.keys(SECRET_ENV).map(key => [key, process.env[key]]))
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('keeps the cookie signing secret out of the DEBUG_CONFIG cookie dump', () => {
    process.env['API_COOKIE_SECRET'] = SECRET_ENV['API_COOKIE_SECRET']
    const cookie = configuration().api.cookie

    const logged = JSON.stringify(redactConfig(cookie))

    expect(logged).not.toContain(SECRET_ENV['API_COOKIE_SECRET'])
    expect(JSON.parse(logged)).toMatchObject({
      name: cookie.name,
      secret: '[set]',
      options: { httpOnly: true, path: '/' },
    })
  })

  it('keeps every secret out of a dump of the whole configuration', () => {
    Object.assign(process.env, SECRET_ENV)

    const logged = JSON.stringify(redactConfig(configuration()))

    for (const secret of Object.values(SECRET_ENV)) expect(logged).not.toContain(secret)
  })

  it('redacts the 2FA encryption key when it falls back to JWT_SECRET', () => {
    delete process.env['TWO_FACTOR_ENCRYPTION_KEY']
    process.env['JWT_SECRET'] = SECRET_ENV['JWT_SECRET']

    const redacted = redactConfig(configuration())

    expect(redacted.twoFactor.encryptionKey).toBe('[set]')
    expect(JSON.stringify(redacted)).not.toContain(SECRET_ENV['JWT_SECRET'])
  })

  it.each([
    ['pass', { pass: 'p' }, { pass: '[set]' }],
    ['password', { password: '' }, { password: '[unset]' }],
    ['secretKey', { secretKey: 's' }, { secretKey: '[set]' }],
    ['apiKey', { apiKey: 'k' }, { apiKey: '[set]' }],
    ['private_key', { private_key: undefined }, { private_key: '[unset]' }],
    ['encryptionKey', { encryptionKey: 'e' }, { encryptionKey: '[set]' }],
    ['signingKey', { signingKey: 's' }, { signingKey: '[set]' }],
    ['hmac_key', { hmac_key: 'h' }, { hmac_key: '[set]' }],
    ['dsn', { dsn: 'https://key@sentry.example.com/1' }, { dsn: '[set]' }],
    ['sentryDsn', { sentryDsn: null }, { sentryDsn: '[unset]' }],
    ['accessToken', { accessToken: 't' }, { accessToken: '[set]' }],
    ['credentials', { credentials: { id: 'x' } }, { credentials: '[set]' }],
  ])('redacts %s', (_key, input, expected) => {
    expect(redactConfig(input)).toEqual(expected)
  })

  it('leaves non-secret keys and numeric settings under secret-looking keys alone', () => {
    const input = { passive: true, user: 'mailer', port: 587, tokenTtlDays: 90, keyId: 'k-1' }

    expect(redactConfig(input)).toEqual(input)
  })

  it('redacts secrets at any depth, inside arrays too', () => {
    expect(
      redactConfig({
        turnstile: { secretKey: 'ts', enabled: true },
        providers: [{ name: 'a', apiKey: 'k-1' }],
      }),
    ).toEqual({
      turnstile: { secretKey: '[set]', enabled: true },
      providers: [{ name: 'a', apiKey: '[set]' }],
    })
  })

  it.each([
    [
      'postgres://user:hunter2@db.example.com:5432/app',
      'postgres://user:***@db.example.com:5432/app',
    ],
    ['redis://:hunter2@cache.example.com:6379', 'redis://:***@cache.example.com:6379'],
    [' postgres://user:hunter2@db.example.com/app', ' postgres://user:***@db.example.com/app'],
    ['amqps://svc:p%40ss@mq.example.com/vhost', 'amqps://svc:***@mq.example.com/vhost'],
    ['postgres://user:p@ss@word@db.example.com/app', 'postgres://user:***@db.example.com/app'],
    [
      'smtp://me@example.com:hunter2@smtp.example.com:587',
      'smtp://me@example.com:***@smtp.example.com:587',
    ],
    ['https://user@example.com/path', 'https://user@example.com/path'],
    ['https://example.com/a:b@c', 'https://example.com/a:b@c'],
    ['not a url: user:pass@host', 'not a url: user:pass@host'],
  ])('masks the password in the connection URL %s', (url, expected) => {
    expect(redactConfig({ databaseUrl: url, nested: [url] })).toEqual({
      databaseUrl: expected,
      nested: [expected],
    })
  })

  it('replaces a circular reference instead of recursing forever', () => {
    const config: Record<string, unknown> = { name: 'app', secret: 's' }
    config['self'] = config

    expect(redactConfig(config)).toEqual({ name: 'app', secret: '[set]', self: '[circular]' })
  })

  it('does not modify the object it is given', () => {
    const input = { secret: 'value', nested: { token: 'value', url: 'postgres://u:p@h/db' } }

    redactConfig(input)

    expect(input).toEqual({
      secret: 'value',
      nested: { token: 'value', url: 'postgres://u:p@h/db' },
    })
  })
})
