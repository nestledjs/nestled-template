import { configuration } from './configuration'
import {
  applyDevelopmentSecretDefaults,
  cookieSecret,
  DEVELOPMENT_ONLY_JWT_SECRET,
  isPlaceholderSecret,
  secretsAreEnforced,
  secretsReport,
  secretsStartupWarnings,
  twoFactorEncryptionKey,
  twoFactorPreviousEncryptionKeys,
} from './secrets'
import { validationSchema } from './validation'

// Long enough, and nothing the template ever published. Built here, not written out: a literal
// that looks like a key trips the secret scanner.
const REAL = 'a-secret-of-this-installation-'.repeat(3)
const OTHER = 'another-one-of-its-secrets-'.repeat(3)

// Every value the template has shown for one of the three variables.
const PUBLISHED = [
  'JWT_SECRET',
  'secret',
  'change-this-in-production',
  'change-this-to-a-random-32-character-key',
  'replace-with-a-real-secret',
  'replace-with-a-real-cookie-secret',
  DEVELOPMENT_ONLY_JWT_SECRET,
]

const production = (env: Record<string, string>): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  ...env,
})

describe('secretsAreEnforced', () => {
  it.each(['development', 'test'])('is off under NODE_ENV=%s', nodeEnv => {
    expect(secretsAreEnforced({ NODE_ENV: nodeEnv })).toBe(false)
  })

  it.each(['production', 'stage', 'Development', ''])('is on under NODE_ENV=%j', nodeEnv => {
    expect(secretsAreEnforced({ NODE_ENV: nodeEnv })).toBe(true)
  })

  it('is on when NODE_ENV is unset, unless this is a development build', () => {
    expect(secretsAreEnforced({}, null)).toBe(true)
    expect(secretsAreEnforced({}, 'production')).toBe(true)
    expect(secretsAreEnforced({}, 'development')).toBe(false)
    expect(secretsAreEnforced({ NODE_ENV: 'stage' }, 'development')).toBe(true)
  })

  it('is always on in a production build, whatever NODE_ENV says when it is started', () => {
    expect(secretsAreEnforced({ NODE_ENV: 'development' }, 'production')).toBe(true)
    expect(secretsAreEnforced({ NODE_ENV: 'test' }, 'production')).toBe(true)
    expect(secretsAreEnforced({ NODE_ENV: 'development' }, 'development')).toBe(false)
  })
})

describe('isPlaceholderSecret', () => {
  it.each(PUBLISHED)('refuses the published value %s', value => {
    expect(isPlaceholderSecret('JWT_SECRET', value)).toBe(true)
    expect(isPlaceholderSecret('JWT_SECRET', `  ${value.toUpperCase()} `)).toBe(true)
  })

  it('refuses a variable set to its own name, and values written like a placeholder', () => {
    expect(isPlaceholderSecret('API_COOKIE_SECRET', 'api_cookie_secret')).toBe(true)
    expect(isPlaceholderSecret('JWT_SECRET', 'your-jwt-secret-goes-here-0123456789abcdef')).toBe(
      true,
    )
    expect(isPlaceholderSecret('JWT_SECRET', 'change-this-to-something-long-0123456789ab')).toBe(
      true,
    )
    expect(isPlaceholderSecret('JWT_SECRET', 'changeme')).toBe(true)
  })

  it.each([
    'test-jwt-secret-for-ci-only-not-production',
    'e2e-only-jwt-secret-not-for-any-real-deployment',
    'db-update-local-schema-refresh-only-000000000000000000000000',
    'db-update-disabled',
  ])('refuses %s, which the template’s own CI and tooling run with', value => {
    expect(isPlaceholderSecret('JWT_SECRET', value)).toBe(true)
  })

  it.each([
    ['in double quotes', '"JWT_SECRET"'],
    ['in single quotes, with white space', " 'change-this-in-production' "],
    ['in backticks', '`secret`'],
    ['quoted and padded twice over', '"  \'replace-with-a-real-secret\'  "'],
    ['repeated to reach a length', 'secretsecretsecretsecretsecretsecret'],
    ['repeated with separators', 'secret-secret-secret-secret-secret-secret'],
    ['its own name repeated', 'JWT_SECRET JWT_SECRET JWT_SECRET JWT_SECRET'],
    ['an example value repeated', 'change-this-in-production,change-this-in-production'],
    ['written without its separators', 'jwtsecret'],
  ])('refuses a placeholder %s', (_case, value) => {
    expect(isPlaceholderSecret('JWT_SECRET', value)).toBe(true)
  })

  it('does not take a real secret for a placeholder because it is quoted or contains one', () => {
    expect(isPlaceholderSecret('JWT_SECRET', `"${REAL}"`)).toBe(false)
    expect(isPlaceholderSecret('JWT_SECRET', `secret-${REAL}`)).toBe(false)
    expect(isPlaceholderSecret('JWT_SECRET', 'secretsecrets')).toBe(false)
    expect(isPlaceholderSecret('JWT_SECRET', '""')).toBe(false)
  })

  it('accepts a value of the installation’s own, short or long', () => {
    expect(isPlaceholderSecret('JWT_SECRET', REAL)).toBe(false)
    expect(isPlaceholderSecret('JWT_SECRET', 'ours')).toBe(false)
  })
})

