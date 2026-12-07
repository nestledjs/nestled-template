/**
 * Grandfather backfill for REQUIRE_EMAIL_VERIFICATION.
 *
 * Lists the accounts that would be marked verified so they keep working once verification is
 * required: accounts not yet verified that signed in at least once and belong to an organization
 * holding data, that have a login-provider account, or whose address accepted an invitation.
 * Accounts in CLEANUP_EXCLUDED_EMAIL_DOMAINS are never listed or written.
 *
 * Dry run by default: prints the list and changes nothing. After the owner has reviewed it:
 *
 *   pnpm accounts:backfill-verified            # dry run
 *   pnpm accounts:backfill-verified --apply    # mark the listed accounts verified
 *   pnpm accounts:backfill-verified --apply --mark-email-verified
 *                                              # ...and record their primary address as verified
 *
 * Runs against DATABASE_URL (DATABASE_SSL honored, as the API does). It reads the
 * `User.accountVerifiedAt` column, so apply the migration first (`pnpm prisma:deploy`: it is
 * additive and safe while the current API serves), then run this before deploying the release that
 * turns verification on.
 */
import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { configuration } from '@nestled-template/api/config'
import { databaseSsl } from '../libs/api/core/data-access/src/lib/database-ssl'
import {
  applyGrandfather,
  findGrandfatherCandidates,
} from '../libs/api/custom/src/lib/plugins/auth/unverified-accounts/unverified-accounts'

const args = new Set(process.argv.slice(2))
const apply = args.has('--apply')
const markEmailVerified = args.has('--mark-email-verified')

function formatDate(value: Date | null): string {
  return value ? value.toISOString().slice(0, 10) : '-'
}

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL']
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set')
  }
  const { excludedEmailDomains } = configuration().unverifiedAccountCleanup
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString, ssl: databaseSsl(connectionString) }),
  })
  try {
    const candidates = await findGrandfatherCandidates(db, { excludedEmailDomains })
    console.log(
      `${candidates.length} unverified account(s) ${apply ? 'to mark' : 'would be marked'} verified` +
        (excludedEmailDomains.length > 0 ? ` (excluding ${excludedEmailDomains.join(', ')})` : ''),
    )
    for (const candidate of candidates) {
      console.log(
        [
          candidate.id,
          candidate.email ?? '(no address)',
          `created ${formatDate(candidate.createdAt)}`,
          `last sign-in ${formatDate(candidate.lastSuccessfulLogin)}`,
          candidate.reasons.join('+'),
        ].join('  '),
      )
    }

    if (!apply) {
      console.log('\nDry run: nothing changed. Review the list, then run again with --apply.')
      return
    }
    const updated = await applyGrandfather(
      db,
      candidates.map(candidate => candidate.id),
      { excludedEmailDomains },
      { markEmailVerified },
    )
    console.log(
      `\nMarked ${updated} account(s) verified` +
        (markEmailVerified ? ', with their primary address verified.' : '.'),
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
