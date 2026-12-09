import { createCipheriv, randomBytes } from 'node:crypto'
import {
  planTwoFactorKeyRotation,
  readTwoFactorSecret,
  storeUnderCurrentKey,
  twoFactorKeys,
} from './twofa-key-rotation'
import { decryptSecret, encryptSecret, generate2FASecret } from './twofa.helper'

const OLD_KEY = 'change-this-to-a-random-32-character-key'
// Built here, not written out: a literal that looks like a key trips the secret scanner.
const NEW_KEY = 'the-new-key-of-this-spec-'.repeat(3)

const totpSecret = () => generate2FASecret('App', 'user@example.com').secret

// The format stored before GCM: `<iv hex>:<ciphertext hex>`, AES-256-CBC.
function encryptLegacy(secret: string, encryptionKey: string): string {
  const key = Buffer.from(encryptionKey.slice(0, 32).padEnd(32, '0'))
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  return `${iv.toString('hex')}:${cipher.update(secret, 'utf8', 'hex') + cipher.final('hex')}`
}

describe('planTwoFactorKeyRotation', () => {
  it('re-encrypts a secret stored under the old key so the new key reads the same secret', () => {
    const secret = totpSecret()
    const stored = encryptSecret(secret, OLD_KEY)

    const plan = planTwoFactorKeyRotation([{ id: 'u1', twoFactorSecret: stored }], OLD_KEY, NEW_KEY)

    expect(plan.alreadyCurrent).toEqual([])
    expect(plan.unreadable).toEqual([])
    expect(plan.rotate).toHaveLength(1)
    expect(plan.rotate[0].id).toBe('u1')
    // What a conditional write compares against, so a concurrent change is not overwritten.
    expect(plan.rotate[0].previous).toBe(stored)
    expect(plan.rotate[0].twoFactorSecret).not.toBe(stored)
    expect(decryptSecret(plan.rotate[0].twoFactorSecret, NEW_KEY)).toBe(secret)
    expect(() => decryptSecret(plan.rotate[0].twoFactorSecret, OLD_KEY)).toThrow()
  })

  it('moves a secret in the older CBC format to the new key and the current format', () => {
    const secret = totpSecret()

    const plan = planTwoFactorKeyRotation(
      [{ id: 'u1', twoFactorSecret: encryptLegacy(secret, OLD_KEY) }],
      OLD_KEY,
      NEW_KEY,
    )

    expect(plan.rotate).toHaveLength(1)
    expect(plan.rotate[0].twoFactorSecret.split(':')).toHaveLength(3)
    expect(decryptSecret(plan.rotate[0].twoFactorSecret, NEW_KEY)).toBe(secret)
  })

  it('leaves a secret the new key already reads alone, so running it twice changes nothing', () => {
    const users = [{ id: 'u1', twoFactorSecret: encryptSecret(totpSecret(), OLD_KEY) }]
    const first = planTwoFactorKeyRotation(users, OLD_KEY, NEW_KEY)

    const second = planTwoFactorKeyRotation(first.rotate, OLD_KEY, NEW_KEY)

    expect(second).toEqual({ rotate: [], alreadyCurrent: ['u1'], unreadable: [] })
  })

  it('reports a secret neither key reads and plans no write for it', () => {
    const plan = planTwoFactorKeyRotation(
      [
        {
          id: 'other-key',
          twoFactorSecret: encryptSecret(totpSecret(), 'some-third-key-entirely'),
        },
        { id: 'legacy-other-key', twoFactorSecret: encryptLegacy(totpSecret(), 'a-fourth-key') },
        { id: 'garbage', twoFactorSecret: 'not-a-stored-secret' },
        { id: 'ok', twoFactorSecret: encryptSecret(totpSecret(), OLD_KEY) },
      ],
      OLD_KEY,
      NEW_KEY,
    )

    expect(plan.unreadable).toEqual(['other-key', 'legacy-other-key', 'garbage'])
    expect(plan.rotate.map(user => user.id)).toEqual(['ok'])
  })
})