describe('secretsReport', () => {
  it('says nothing under development or test, whatever the values', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(secretsReport({ NODE_ENV, JWT_SECRET: 'JWT_SECRET' })).toEqual({
        errors: [],
        warnings: [],
      })
      expect(secretsReport({ NODE_ENV })).toEqual({ errors: [], warnings: [] })
    }
  })

  it('accepts three secrets of the installation’s own', () => {
    expect(
      secretsReport(
        production({
          JWT_SECRET: REAL,
          API_COOKIE_SECRET: OTHER,
          TWO_FACTOR_ENCRYPTION_KEY: REAL,
        }),
      ),
    ).toEqual({ errors: [], warnings: [] })
  })

  it.each(['JWT_SECRET', 'API_COOKIE_SECRET', 'TWO_FACTOR_ENCRYPTION_KEY'])(
    'refuses every published placeholder in %s, naming the variable and never the value',
    name => {
      for (const value of PUBLISHED) {
        const env = production({
          JWT_SECRET: REAL,
          API_COOKIE_SECRET: OTHER,
          TWO_FACTOR_ENCRYPTION_KEY: REAL,
          [name]: value,
        })
        const { errors } = secretsReport(env)

        expect(errors).toHaveLength(1)
        expect(errors[0]).toContain(`${name} is still a placeholder`)
        expect(errors[0]).toContain('openssl rand -hex 32')
        // `JWT_SECRET` and `secret` are part of the variable names; the rest must not be echoed.
        if (value.length > 10) expect(errors[0]).not.toContain(value)
      }
    },
  )

  it('refuses a missing or blank JWT_SECRET', () => {
    for (const env of [production({}), production({ JWT_SECRET: '   ' })]) {
      expect(secretsReport(env).errors).toEqual([expect.stringContaining('JWT_SECRET is not set')])
    }
  })

  it('refuses an unset NODE_ENV with a placeholder: it may be a deployment', () => {
    expect(secretsReport({ JWT_SECRET: 'JWT_SECRET' }, null).errors).toHaveLength(1)
    expect(secretsReport({ NODE_ENV: 'stage', JWT_SECRET: 'JWT_SECRET' }).errors).toHaveLength(1)
  })

  it('only warns about a short secret that is the installation’s own, without printing it', () => {
    const short = 'short-but-ours-123'
    const report = secretsReport(
      production({
        JWT_SECRET: short,
        API_COOKIE_SECRET: short,
        TWO_FACTOR_ENCRYPTION_KEY: short,
      }),
    )

    expect(report.errors).toEqual([])
    expect(report.warnings).toHaveLength(3)
    for (const name of ['JWT_SECRET', 'API_COOKIE_SECRET', 'TWO_FACTOR_ENCRYPTION_KEY']) {
      expect(report.warnings).toContainEqual(
        expect.stringContaining(`${name} is shorter than 32 characters`),
      )
    }
    expect(report.warnings.join(' ')).not.toContain(short)
  })

  it('says nothing about an unset API_COOKIE_SECRET, and only warns about an unset 2FA key', () => {
    const report = secretsReport(production({ JWT_SECRET: REAL }))

    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([
      expect.stringContaining('TWO_FACTOR_ENCRYPTION_KEY is not set'),
    ])
    expect(
      secretsReport(production({ JWT_SECRET: REAL, TWO_FACTOR_ENCRYPTION_KEY: OTHER })),
    ).toEqual({ errors: [], warnings: [] })
  })

  it('still refuses a placeholder API_COOKIE_SECRET', () => {
    expect(
      secretsReport(production({ JWT_SECRET: REAL, API_COOKIE_SECRET: '"secret"' })).errors,
    ).toEqual([expect.stringContaining('API_COOKIE_SECRET is still a placeholder')])
  })

  it.each(['', '   ', '\t'])(
    'warns specifically about a blank TWO_FACTOR_ENCRYPTION_KEY (%j)',
    blank => {
      const report = secretsReport(
        production({ JWT_SECRET: REAL, TWO_FACTOR_ENCRYPTION_KEY: blank }),
      )

      expect(report.errors).toEqual([])
      expect(report.warnings).toEqual([
        expect.stringContaining('TWO_FACTOR_ENCRYPTION_KEY is set but blank'),
      ])
    },
  )

  it('never refuses TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY, and reminds the operator to remove it', () => {
    const report = secretsReport(
      production({
        JWT_SECRET: REAL,
        TWO_FACTOR_ENCRYPTION_KEY: OTHER,
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
      }),
    )

    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([
      expect.stringContaining('TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY is set'),
    ])
    expect(report.warnings.join(' ')).not.toContain('change-this')
  })

  it('says what a blank TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY does', () => {
    const report = secretsReport(
      production({
        JWT_SECRET: REAL,
        TWO_FACTOR_ENCRYPTION_KEY: OTHER,
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: '',
      }),
    )

    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([
      expect.stringContaining('TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY is set but blank'),
    ])
  })
})

