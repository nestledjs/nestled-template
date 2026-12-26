import { validationSchema } from './validation'

/**
 * These specs pin the two config defaults whose failure modes are only visible at STARTUP, where a
 * bad value either crashes with an unhelpful message or silently produces a `:undefined` URL.
 */
describe('validationSchema', () => {
  // These specs never mutate env: the *_URL defaults are computed from process.env when the schema
  // module is imported, so setting env here could not change them anyway — they assert the SHAPE of
  // the already-computed defaults. Snapshot/restore keys on the existing process.env object rather
  // than reassigning it: `process.env` is a special object (assignments coerce to strings and
  // propagate to the environment), and replacing its identity affects everything else in the worker.
  const ENV = { ...process.env }

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in ENV)) delete process.env[key]
    }
    Object.assign(process.env, ENV)
  })

  describe('API_URL', () => {
    const validate = (API_URL: string) =>
      validationSchema.validate({ API_URL }, { allowUnknown: true })

    it('reports a concrete, diagnosable message instead of the generic any.invalid text', () => {
      // Regression: this previously raised `any.invalid`, rendering only
      // `"API_URL" contains an invalid value` — undiagnosable from a startup crash.
      const { error } = validate('ftp://api.example.com')
      expect(error).toBeDefined()
      expect(error?.details[0].type).toBe('string.apiOrigin')

      const message = error?.message ?? ''
      expect(message).not.toContain('contains an invalid value')
      // Interpolation must actually resolve — a broken template would leave the raw tokens behind.
      expect(message).toContain('"API_URL"')
      expect(message).toContain('"ftp://api.example.com"')
      expect(message).not.toContain('#label')
      expect(message).not.toContain('#value')
      // The message must state the expected shape and the `/api` trap.
      expect(message).toContain('origin')
      expect(message).toContain('/api')
    })

    it('self-heals a misconfigured origin rather than rejecting it', () => {
      expect(validate('https://api.example.com/api/').value.API_URL).toBe('https://api.example.com')
      expect(validate('  https://api.example.com  ').value.API_URL).toBe('https://api.example.com')
    })

    it('accepts a clean origin unchanged', () => {
      expect(validate('https://api.example.com').value.API_URL).toBe('https://api.example.com')
      expect(validate('http://localhost:3000').value.API_URL).toBe('http://localhost:3000')
    })
  })

  describe('SESSION_MAX_CONCURRENT', () => {
    it('is optional, and a whole number of at least 1 when set', () => {
      const validate = (SESSION_MAX_CONCURRENT: string) =>
        validationSchema.validate({ SESSION_MAX_CONCURRENT }, { allowUnknown: true })
      expect(validate('1').error).toBeUndefined()
      expect(validate('10').error).toBeUndefined()
      for (const bad of ['0', '-2', '1.5', 'five']) expect(validate(bad).error).toBeDefined()
      expect(validationSchema.validate({}, { allowUnknown: true }).error).toBeUndefined()
    })
  })

  describe('MCP_TOKEN_TTL_DAYS', () => {
    const validate = (MCP_TOKEN_TTL_DAYS: string) =>
      validationSchema.validate({ MCP_TOKEN_TTL_DAYS }, { allowUnknown: true })

    it('accepts a whole number of days and refuses anything that is not a usable lifetime', () => {
      expect(validate('30').error).toBeUndefined()
      expect(validate('3650').error).toBeUndefined()
      for (const bad of ['0', '-1', '1.5', 'ninety', '3651']) {
        expect(validate(bad).error).toBeDefined()
      }
      expect(validationSchema.validate({}, { allowUnknown: true }).error).toBeUndefined()
    })
  })

  describe('MCP_RATE_LIMIT_PER_MINUTE', () => {
    it('is optional, and a whole number of at least 0 (0 turns it off) when set', () => {
      const validate = (MCP_RATE_LIMIT_PER_MINUTE: string) =>
        validationSchema.validate({ MCP_RATE_LIMIT_PER_MINUTE }, { allowUnknown: true })
      expect(validate('120').error).toBeUndefined()
      expect(validate('0').error).toBeUndefined()
      for (const bad of ['-5', '2.5', 'lots']) expect(validate(bad).error).toBeDefined()
    })
  })

  describe('defaults', () => {
    it('never renders a :undefined port', () => {
      // Regression: WEB_URL interpolated process.env['WEB_PORT'] directly and could not
      // see `WEB_PORT: Joi.number().default(4200)`, so an unset WEB_PORT yielded
      // `http://localhost:undefined`.
      const { value } = validationSchema.validate({}, { allowUnknown: true })
      expect(value.WEB_URL).not.toContain('undefined')
      expect(value.API_URL).not.toContain('undefined')
    })
  })
})
