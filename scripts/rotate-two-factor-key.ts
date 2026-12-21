/**
 * Re-encrypts stored 2FA secrets when their encryption key changes.
 *
 * The key is TWO_FACTOR_ENCRYPTION_KEY, or JWT_SECRET when that is not set. You change it when you
 *
 *   - replace a placeholder TWO_FACTOR_ENCRYPTION_KEY (or JWT_SECRET) from an old `.env.example`,
 *     which the API refuses to start with outside local development;
 *   - set TWO_FACTOR_ENCRYPTION_KEY for the first time on an installation that ran without it
 *     (the old key is then the JWT_SECRET), or that had it set but blank (the old key is then
 *     that blank value); or
 *   - rotate either secret.
 *
 * Nobody is locked out when it is done in this order:
 *
 *   1. On the API service set the new key, and TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY to the old one
 *      (set it to blank when the old key was blank).
 *   2. Deploy. The API encrypts with the new key only. A secret it cannot read with the new key
 *      it reads with the previous one, and re-encrypts when its user next signs in.
 *   3. Run this script (dry run, then --apply) to re-encrypt the secrets of everybody else.
 *   4. When it reports none left under the old key, remove TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY and
 *      deploy again.
 *
 * Both keys are named on the command line, as variables of the shell that runs it:
 *
 *   NEW_KEY=... OLD_KEY=... pnpm auth:rotate-two-factor-key --new-key-env NEW_KEY --old-key-env OLD_KEY
 *   NEW_KEY=... OLD_KEY=... pnpm auth:rotate-two-factor-key --new-key-env NEW_KEY --old-key-env OLD_KEY --apply
 *
 * A key is never taken from a `.env` file: that file is read only for DATABASE_URL, after the two
 * keys have been taken from the shell. The run prints which variable supplied each key and a short
 * fingerprint of it (the first 8 hex digits of its SHA-256, never the key), so you can compare the
 * new one with the service's before anything is written: `printf %s "$KEY" | shasum -a 256`.
 *
 * Dry run by default: it counts and changes nothing. A write happens only where the stored secret
 * is still the one that was read, so a secret changed while it runs is never overwritten; it is
 * counted as skipped, and running it again handles it. Running it any number of times is harmless.
 *
 * Runs against DATABASE_URL (DATABASE_SSL honored, as the API does). Prints user ids only.
 */
import { config as loadEnvFile } from 'dotenv'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { isPlaceholderSecret } from '@nestled-template/api/config'
import { databaseSsl } from '../libs/api/core/data-access/src/lib/database-ssl'
import { planTwoFactorKeyRotation } from '../libs/api/custom/src/lib/plugins/auth/twofa-key-rotation'
import {
  describeKey,
  rotationArguments,
} from '../libs/api/custom/src/lib/plugins/auth/twofa-key-rotation-args'

async function main(): Promise<void> {
  // The keys come from the shell's environment as it is now, before the .env file is read.
  const { apply, newKey, oldKey } = rotationArguments(process.argv.slice(2), { ...process.env })
  if (isPlaceholderSecret('TWO_FACTOR_ENCRYPTION_KEY', newKey.value)) {
    throw new Error(
      `${newKey.variable} holds a placeholder value published with the template. Generate a key ` +
        'with `openssl rand -hex 32`.',
    )
  }
  console.log(`New key: ${describeKey(newKey)}`)
  console.log(`Old key: ${describeKey(oldKey)}`)

  loadEnvFile({ quiet: true })
  const connectionString = process.env['DATABASE_URL']
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set')
  }
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString, ssl: databaseSsl(connectionString) }),
  })
  try {
    const users = await db.user.findMany({
      where: { twoFactorSecret: { not: null } },
      select: { id: true, twoFactorSecret: true },
    })
    const plan = planTwoFactorKeyRotation(
      users.flatMap(user =>
        user.twoFactorSecret ? [{ id: user.id, twoFactorSecret: user.twoFactorSecret }] : [],
      ),
      oldKey.value,
      newKey.value,
    )
    console.log(
      `${users.length} stored 2FA secret(s): ${plan.rotate.length} under the old key ` +
        `${apply ? 'to re-encrypt' : 'that would be re-encrypted'}, ${plan.alreadyCurrent.length} ` +
        `already under the new key, ${plan.unreadable.length} that neither key reads.`,
    )
    for (const id of plan.unreadable) {
      console.log(`  unreadable with either key, left as it is: user ${id}`)
    }

    if (!apply) {
      console.log('\nDry run: nothing changed. Run again with --apply.')
      return
    }
    // Only where the stored value is still the one this run read: the API may have replaced a
    // secret (a new enrollment, or its own re-encryption at sign-in) since.
    const written = await db.$transaction(
      plan.rotate.map(user =>
        db.user.updateMany({
          where: { id: user.id, twoFactorSecret: user.previous },
          data: { twoFactorSecret: user.twoFactorSecret },
        }),
      ),
    )
    const rotated = written.filter(result => result.count === 1).length
    const skipped = plan.rotate.length - rotated
    console.log(`\nRe-encrypted ${rotated} secret(s).`)
    if (skipped > 0) {
      console.log(`${skipped} changed while this ran and were left as they are: run it again.`)
    } else if (plan.unreadable.length === 0) {
      console.log(
        'None is left under the old key. Remove TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY from the API ' +
          'service once this has been confirmed with one more dry run.',
      )
    }
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