describe('applyDevelopmentSecretDefaults', () => {
  it.each(['development', 'test'])('fills an empty JWT_SECRET under NODE_ENV=%s', NODE_ENV => {
    for (const env of [{ NODE_ENV }, { NODE_ENV, JWT_SECRET: '' }, { NODE_ENV, JWT_SECRET: ' ' }]) {
      const target: NodeJS.ProcessEnv = { ...env }
      expect(applyDevelopmentSecretDefaults(target)).toBe(true)
      expect(target['JWT_SECRET']).toBe(DEVELOPMENT_ONLY_JWT_SECRET)
    }
  })

  it('leaves a JWT_SECRET that is set alone', () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'development', JWT_SECRET: 'mine' }
    expect(applyDevelopmentSecretDefaults(env)).toBe(false)
    expect(env['JWT_SECRET']).toBe('mine')
  })

  it.each([{ NODE_ENV: 'production' }, { NODE_ENV: 'stage' }, {}])(
    'never fills anything outside development and test (%j)',
    given => {
      const env: NodeJS.ProcessEnv = { ...given }
      expect(applyDevelopmentSecretDefaults(env, null)).toBe(false)
      expect(applyDevelopmentSecretDefaults(env, 'production')).toBe(false)
      expect(env['JWT_SECRET']).toBeUndefined()
    },
  )

  it('never fills anything in a production build, even started with NODE_ENV=development', () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'development' }
    expect(applyDevelopmentSecretDefaults(env, 'production')).toBe(false)
    expect(env['JWT_SECRET']).toBeUndefined()
    expect(secretsReport(env, 'production').errors).toEqual([
      expect.stringContaining('JWT_SECRET is not set'),
    ])
  })

  it('fills in a value that the production check refuses', () => {
    expect(secretsReport(production({ JWT_SECRET: DEVELOPMENT_ONLY_JWT_SECRET })).errors).toEqual([
      expect.stringContaining('JWT_SECRET is still a placeholder'),
    ])
  })
})

describe('secretsStartupWarnings', () => {
  it('says so when the development value stands in for JWT_SECRET', () => {
    expect(secretsStartupWarnings({ NODE_ENV: 'development' }, true)).toEqual([
      expect.stringContaining('using the development-only value'),
    ])
    expect(secretsStartupWarnings({ NODE_ENV: 'development' }, false)).toEqual([])
  })

  it('carries the report’s warnings in production', () => {
    expect(secretsStartupWarnings(production({ JWT_SECRET: 'short-but-ours' }), false)).toEqual([
      expect.stringContaining('JWT_SECRET is shorter than 32 characters'),
      expect.stringContaining('TWO_FACTOR_ENCRYPTION_KEY is not set'),
    ])
  })
})

