import { createHmac } from 'node:crypto'

/** The key global setup gives the API when the environment has none (CI sets its own). */
export const E2E_JWT_SECRET = 'e2e-only-jwt-secret-not-for-any-real-deployment'

/** The API's signing key, as global setup passed it on. */
export function apiSecret(): string {
  return process.env.JWT_SECRET || E2E_JWT_SECRET
}

/**
 * A verification code's stored form, computed the way the API computes it
 * (libs/api/custom/.../auth/email-verification-code.ts), so a spec can plant a code it knows: the
 * mock mailer sends nothing a spec could read.
 */
export function verificationCodeHash(userId: string, email: string, code: string): string {
  return createHmac('sha256', apiSecret())
    .update(`nestled-email-verification-code:${userId}:${email}:${code}`)
    .digest('base64url')
}

/**
 * The stored form of the code that confirms a sensitive change on an account with no password
 * (requestAccountConfirmationCode): the same HMAC under its own purpose, tagged as a confirmation
 * code so the address-verification forms leave it alone.
 */
export function accountConfirmationCodeHash(userId: string, email: string, code: string): string {
  const hash = createHmac('sha256', apiSecret())
    .update(`nestled-account-confirmation-code:${userId}:${email}:${code}`)
    .digest('base64url')
  return `account-confirmation:${hash}`
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

/** An HS256 JWT signed with the API's key: here, a "keep my account" link's token. */
export function signJwt(payload: Record<string, unknown>, expiresInSeconds = 3600): string {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url({ alg: 'HS256', typ: 'JWT' })
  const body = base64url({ ...payload, iat: now, exp: now + expiresInSeconds })
  const signature = createHmac('sha256', apiSecret())
    .update(`${header}.${body}`)
    .digest('base64url')
  return `${header}.${body}.${signature}`
}

/** The token of a "keep my account" link for the notice the sweep stored on the account. */
export function keepAccountToken(userId: string, email: string, nonce: string): string {
  return signJwt({ userId, email, nonce, aud: 'nestled-keep-account' })
}
