/**
 * Checks the API's secrets by the rules the deployed API starts with, and exits non-zero on a
 * configuration it would refuse: a missing JWT_SECRET, or a placeholder value published with the
 * template in JWT_SECRET, API_COOKIE_SECRET or TWO_FACTOR_ENCRYPTION_KEY
 * (libs/api/config/src/lib/secrets.ts). It also refuses a storage configuration the API would not
 * start with: an unknown STORAGE_PROVIDER, `local` without STORAGE_ALLOW_LOCAL=true, or a private S3 bucket
 * without a public API_URL (libs/api/config/src/lib/storage-config.ts).
 *
 * `pnpm prisma:deploy`, the documented pre-deploy command, runs it first, so such a deploy stops
 * BEFORE its migrations are applied rather than after them, when the new release fails to start
 * against a database that has already moved on.
 *
 * It ALWAYS enforces, whatever NODE_ENV says: the deployed API is a production build, and a
 * production build enforces even on a service whose NODE_ENV is `development`. The one exception
 * is a developer's machine: the check is skipped, saying so, only when NODE_ENV is exactly
 * `development` or `test` AND the environment carries no sign of a hosting platform (any RAILWAY_*
 * variable, or one of HOSTING_SIGNALS below). An app deployed to a platform that sets none of
 * these adds that platform's variable to the list.
 *
 * It prints variable names, never values.
 */
import 'dotenv/config'
import { secretsReport } from '../libs/api/config/src/lib/secrets'
import { storageConfigErrors } from '../libs/api/config/src/lib/storage-config'

/** Variables a hosting platform sets in its build and run environments, and a laptop does not. */
const HOSTING_SIGNALS = [
  'RENDER',
  'FLY_APP_NAME',
  'DYNO',
  'VERCEL',
  'NETLIFY',
  'K_SERVICE',
  'KUBERNETES_SERVICE_HOST',
  'AWS_EXECUTION_ENV',
  'ECS_CONTAINER_METADATA_URI_V4',
  'WEBSITE_SITE_NAME',
]

function hostingSignal(env: NodeJS.ProcessEnv): string | undefined {
  return Object.keys(env).find(
    name => name.startsWith('RAILWAY_') || HOSTING_SIGNALS.includes(name),
  )
}

const nodeEnv = process.env['NODE_ENV']
const local = (nodeEnv === 'development' || nodeEnv === 'test') && !hostingSignal(process.env)

if (local) {
  console.log(
    `[Secrets] Preflight skipped: NODE_ENV=${nodeEnv} and no hosting platform variable is set. ` +
      'A deploy is always checked.',
  )
} else {
  // 'production' is what the deployed build has compiled in: the rules apply whatever NODE_ENV is.
  const errors = [
    ...secretsReport(process.env, 'production').errors,
    ...storageConfigErrors(process.env, 'production'),
  ]
  if (errors.length > 0) {
    for (const error of errors) console.error(`[Secrets] ${error}`)
    console.error(
      '[Secrets] The API would refuse to start with this configuration, so nothing was migrated. ' +
        'Fix the variable(s) above on the service and deploy again. (Applying migrations from a ' +
        "machine that does not hold the service's variables: `pnpm exec prisma migrate deploy`.)",
    )
    process.exit(1)
  }
}