describe('the secrets configuration() hands out', () => {
  const NAMES = [
    'NODE_ENV',
    'JWT_SECRET',
    'API_COOKIE_SECRET',
    'TWO_FACTOR_ENCRYPTION_KEY',
    'TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY',
  ]
  const saved = Object.fromEntries(NAMES.map(name => [name, process.env[name]]))
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it.each([undefined, '', '   '])('signs no cookie when API_COOKIE_SECRET is %j', value => {
    if (value === undefined) delete process.env['API_COOKIE_SECRET']
    else process.env['API_COOKIE_SECRET'] = value

    expect(configuration().api.cookie.secret).toBeUndefined()
    expect(cookieSecret({ API_COOKIE_SECRET: value })).toBeUndefined()
  })

  it('hands out API_COOKIE_SECRET as given', () => {
    process.env['API_COOKIE_SECRET'] = OTHER
    expect(configuration().api.cookie.secret).toBe(OTHER)
  })

  it('never encrypts 2FA secrets with an empty key: an empty TWO_FACTOR_ENCRYPTION_KEY is unset', () => {
    process.env['JWT_SECRET'] = REAL
    for (const value of ['', '  ']) {
      process.env['TWO_FACTOR_ENCRYPTION_KEY'] = value
      expect(configuration().twoFactor.encryptionKey).toBe(REAL)
    }
    process.env['TWO_FACTOR_ENCRYPTION_KEY'] = OTHER
    expect(configuration().twoFactor.encryptionKey).toBe(OTHER)
  })

  it('keeps the previous key, and a blank key earlier releases encrypted with, for decryption only', () => {
    expect(twoFactorPreviousEncryptionKeys({})).toEqual([])
    expect(twoFactorPreviousEncryptionKeys({ TWO_FACTOR_ENCRYPTION_KEY: OTHER })).toEqual([])
    expect(
      twoFactorPreviousEncryptionKeys({
        TWO_FACTOR_ENCRYPTION_KEY: OTHER,
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
      }),
    ).toEqual(['change-this-to-a-random-32-character-key'])
    // Set but blank: the value itself was the key, so it is handed out exactly as it was given.
    expect(twoFactorPreviousEncryptionKeys({ TWO_FACTOR_ENCRYPTION_KEY: '' })).toEqual([''])
    expect(twoFactorPreviousEncryptionKeys({ TWO_FACTOR_ENCRYPTION_KEY: '  ' })).toEqual(['  '])
    expect(
      twoFactorPreviousEncryptionKeys({
        TWO_FACTOR_ENCRYPTION_KEY: ' ',
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: 'older',
      }),
    ).toEqual(['older', ' '])
    expect(twoFactorPreviousEncryptionKeys({})).toEqual([])
    // A key that was blank is the old key when a real one replaces it.
    for (const blank of ['', '  ']) {
      const env = { TWO_FACTOR_ENCRYPTION_KEY: OTHER, TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: blank }
      expect(twoFactorPreviousEncryptionKeys(env)).toEqual([blank])
      expect(twoFactorEncryptionKey(env)).toBe(OTHER)
    }
    expect(
      twoFactorPreviousEncryptionKeys({
        TWO_FACTOR_ENCRYPTION_KEY: '',
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: '',
      }),
    ).toEqual([''])

    process.env['TWO_FACTOR_ENCRYPTION_KEY'] = OTHER
    process.env['TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY'] = 'older'
    expect(configuration().twoFactor).toMatchObject({
      encryptionKey: OTHER,
      previousEncryptionKeys: ['older'],
    })
  })

  it('has no 2FA key at all, rather than a built-in one, when neither variable is set', () => {
    expect(twoFactorEncryptionKey({})).toBeUndefined()
    expect(
      twoFactorEncryptionKey({ JWT_SECRET: '', TWO_FACTOR_ENCRYPTION_KEY: '' }),
    ).toBeUndefined()
  })
})

describe('validationSchema: secrets', () => {
  const validate = (env: Record<string, string>) =>
    // With a storage provider a deployment accepts (storage-config.spec.ts covers that rule).
    validationSchema.validate(
      { STORAGE_PROVIDER: 'gcs', GCS_PROJECT_ID: 'project', GCS_BUCKET: 'bucket', ...env },
      { allowUnknown: true, abortEarly: false },
    )

  it('stops startup in production on a placeholder, naming the variable', () => {
    const { error } = validate({
      NODE_ENV: 'production',
      JWT_SECRET: 'JWT_SECRET',
      API_COOKIE_SECRET: 'change-this-in-production',
      TWO_FACTOR_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
    })

    expect(error?.details.map(detail => detail.type)).toEqual(['secrets.refused'])
    const message = error?.message ?? ''
    expect(message).toContain('JWT_SECRET is still a placeholder')
    expect(message).toContain('API_COOKIE_SECRET is still a placeholder')
    expect(message).toContain('TWO_FACTOR_ENCRYPTION_KEY is still a placeholder')
    expect(message).not.toContain('change-this')
    expect(message).not.toContain('#problems')
  })

  it('stops startup in production without a JWT_SECRET', () => {
    expect(validate({ NODE_ENV: 'production' }).error?.message).toContain('JWT_SECRET is not set')
  })

  it('starts in production with a short secret of the installation’s own', () => {
    expect(validate({ NODE_ENV: 'production', JWT_SECRET: 'short-but-ours' }).error).toBeUndefined()
  })

  it('starts in production with real secrets, and leaves the values as they are', () => {
    const { error, value } = validate({
      NODE_ENV: 'production',
      JWT_SECRET: REAL,
      API_COOKIE_SECRET: OTHER,
      TWO_FACTOR_ENCRYPTION_KEY: REAL,
    })

    expect(error).toBeUndefined()
    expect(value).toMatchObject({ JWT_SECRET: REAL, API_COOKIE_SECRET: OTHER })
  })

  it.each(['development', 'test'])(
    'starts under NODE_ENV=%s with the old example values',
    NODE_ENV => {
      expect(
        validate({
          NODE_ENV,
          JWT_SECRET: 'JWT_SECRET',
          API_COOKIE_SECRET: 'change-this-in-production',
          TWO_FACTOR_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
        }).error,
      ).toBeUndefined()
    },
  )
})
