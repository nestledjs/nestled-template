import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createHmac, timingSafeEqual } from 'node:crypto'

/** Why a register call looks automated, or null when it passed both traps. */
export type SignupTrapReason =
  'honeypot' | 'missing-token' | 'invalid-token' | 'too-fast' | 'expired'

type FormTrapConfig = { enabled: boolean; minSeconds: number; maxAgeSeconds: number }

const DEFAULT_FORM_TRAP: FormTrapConfig = { enabled: true, minSeconds: 3, maxAgeSeconds: 3600 }

// Keeps a form token from ever verifying as anything else signed with the same secret.
const TOKEN_PURPOSE = 'nestled-signup-form'

// `<issued-at milliseconds>.<base64url HMAC>`: digits, one dot, then the signature alphabet.
const TOKEN_PATTERN = /^(\d{1,15})\.([\w-]{43})$/

/**
 * Two cheap bot traps on the register form, behind the captcha and the IP throttle:
 *
 * - a honeypot: a field the web form hides from people, which form-filling bots fill in;
 * - a minimum time-to-submit: the form carries a token signed with the server's JWT secret that
 *   records when it was issued, and a submit sooner than SIGNUP_FORM_MIN_SECONDS after that (or
 *   with no token, a forged one, or one older than SIGNUP_FORM_MAX_AGE_SECONDS) fails.
 *
 * A failed trap is never reported to the caller: register answers it exactly as it answers a real
 * signup and creates nothing, so a bot learns nothing about which check it tripped.
 *
 * Any client can get a token from the public `signupSettings` query, so a non-web client that
 * registers through the API fetches one first and waits the minimum time before submitting.
 */
@Injectable()
export class SignupFormTrapService {
  constructor(private readonly config: ConfigService) {}

  get enabled(): boolean {
    return this.settings().enabled
  }

  /**
   * How long a form token must age before it is accepted, and how long it stays valid, in seconds,
   * so a client can wait out the first and renew the token before the second. Zero and unbounded
   * while the traps are off.
   */
  timing(): { minSeconds: number; maxAgeSeconds: number | null } {
    const settings = this.settings()
    if (!settings.enabled) return { minSeconds: 0, maxAgeSeconds: null }
    return { minSeconds: settings.minSeconds, maxAgeSeconds: settings.maxAgeSeconds }
  }

  /** A token recording that a register form was issued at `now`. */
  issueToken(now: number = Date.now()): string {
    return `${now}.${this.sign(now)}`
  }

  /** Why this register call looks automated, or null when it passed (or the traps are off). */
  check(
    input: { leaveBlank?: string | null; formToken?: string | null },
    now: number = Date.now(),
  ): SignupTrapReason | null {
    const settings = this.settings()
    if (!settings.enabled) return null
    if ((input.leaveBlank ?? '').trim().length > 0) return 'honeypot'
    if (!input.formToken) return 'missing-token'

    const match = TOKEN_PATTERN.exec(input.formToken)
    if (!match) return 'invalid-token'
    const issuedAt = Number(match[1])
    if (!this.signatureMatches(issuedAt, match[2])) return 'invalid-token'

    const ageMs = now - issuedAt
    if (ageMs < 0) return 'invalid-token'
    if (ageMs < settings.minSeconds * 1000) return 'too-fast'
    if (ageMs > settings.maxAgeSeconds * 1000) return 'expired'
    return null
  }

  private settings(): FormTrapConfig {
    return this.config.get<FormTrapConfig>('signupProtection.formTrap') ?? DEFAULT_FORM_TRAP
  }

  private sign(issuedAt: number): string {
    return createHmac('sha256', this.secret())
      .update(`${TOKEN_PURPOSE}:${issuedAt}`)
      .digest('base64url')
  }

  private signatureMatches(issuedAt: number, signature: string): boolean {
    const expected = Buffer.from(this.sign(issuedAt))
    const given = Buffer.from(signature)
    return expected.length === given.length && timingSafeEqual(expected, given)
  }

  private secret(): string {
    const secret = this.config.get<string>('JWT_SECRET') ?? process.env['JWT_SECRET']
    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not set')
    }
    return secret
  }
}
