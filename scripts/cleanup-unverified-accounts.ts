/**
 * The unused-account sweep, run by hand (the daily job runs the same pass when
 * UNVERIFIED_ACCOUNT_CLEANUP_ENABLED=true).
 *
 * Dry run by default: lists every account the sweep would act on (id, address, created, and the
 * action: deactivate and email the "keep my account" notice, or delete) for the owner to review, and
 * changes nothing. An account is unused when it never verified its email, was not signed in to and
 * had no session created or used after the day it signed up, and its organization holds nothing
 * beyond what signup created. Never listed: super admins, invited or login-provider accounts,
 * accounts with a platform role or an API token, members of an organization shared with someone
 * else, CLEANUP_EXCLUDED_EMAIL_DOMAINS and protectedAccountConditions().
 *
 *   pnpm accounts:cleanup-unverified            # dry run: the list
 *   pnpm accounts:cleanup-unverified --apply    # deactivate and email, delete
 *
 * --apply mails each deactivated account its notice through the API's mail settings (SMTP_*, or the
 * mock provider, which only logs) and signs its keep link with JWT_SECRET, so run it with the API's
 * environment. Runs against DATABASE_URL (DATABASE_SSL honored).
 */
import 'dotenv/config'
import { ConfigService as NestConfigService } from '@nestjs/config'
import { JwtService } from '@nestjs/jwt'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { ConfigService, configuration, validationSchema } from '@nestled-template/api/config'
import { databaseSsl } from '../libs/api/core/data-access/src/lib/database-ssl'
import { EmailService } from '../libs/api/integrations/src/lib/email/email.service'
import {
  type AccountSummary,
  type SweepAction,
  type UnusedAccountNotifier,
  runUnverifiedAccountCleanup,
} from '../libs/api/custom/src/lib/plugins/auth/unverified-accounts/unverified-accounts'
import { mailUnusedAccountNotice } from '../libs/api/custom/src/lib/plugins/auth/unverified-accounts/unused-account-notice'

const apply = process.argv.slice(2).includes('--apply')

const ACTION_LABELS: Record<SweepAction, string> = {
  'deactivate-and-email': 'deactivate + email',
  delete: 'delete',
}

function printAccounts(accounts: AccountSummary[], action: SweepAction): void {
  for (const account of accounts) {
    console.log(
      `  ${account.id}  ${account.email ?? '(no address)'}  created ${account.createdAt.toISOString().slice(0, 10)}  ${ACTION_LABELS[action]}`,
    )
  }
}

/** The notice, sent the way the API sends it. Only built for --apply. */
function noticeSender(
  db: PrismaClient,
  config: ReturnType<typeof configuration>,
): UnusedAccountNotifier {
  const secret = process.env['JWT_SECRET']
  if (!secret) {
    throw new Error('JWT_SECRET is not set: --apply signs the "keep my account" links with it')
  }
  const mailer = new EmailService(new ConfigService(new NestConfigService(config)))
  const deps = {
    db,
    signer: new JwtService({ secret }),
    mailer,
    secret,
    siteUrl: config.siteUrl,
    appName: config.app.name ?? '',
  }
  return (account, deleteOn) => mailUnusedAccountNotice(deps, account.id, deleteOn)
}

/**
 * The defaults the API's config validation fills in (APP_NAME and the app's addresses, for one), so
 * the notice reads the same from here as from the API. Values already set are kept.
 */
function applyConfigDefaults(): void {
  const { value } = validationSchema.validate(process.env, {
    allowUnknown: true,
    abortEarly: false,
  })
  for (const [key, setting] of Object.entries(value as Record<string, unknown>)) {
    const primitive =
      typeof setting === 'string' || typeof setting === 'number' || typeof setting === 'boolean'
    if (process.env[key] === undefined && primitive) process.env[key] = String(setting)
  }
}

async function main(): Promise<void> {
  applyConfigDefaults()
  const connectionString = process.env['DATABASE_URL']
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set')
  }
  const config = configuration()
  const settings = config.unverifiedAccountCleanup
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString, ssl: databaseSsl(connectionString) }),
  })
  try {
    const notify = apply ? noticeSender(db, config) : undefined
    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: !apply, notify })
    console.log(
      `Unused accounts past ${settings.deactivateDays} days (deactivate + email): ${result.deactivateCandidates}`,
    )
    printAccounts(result.toDeactivate, 'deactivate-and-email')
    console.log(
      `Unused accounts past ${settings.deleteDays} days, noticed long enough ago (delete): ${result.deleteCandidates}`,
    )
    printAccounts(result.toDelete, 'delete')
    if (result.dryRun) {
      console.log('\nDry run: nothing changed. Review the list, then run again with --apply.')
      return
    }
    console.log(
      `\nDeactivated and emailed ${result.deactivated}, deleted ${result.deleted}, ` +
        `kept ${result.kept} (no longer unused, or holds data), ` +
        `${result.noticeFailed} left active (notice not sent; retried next run).`,
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
