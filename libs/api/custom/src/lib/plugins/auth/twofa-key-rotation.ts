import { Logger } from '@nestjs/common'
import { decryptSecret, encryptSecret } from './twofa.helper'

// A stored TOTP secret is base32 (speakeasy). The older CBC format carries no authentication, so a
// wrong key can decrypt it to noise without an error; this is how that is told from a real one.
const BASE32_SECRET = /^[A-Z2-7]{16,}=*$/

export interface StoredTwoFactorSecret {
  id: string
  twoFactorSecret: string
}

export interface RotatedTwoFactorSecret extends StoredTwoFactorSecret {
  /**
   * What was stored when the plan was made. Write only where this is still the stored value, so a
   * secret the running API changed in the meantime (a new enrollment) is never overwritten.
   */
  previous: string
}

export interface TwoFactorKeyRotationPlan {
  /** Rows to write: the same secret, encrypted with the new key. */
  rotate: RotatedTwoFactorSecret[]
  /** Ids whose secret the new key already reads: left as they are, so a second run is harmless. */
  alreadyCurrent: string[]
  /** Ids whose secret neither key reads: left as they are, for the operator to look at. */
  unreadable: string[]
}

function readable(stored: string, key: string): string | undefined {
  try {
    const secret = decryptSecret(stored, key)
    return BASE32_SECRET.test(secret) ? secret : undefined
  } catch {
    return undefined
  }
}

/**
 * What changing the 2FA encryption key from `oldKey` to `newKey` has to write, without writing it.
 * The keys are whatever `twoFactor.encryptionKey` was and will be (TWO_FACTOR_ENCRYPTION_KEY, or
 * JWT_SECRET when that is empty). Nothing here logs or returns a key or a decrypted secret.
 */
export function planTwoFactorKeyRotation(
  users: StoredTwoFactorSecret[],
  oldKey: string,
  newKey: string,
): TwoFactorKeyRotationPlan {
  const plan: TwoFactorKeyRotationPlan = { rotate: [], alreadyCurrent: [], unreadable: [] }
  for (const user of users) {
    if (readable(user.twoFactorSecret, newKey) !== undefined) {
      plan.alreadyCurrent.push(user.id)
      continue
    }
    const secret = readable(user.twoFactorSecret, oldKey)
    if (secret === undefined) plan.unreadable.push(user.id)
    else {
      plan.rotate.push({
        id: user.id,
        twoFactorSecret: encryptSecret(secret, newKey),
        previous: user.twoFactorSecret,
      })
    }
  }
  return plan
}

/** The key stored 2FA secrets are encrypted with, and the keys that may still decrypt older ones. */
export interface TwoFactorKeys {
  current: string
  /** Decrypt-only (TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY). Nothing is ever encrypted with one. */
  previous: string[]
}

export interface ReadTwoFactorSecret {
  secret: string
  /**
   * Set when a previous key read the secret: the same secret encrypted with the current key, to
   * store once the user has proven they hold it.
   */
  underCurrentKey?: string
}

/** The 2FA keys as configuration() hands them out (`twoFactor.*`). */
export function twoFactorKeys(config: { get(key: string): unknown }): TwoFactorKeys {
  const previous = config.get('twoFactor.previousEncryptionKeys')
  return {
    current: config.get('twoFactor.encryptionKey') as string,
    previous: Array.isArray(previous) ? (previous as string[]) : [],
  }
}

/**
 * Decrypt a stored 2FA secret: with the current key, and if that key cannot read it, with each
 * previous key in turn. Undefined when no key reads it, so a caller with another way in (a backup
 * code) can still try that instead of failing on the decryption.
 */
export function readTwoFactorSecret(
  stored: string,
  keys: TwoFactorKeys,
): ReadTwoFactorSecret | undefined {
  let withCurrent: string | undefined
  try {
    withCurrent = decryptSecret(stored, keys.current)
  } catch {
    withCurrent = undefined
  }
  if (
    withCurrent !== undefined &&
    (keys.previous.length === 0 || BASE32_SECRET.test(withCurrent))
  ) {
    return { secret: withCurrent }
  }
  for (const key of keys.previous) {
    const secret = readable(stored, key)
    if (secret !== undefined) {
      return { secret, underCurrentKey: encryptSecret(secret, keys.current) }
    }
  }
  // The older unauthenticated format, read by the current key into something that is not base32:
  // what the caller got before previous keys existed.
  return withCurrent === undefined ? undefined : { secret: withCurrent }
}

interface TwoFactorSecretWriter {
  user: {
    updateMany(args: {
      where: { id: string; twoFactorSecret: string }
      data: { twoFactorSecret: string }
    }): Promise<{ count: number }>
  }
}

/**
 * After a successful use of a secret a previous key read: store it under the current key, so the
 * previous key can be retired. Written only where the stored value is still the one that was read.
 * A failure is logged and never fails the sign-in; the next one tries again.
 */
export async function storeUnderCurrentKey(
  db: TwoFactorSecretWriter,
  user: { id: string; twoFactorSecret: string | null },
  read: ReadTwoFactorSecret | undefined,
): Promise<void> {
  if (!read?.underCurrentKey || !user.twoFactorSecret) return
  try {
    await db.user.updateMany({
      where: { id: user.id, twoFactorSecret: user.twoFactorSecret },
      data: { twoFactorSecret: read.underCurrentKey },
    })
  } catch (error) {
    Logger.warn(
      `Could not re-encrypt the 2FA secret of user ${user.id} with the current key: ` +
        (error instanceof Error ? error.message : String(error)),
    )
  }
}
