import { configuration, publicSignupEnabled } from './configuration'

describe('PUBLIC_SIGNUP_ENABLED', () => {
  it('defaults to open', () => {
    expect(publicSignupEnabled({})).toBe(true)
  })

  it('reads PUBLIC_SIGNUP_ENABLED', () => {
    expect(publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'false' })).toBe(false)
    expect(publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'true' })).toBe(true)
  })

  it('falls back to the older PUBLIC_REGISTRATION_ENABLED', () => {
    expect(publicSignupEnabled({ PUBLIC_REGISTRATION_ENABLED: 'false' })).toBe(false)
  })

  it('prefers PUBLIC_SIGNUP_ENABLED when both are set', () => {
    expect(
      publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'true', PUBLIC_REGISTRATION_ENABLED: 'false' }),
    ).toBe(true)
    expect(
      publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'false', PUBLIC_REGISTRATION_ENABLED: 'true' }),
    ).toBe(false)
  })
})

describe('signup hardening settings', () => {
  const ENV = { ...process.env }
  const KEYS = [
    'REQUIRE_EMAIL_VERIFICATION',
    'VERIFY_BEFORE_SENSITIVE_ACTIONS',
    'UNVERIFIED_ACCOUNT_CLEANUP_ENABLED',
    'UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS',
    'UNVERIFIED_ACCOUNT_DELETE_DAYS',
    'CLEANUP_EXCLUDED_EMAIL_DOMAINS',
    'LOGIN_THROTTLE_LIMIT',
    'LOGIN_THROTTLE_IP_LIMIT',
    'LOGIN_THROTTLE_TTL',
    'LOGIN_THROTTLE_ENABLED',
    'SIGNUP_FORM_TRAP_ENABLED',
    'UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS',
    'UNVERIFIED_ACCOUNT_DELETE_DAYS',
  ]

  beforeEach(() => {
    for (const key of KEYS) delete process.env[key]
  })

  afterEach(() => {
    for (const key of KEYS) delete process.env[key]
    Object.assign(process.env, ENV)
  })

  it('leaves verification optional, keeps the cleanup off, and limits logins to 10 per 15 minutes by default', () => {
    const config = configuration()
    expect(config.signupProtection.requireEmailVerification).toBe(false)
    expect(config.signupProtection.verifyBeforeSensitiveActions).toBe(false)
    expect(config.signupProtection.loginThrottle).toMatchObject({
      ttlSeconds: 900,
      limit: 10,
      ipLimit: 100,
    })
    expect(config.unverifiedAccountCleanup).toEqual({
      enabled: false,
      deactivateDays: 7,
      deleteDays: 30,
      excludedEmailDomains: [],
    })
  })

  it('requires verification when REQUIRE_EMAIL_VERIFICATION=true', () => {
    process.env['REQUIRE_EMAIL_VERIFICATION'] = 'true'
    expect(configuration().signupProtection.requireEmailVerification).toBe(true)
  })

  it.each([
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['Yes', true],
    [' yes ', true],
    ['false', false],
    ['0', false],
    ['NO', false],
  ])('reads %p as %p', (value, expected) => {
    for (const key of [
      'REQUIRE_EMAIL_VERIFICATION',
      'VERIFY_BEFORE_SENSITIVE_ACTIONS',
      'UNVERIFIED_ACCOUNT_CLEANUP_ENABLED',
      'LOGIN_THROTTLE_ENABLED',
      'SIGNUP_FORM_TRAP_ENABLED',
    ]) {
      process.env[key] = value
    }
    const config = configuration()
    expect(config.signupProtection.requireEmailVerification).toBe(expected)
    expect(config.signupProtection.verifyBeforeSensitiveActions).toBe(expected)
    expect(config.unverifiedAccountCleanup.enabled).toBe(expected)
    expect(config.signupProtection.loginThrottle.enabled).toBe(expected)
    expect(config.signupProtection.formTrap.enabled).toBe(expected)
  })

  it.each([
    'REQUIRE_EMAIL_VERIFICATION',
    'VERIFY_BEFORE_SENSITIVE_ACTIONS',
    'UNVERIFIED_ACCOUNT_CLEANUP_ENABLED',
    'LOGIN_THROTTLE_ENABLED',
    'SIGNUP_FORM_TRAP_ENABLED',
  ])('refuses to start on an unrecognised %s', key => {
    process.env[key] = 'ture'
    expect(() => configuration()).toThrow(new RegExp(`${key} must be true/false, 1/0 or yes/no`))
  })

  it.each([
    ['7', '13'],
    ['10', '16'],
    ['0', '30'],
  ])(
    'refuses to start when the sweep would delete too soon (deactivate %s, delete %s)',
    (deactivate, remove) => {
      process.env['UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS'] = deactivate
      process.env['UNVERIFIED_ACCOUNT_DELETE_DAYS'] = remove
      expect(() => configuration()).toThrow(/UNVERIFIED_ACCOUNT_DELETE_DAYS .* must be at least/)
    },
  )

  it('accepts the sweep days with a week of notice or more', () => {
    process.env['UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS'] = '7'
    process.env['UNVERIFIED_ACCOUNT_DELETE_DAYS'] = '14'
    expect(configuration().unverifiedAccountCleanup).toMatchObject({
      deactivateDays: 7,
      deleteDays: 14,
    })
  })

  it('refuses an unrecognised PUBLIC_SIGNUP_ENABLED', () => {
    expect(() => publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'enabled' })).toThrow(
      /PUBLIC_SIGNUP_ENABLED/,
    )
    expect(publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'no' })).toBe(false)
  })

  it('reads the excluded domains as a trimmed, lower-cased list', () => {
    process.env['CLEANUP_EXCLUDED_EMAIL_DOMAINS'] = ' Agents.Example.com, ,service.example.com '
    process.env['UNVERIFIED_ACCOUNT_CLEANUP_ENABLED'] = 'true'
    expect(configuration().unverifiedAccountCleanup).toMatchObject({
      enabled: true,
      excludedEmailDomains: ['agents.example.com', 'service.example.com'],
    })
  })
})