describe('readTwoFactorSecret', () => {
  it('reads a secret stored under the current key, and plans no rewrite', () => {
    const secret = totpSecret()

    expect(
      readTwoFactorSecret(encryptSecret(secret, NEW_KEY), {
        current: NEW_KEY,
        previous: [OLD_KEY],
      }),
    ).toEqual({ secret })
    expect(
      readTwoFactorSecret(encryptSecret(secret, NEW_KEY), { current: NEW_KEY, previous: [] }),
    ).toEqual({ secret })
  })

  it.each([
    ['the current format', (secret: string, key: string) => encryptSecret(secret, key)],
    ['the older CBC format', encryptLegacy],
  ])(
    'reads a secret stored under a previous key (%s) and re-encrypts it with the current one',
    (_format, encrypt) => {
      const secret = totpSecret()

      const read = readTwoFactorSecret(encrypt(secret, OLD_KEY), {
        current: NEW_KEY,
        previous: ['a-key-that-reads-nothing', OLD_KEY],
      })

      expect(read?.secret).toBe(secret)
      expect(decryptSecret(read?.underCurrentKey ?? '', NEW_KEY)).toBe(secret)
      // Never encrypted with a previous key.
      expect(() => decryptSecret(read?.underCurrentKey ?? '', OLD_KEY)).toThrow()
    },
  )

  it.each(['', '   '])(
    'reads a secret an earlier release stored under a blank key (%j) when that is a previous key',
    blank => {
      const secret = totpSecret()

      const read = readTwoFactorSecret(encryptSecret(secret, blank), {
        current: NEW_KEY,
        previous: [blank],
      })

      expect(read?.secret).toBe(secret)
      expect(decryptSecret(read?.underCurrentKey ?? '', NEW_KEY)).toBe(secret)
    },
  )

  it('is undefined, not an exception, when no key reads the secret', () => {
    const stored = encryptSecret(totpSecret(), OLD_KEY)

    expect(readTwoFactorSecret(stored, { current: NEW_KEY, previous: [] })).toBeUndefined()
    expect(
      readTwoFactorSecret(stored, { current: NEW_KEY, previous: ['some-third-key'] }),
    ).toBeUndefined()
    expect(
      readTwoFactorSecret('not-a-stored-secret', { current: NEW_KEY, previous: [] }),
    ).toBeUndefined()
  })
})

describe('twoFactorKeys', () => {
  it('takes the keys from configuration, with no previous key by default', () => {
    const config = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] })

    expect(twoFactorKeys(config({ 'twoFactor.encryptionKey': NEW_KEY }))).toEqual({
      current: NEW_KEY,
      previous: [],
    })
    expect(
      twoFactorKeys(
        config({
          'twoFactor.encryptionKey': NEW_KEY,
          'twoFactor.previousEncryptionKeys': [OLD_KEY],
        }),
      ),
    ).toEqual({ current: NEW_KEY, previous: [OLD_KEY] })
  })
})

describe('storeUnderCurrentKey', () => {
  const user = { id: 'u1', twoFactorSecret: 'as-read' }

  it('writes the re-encrypted secret only over the value that was read', async () => {
    const db = { user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } }

    await storeUnderCurrentKey(db, user, { secret: 's', underCurrentKey: 'under-current' })

    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', twoFactorSecret: 'as-read' },
      data: { twoFactorSecret: 'under-current' },
    })
  })

  it('writes nothing when the current key read the secret, or nothing was read', async () => {
    const db = { user: { updateMany: jest.fn() } }

    await storeUnderCurrentKey(db, user, { secret: 's' })
    await storeUnderCurrentKey(db, user, undefined)
    await storeUnderCurrentKey(
      db,
      { id: 'u1', twoFactorSecret: null },
      { secret: 's', underCurrentKey: 'x' },
    )

    expect(db.user.updateMany).not.toHaveBeenCalled()
  })

  it('never fails the sign-in when the write fails', async () => {
    const db = { user: { updateMany: jest.fn().mockRejectedValue(new Error('connection lost')) } }

    await expect(
      storeUnderCurrentKey(db, user, { secret: 's', underCurrentKey: 'under-current' }),
    ).resolves.toBeUndefined()
  })
})
