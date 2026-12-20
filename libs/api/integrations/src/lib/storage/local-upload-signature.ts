import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Signed links to files in local storage, so a private file behaves as it does on a cloud
 * provider: readable only through a link that expires. The signature covers the stored path and
 * the expiry, keyed with JWT_SECRET under its own label so it is never valid as anything else.
 */
const LABEL = 'nestled-local-upload'

function signature(secret: string, filePath: string, expires: number): string {
  return createHmac('sha256', secret).update(`${LABEL}\n${expires}\n${filePath}`).digest('hex')
}

/** The query string (without `?`) that makes `filePath` readable for `expiresIn` seconds. */
export function signLocalUpload(
  secret: string,
  filePath: string,
  expiresIn: number,
  now = Date.now(),
): string {
  const expires = Math.floor(now / 1000) + expiresIn
  return new URLSearchParams({
    expires: String(expires),
    signature: signature(secret, filePath, expires),
  }).toString()
}

/** Whether the request's query carries an unexpired signature for exactly this file. */
export function isSignedLocalUpload(
  secret: string | undefined,
  filePath: string,
  query: Record<string, unknown> | undefined,
  now = Date.now(),
): boolean {
  const given = query?.['signature']
  const expires = query?.['expires']
  if (!secret || typeof given !== 'string' || typeof expires !== 'string') return false
  if (!/^\d{1,12}$/.test(expires) || Number(expires) * 1000 <= now) return false

  const expected = Buffer.from(signature(secret, filePath, Number(expires)))
  const actual = Buffer.from(given)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
