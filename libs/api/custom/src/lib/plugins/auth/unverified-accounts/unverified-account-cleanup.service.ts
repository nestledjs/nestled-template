import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { recordAuditLog } from '../../../shared/audit-log'
import { AuthService } from '../auth.service'
import {
  type AccountSummary,
  type CleanupResult,
  type CleanupSettings,
  runUnverifiedAccountCleanup,
  systemAuditActorId,
} from './unverified-accounts'

type CleanupConfig = CleanupSettings & { enabled: boolean }

/** The hour (server time) the daily run starts. */
const RUN_AT_HOUR = 3

/** Milliseconds from `now` until the next RUN_AT_HOUR:00. */
export function msUntilNextRun(now: Date = new Date()): number {
  const next = new Date(now)
  next.setHours(RUN_AT_HOUR, 0, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime() - now.getTime()
}

const DEFAULT_CLEANUP: CleanupConfig = {
  enabled: false,
  deactivateDays: 7,
  deleteDays: 30,
  excludedEmailDomains: [],
}

/**
 * The unused-account sweep, once a day: an account that never verified its email, was not used
 * after the day it signed up, and holds no data is deactivated after
 * UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS and mailed one "keep my account" notice (a link that verifies
 * the email and reactivates it, plus a code), then deleted after UNVERIFIED_ACCOUNT_DELETE_DAYS if
 * it is still unused. See runUnverifiedAccountCleanup for what "unused" means and who is never
 * touched.
 *
 * Does nothing until UNVERIFIED_ACCOUNT_CLEANUP_ENABLED=true. It does not depend on
 * REQUIRE_EMAIL_VERIFICATION: "unused" looks at activity after the signup day, so a real user who
 * kept using the session register gave them is never swept. Review the dry run
 * (`pnpm accounts:cleanup-unverified`) before turning it on. Each run writes one AuditLog row with
 * its counts. It schedules itself (a timer, no scheduler module): daily at 03:00 server time, only
 * when enabled at startup. Every API instance runs it; each account is re-checked under its row
 * lock, so a second run on the same day finds nothing left to do.
 */
@Injectable()
export class UnverifiedAccountCleanupService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(UnverifiedAccountCleanupService.name)
  private timer: NodeJS.Timeout | undefined

  constructor(
    private readonly data: ApiCoreDataAccessService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.settings().enabled) this.scheduleNext()
  }

  onApplicationShutdown(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private scheduleNext(): void {
    this.timer = setTimeout(() => {
      void this.runScheduled().finally(() => this.scheduleNext())
    }, msUntilNextRun())
    // The timer never keeps the process alive on its own.
    this.timer.unref()
  }

  async runScheduled(): Promise<CleanupResult | null> {
    const settings = this.settings()
    if (!settings.enabled) return null
    try {
      return await this.run(settings)
    } catch (error) {
      this.logger.error(
        `Unused account sweep failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      )
      return null
    }
  }

  private async run(settings: CleanupConfig): Promise<CleanupResult> {
    const result = await runUnverifiedAccountCleanup(this.data, settings, {
      dryRun: false,
      notify: (account: AccountSummary, deleteOn: Date) =>
        this.auth.sendUnusedAccountNotice(account.id, deleteOn),
    })
    this.logger.log(
      `Unused account sweep: ${result.deactivated} deactivated and notified, ` +
        `${result.deleted} deleted, ${result.kept} kept, ${result.noticeFailed} notices not sent`,
    )
    // The audit row records counts, not the accounts' addresses.
    const { toDelete: _toDelete, toDeactivate: _toDeactivate, ...counts } = result

    const actorUserId = await systemAuditActorId(this.data)
    if (actorUserId) {
      await recordAuditLog(this.data, {
        actorUserId,
        entityId: 'unverified-account-cleanup',
        entityType: 'System',
        action: 'UNVERIFIED_ACCOUNTS_CLEANED',
        changes: {
          ...counts,
          deactivateDays: settings.deactivateDays,
          deleteDays: settings.deleteDays,
        },
      })
    } else {
      // AuditLog.userId is required, and a system job has no user of its own.
      this.logger.warn('No active super admin to attribute the cleanup audit row to; not recorded')
    }
    return result
  }

  private settings(): CleanupConfig {
    return this.config.get<CleanupConfig>('unverifiedAccountCleanup') ?? DEFAULT_CLEANUP
  }
}
