import { SignupFormTrapService } from './signup-form-trap.service'

function trap(formTrap?: object) {
  const values: Record<string, unknown> = {
    JWT_SECRET: 'form-trap-secret',
    'signupProtection.formTrap': formTrap,
  }
  return new SignupFormTrapService({ get: (key: string) => values[key] } as never)
}

describe('SignupFormTrapService', () => {
  const on = { enabled: true, minSeconds: 3, maxAgeSeconds: 3600 }
  const issuedAt = 1_800_000_000_000

  it('accepts a token between the minimum and maximum age', () => {
    const service = trap(on)
    expect(service.check({ formToken: service.issueToken(issuedAt) }, issuedAt + 5000)).toBeNull()
  })

  it.each([
    ['honeypot', { leaveBlank: 'x', formToken: 'unused' }, issuedAt + 5000],
    ['missing-token', {}, issuedAt + 5000],
    ['invalid-token', { formToken: 'not-a-token' }, issuedAt + 5000],
    ['invalid-token', { formToken: `${issuedAt}.${'A'.repeat(43)}` }, issuedAt + 5000],
    ['too-fast', null, issuedAt + 1000],
    ['expired', null, issuedAt + 3601_000],
    ['invalid-token', null, issuedAt - 1000],
  ])('reports %s', (reason, input, now) => {
    const service = trap(on)
    const given = input ?? { formToken: service.issueToken(issuedAt) }
    expect(service.check(given, now)).toBe(reason)
  })

  it('does not accept a token signed with another secret', () => {
    const other = new SignupFormTrapService({
      get: (key: string) => (key === 'JWT_SECRET' ? 'other-secret' : on),
    } as never)
    expect(trap(on).check({ formToken: other.issueToken(issuedAt) }, issuedAt + 5000)).toBe(
      'invalid-token',
    )
  })

  it('tells clients its timing, and nothing while off', () => {
    expect(trap(on).timing()).toEqual({ minSeconds: 3, maxAgeSeconds: 3600 })
    expect(trap({ ...on, enabled: false }).timing()).toEqual({ minSeconds: 0, maxAgeSeconds: null })
    expect(trap({ ...on, enabled: false }).check({}, issuedAt)).toBeNull()
    expect(trap({ ...on, enabled: false }).enabled).toBe(false)
  })
})
