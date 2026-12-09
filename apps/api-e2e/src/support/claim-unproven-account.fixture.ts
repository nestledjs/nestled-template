/**
 * A fixture of the API e2e suite, not an operator script. Runs the API's own claimUnprovenAccount
 * against the test database, for src/auth/provider-sign-in-existing-account.spec.ts: the write a
 * provider sign-in makes when its verified address matches an account that never proved any
 * address. The suite's API has no provider configured, so the callback cannot be driven over
 * HTTP; OAuthService decides when to make this write (unit-tested), and this runs the write itself
 * on a real schema.
 *
 * It refuses to run outside an e2e run: NODE_ENV must be `test` and DATABASE_URL a disposable test
 * database on this machine (assertE2eFixtureEnvironment).
 *
 *   NODE_ENV=test pnpm exec tsx --tsconfig apps/api-e2e/tsconfig.fixtures.json \
 *     apps/api-e2e/src/support/claim-unproven-account.fixture.ts '<json>'
 *
 * Argument: JSON `{ email, provider, providerUserId }`. Prints JSON: the outcome.
 */
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { assertE2eFixtureEnvironment } from './database-guards'
// The one module with the write under test, by path: the library's entry point also loads the
// provider clients, which tsx cannot load, and the point of the fixture is to run this exact code.
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  claimUnprovenAccount,
  UnprovenAccountChangedError,
} from '../../../../libs/api/custom/src/lib/plugins/auth/claim-unproven-account'

async function main(): Promise<void> {
  const { email, provider, providerUserId } = JSON.parse(process.argv[2] ?? '{}') as Record<
    string,
    string
  >
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: assertE2eFixtureEnvironment() }),
  })
  try {
    // The row OAuthService.findOrCreateUserFromOAuth reads for the address.
    const row = await db.email.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, userId: { not: null } },
    })
    if (!row?.userId) throw new Error(`No account holds ${email}`)
    try {
      const outcome = await claimUnprovenAccount(db, {
        userId: row.userId,
        emailId: row.id,
        email: row.email,
        provider,
        providerUserId,
      })
      console.log(
        JSON.stringify({
          result: 'claimed',
          revokedSessions: outcome.revokedSessions,
          revokedApiTokens: outcome.revokedApiTokens,
          removedProviders: outcome.removedProviders,
          authGeneration: outcome.claimed.authGeneration,
        }),
      )
    } catch (error) {
      if (!(error instanceof UnprovenAccountChangedError)) throw error
      console.log(JSON.stringify({ result: 'changed' }))
    }
  } finally {
    await db.$disconnect()
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
