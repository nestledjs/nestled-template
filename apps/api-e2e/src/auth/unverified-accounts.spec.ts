import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TestHelpers } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql, testDatabaseUrl } from '../support/test-db'
import { apiSecret, keepAccountToken, verificationCodeHash } from '../support/verification'

// The grandfather backfill and the unused-account sweep, run as an operator runs them (the scripts
// behind `pnpm accounts:backfill-verified` and `pnpm accounts:cleanup-unverified`), against accounts
// this spec creates and backdates, and the "keep my account" link the sweep's notice carries. Spec
// files run one at a time, so no other spec writes while these run.

const workspaceRoot = resolve(__dirname, '../../../..')
const EXCLUDED_DOMAIN = 'agents.example.com'

function runScript(script: string, args: string[] = [], env: Record<string, string> = {}): string {
  return execFileSync(
    'pnpm',
    ['exec', 'tsx', '--tsconfig', 'scripts/tsconfig.json', `scripts/${script}`, ...args],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        DATABASE_URL: testDatabaseUrl,
        CLEANUP_EXCLUDED_EMAIL_DOMAINS: EXCLUDED_DOMAIN,
        // The sweep no longer depends on it: run with it off, as every app ships.
        REQUIRE_EMAIL_VERIFICATION: 'false',
        // --apply mails the notice: never through a real provider, signed with the API's key.
        EMAIL_PROVIDER: 'mock',
        JWT_SECRET: apiSecret(),
        ...env,
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
}

function userIdFor(email: string): string {
  return sql(`SELECT "userId" FROM "Email" WHERE "primary" AND lower(email) = lower(:'email')`, {
    email,
  })
}

/** A password signup that never verified, created `daysAgo` days ago. */
async function abandonedSignup(daysAgo: number, email?: string): Promise<string> {
  const { email: registered } = await TestHelpers.registerUnverified(UserFactory.create({ email }))
  const id = userIdFor(registered)
  sql(`UPDATE "User" SET "createdAt" = now() - (:'days' || ' days')::interval WHERE id = :'id'`, {
    id,
    days: String(daysAgo),
  })
  return id
}

/**
 * A verified account made to look like one from before verification was required: never verified,
 * created `daysAgo` days ago, and (until a spec says otherwise) never signed in.
 */
async function legacyAccount(daysAgo: number): Promise<{ id: string; email: string }> {
  const user = await TestHelpers.registerUser()
  sql(
    `UPDATE "Email" SET verified = false WHERE "userId" = :'id' AND "primary";
     UPDATE "User" SET "accountVerifiedAt" = NULL, "lastSuccessfulLogin" = NULL,
       "createdAt" = now() - (:'days' || ' days')::interval WHERE id = :'id';`,
    { id: user.id, days: String(daysAgo) },
  )
  return { id: user.id, email: user.email }
}

function organizationOf(userId: string): string {
  return sql(`SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'id' LIMIT 1`, {
    id: userId,
  })
}

function addInvite(organizationId: string, inviterId: string, email: string, status: string) {
  sql(
    `INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, token, "inviterId", "organizationId", status)
     VALUES (:'id', now(), now() + interval '7 days', :'email', :'token', :'inviter', :'org', :'status'::"InviteStatus")`,
    {
      id: randomUUID(),
      email,
      token: randomUUID(),
      inviter: inviterId,
      org: organizationId,
      status,
    },
  )
}

function userState(id: string): string {
  return sql(
    `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM "User" WHERE id = :'id') THEN 'deleted'
       WHEN (SELECT "isActive" FROM "User" WHERE id = :'id') THEN 'active' ELSE 'deactivated' END`,
    { id },
  )
}

function isVerified(id: string): boolean {
  return sql(`SELECT "accountVerifiedAt" IS NOT NULL FROM "User" WHERE id = :'id'`, { id }) === 't'
}

describe('grandfather backfill', () => {
  it('lists, then on --apply marks verified, only the real users from before verification was required', async () => {
    // Signed in, in an organization that holds data (a pending invitation).
    const worker = await legacyAccount(200)
    addInvite(organizationOf(worker.id), worker.id, `${randomUUID()}@example.org`, 'PENDING')
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() WHERE id = :'id'`, { id: worker.id })
    // Signed in, but its organization holds nothing: not listed.
    const idle = await legacyAccount(200)
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() WHERE id = :'id'`, { id: idle.id })
    // A login-provider account.
    const provider = await legacyAccount(200)
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'google', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: provider.id },
    )
    // Invited: its address accepted an invitation.
    const invited = await legacyAccount(200)
    addInvite(organizationOf(worker.id), worker.id, invited.email, 'ACCEPTED')
    // An agent/service identity, which would qualify, but is in an excluded domain.
    const agent = await legacyAccount(200)
    sql(`UPDATE "Email" SET email = :'email' WHERE "userId" = :'id' AND "primary"`, {
      id: agent.id,
      email: `svc-${randomUUID()}@${EXCLUDED_DOMAIN}`,
    })
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'google', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: agent.id },
    )
    // A bot signup: never signed in.
    const bot = await abandonedSignup(3)

    const dryRun = runScript('backfill-verified-accounts.ts')
    expect(dryRun).toContain('Dry run: nothing changed')
    expect(dryRun).toContain(`excluding ${EXCLUDED_DOMAIN}`)
    expect(dryRun).toMatch(new RegExp(`${worker.id}.*signed-in-with-data`))
    expect(dryRun).toMatch(new RegExp(`${provider.id}.*login-provider`))
    expect(dryRun).toMatch(new RegExp(`${invited.id}.*invited`))
    for (const id of [idle.id, agent.id, bot]) expect(dryRun).not.toContain(id)
    // A dry run writes nothing.
    for (const id of [worker.id, provider.id, invited.id]) expect(isVerified(id)).toBe(false)

    const applied = runScript('backfill-verified-accounts.ts', ['--apply'])
    expect(applied).toMatch(/Marked \d+ account\(s\) verified\./)
    for (const id of [worker.id, provider.id, invited.id]) expect(isVerified(id)).toBe(true)
    for (const id of [idle.id, agent.id, bot]) expect(isVerified(id)).toBe(false)
  }, 300_000)
})

function sweepState(id: string): { marker: string; nonce: string } {
  const [marker, nonce] = sql(
    `SELECT coalesce("unusedAccountDeactivatedAt"::text, ''), coalesce("keepAccountTokenId", '')
       FROM "User" WHERE id = :'id'`,
    { id },
  ).split('|')
  return { marker, nonce }
}

function primaryEmail(id: string): string {
  return sql(`SELECT lower(email) FROM "Email" WHERE "userId" = :'id' AND "primary"`, { id })
}

/** What the sweep leaves after deactivating an account, backdated `daysAgo` days. */
function noticedAccount(id: string, daysAgo: number): void {
  sql(
    `UPDATE "User" SET "isActive" = false, "deactivatedAt" = now() - (:'days' || ' days')::interval,
       "unusedAccountDeactivatedAt" = now() - (:'days' || ' days')::interval WHERE id = :'id'`,
    { id, days: String(daysAgo) },
  )
}

const KEEP_ACCOUNT = `mutation KeepAccount($token: String!) { keepAccount(token: $token) }`

describe('unused-account sweep', () => {
  it('deactivates and emails unused accounts once, deletes them later, and never touches one in use', async () => {
    const week = await abandonedSignup(10)
    const old = await abandonedSignup(40)
    const fresh = await abandonedSignup(2)
    const agent = await abandonedSignup(40, `svc-${randomUUID()}@${EXCLUDED_DOMAIN}`)
    // Signed in after the day it signed up: in use.
    const signedIn = await abandonedSignup(40)
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() - interval '39 days' WHERE id = :'id'`, {
      id: signedIn,
    })
    // Signed in only on the day it signed up: that alone is not use.
    const signupDayOnly = await abandonedSignup(10)
    sql(
      `UPDATE "User" SET "lastSuccessfulLogin" = "createdAt" + interval '1 minute' WHERE id = :'id'`,
      { id: signupDayOnly },
    )
    // Kept using the session it got at signup (lastActiveAt days later): in use.
    const sessionUser = await legacyAccount(40)
    sql(
      `UPDATE "UserSession" SET "createdAt" = now() - interval '40 days',
         "lastActiveAt" = now() - interval '20 days' WHERE "userId" = :'id'`,
      { id: sessionUser.id },
    )
    // A login-provider account.
    const provider = await abandonedSignup(40)
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'github', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: provider },
    )
    // Invited: its address accepted an invitation.
    const inviter = await TestHelpers.registerUser()
    const invitedEmail = UserFactory.create().email
    const invited = await abandonedSignup(40, invitedEmail)
    addInvite(organizationOf(inviter.id), inviter.id, invitedEmail, 'ACCEPTED')
    // Verified long ago, never signed in.
    const verified = await legacyAccount(40)
    sql(`UPDATE "User" SET "accountVerifiedAt" = now() - interval '40 days' WHERE id = :'id'`, {
      id: verified.id,
    })
    // Created something in its organization: in use, though never verified or signed in again.
    const holdsData = await legacyAccount(40)
    addInvite(organizationOf(holdsData.id), holdsData.id, `${randomUUID()}@example.org`, 'PENDING')
    sql(`DELETE FROM "UserSession" WHERE "userId" = :'id'`, { id: holdsData.id })
    // Noticed 24 days ago and still unused: deleted.
    const noticed = await abandonedSignup(40)
    noticedAccount(noticed, 24)
    // Noticed 24 days ago, but its organization has data since: kept, deactivated.
    const noticedWithData = await legacyAccount(40)
    sql(`DELETE FROM "UserSession" WHERE "userId" = :'id'`, { id: noticedWithData.id })
    noticedAccount(noticedWithData.id, 24)
    addInvite(
      organizationOf(noticedWithData.id),
      noticedWithData.id,
      `${randomUUID()}@example.org`,
      'PENDING',
    )

    const untouched = [
      fresh,
      agent,
      signedIn,
      sessionUser.id,
      provider,
      invited,
      verified.id,
      holdsData.id,
    ]
    const dryRun = runScript('cleanup-unverified-accounts.ts')
    expect(dryRun).toContain('Dry run: nothing changed')
    // The list, for the owner to review: id, address, created and the action.
    expect(dryRun).toMatch(
      new RegExp(
        `${week}\\s+${primaryEmail(week)}\\s+created \\d{4}-\\d{2}-\\d{2}\\s+deactivate \\+ email`,
      ),
    )
    expect(dryRun).toMatch(new RegExp(`${old}.*deactivate \\+ email`))
    expect(dryRun).toMatch(new RegExp(`${signupDayOnly}.*deactivate \\+ email`))
    expect(dryRun).toMatch(new RegExp(`${noticed}.*delete`))
    for (const id of [...untouched, noticedWithData.id]) expect(dryRun).not.toContain(id)
    for (const id of [week, old, signupDayOnly, ...untouched]) expect(userState(id)).toBe('active')
    expect(userState(noticed)).toBe('deactivated')

    // On by default: the sweep runs without REQUIRE_EMAIL_VERIFICATION.
    const applied = runScript('cleanup-unverified-accounts.ts', ['--apply'])
    expect(applied).toMatch(/Deactivated and emailed \d+, deleted \d+, kept \d+/)

    expect(userState(noticed)).toBe('deleted')
    expect(userState(noticedWithData.id)).toBe('deactivated')
    // Old but never noticed: deactivated with the full notice, not deleted on the spot.
    for (const id of [week, old, signupDayOnly]) {
      expect(userState(id)).toBe('deactivated')
      expect(sweepState(id).marker).not.toBe('')
      expect(sweepState(id).nonce).not.toBe('')
    }
    for (const id of untouched) expect(userState(id)).toBe('active')

    // One notice: a second run sends none (the link it stored stays the one in the inbox).
    const first = sweepState(week)
    runScript('cleanup-unverified-accounts.ts', ['--apply'])
    expect(sweepState(week)).toEqual(first)

    // The link verifies the address and reactivates the account; a second click changes nothing.
    const token = keepAccountToken(week, primaryEmail(week), first.nonce)
    const kept = await TestHelpers.graphql<{ keepAccount: boolean }>(KEEP_ACCOUNT, { token })
    expect(kept.data.errors).toBeUndefined()
    expect(kept.data.data.keepAccount).toBe(true)
    expect(userState(week)).toBe('active')
    expect(isVerified(week)).toBe(true)
    expect(sweepState(week)).toEqual({ marker: '', nonce: '' })
    const again = await TestHelpers.graphql<{ keepAccount: boolean }>(KEEP_ACCOUNT, { token })
    expect(again.data.errors).toBeUndefined()
    expect(again.data.data.keepAccount).toBe(true)
    // Verified, and signed in to with its password (the link sends them to sign in).
    const user = await TestHelpers.loginUser(primaryEmail(week))
    expect(user.id).toBe(week)

    // A link for another account's notice is refused, generically.
    const forged = keepAccountToken(old, primaryEmail(old), 'not-the-stored-id')
    const refused = await TestHelpers.graphql(KEEP_ACCOUNT, { token: forged })
    expect(refused.data.errors?.[0]?.message).toMatch(/not valid/i)
    expect(userState(old)).toBe('deactivated')
  }, 300_000)
})

describe('signing in to an account the sweep paused', () => {
  const LOGIN = `mutation Login($input: LoginInput!) { login(input: $input) { token } }`
  const VERIFY_CODE = `mutation VerifyEmailCode($input: VerifyEmailCodeInput!) { verifyEmailCode(input: $input) }`

  function login(email: string, password: string) {
    return TestHelpers.graphql<{ login: { token: string } }>(LOGIN, { input: { email, password } })
  }

  it('says nothing on a wrong password; on the right one, asks for the emailed code, which keeps the account and signs in', async () => {
    const user = UserFactory.create()
    const id = await abandonedSignup(9, user.email)
    noticedAccount(id, 2)
    const email = primaryEmail(id)

    // A wrong password gets exactly what an unknown address gets.
    const wrong = await login(email, 'Not-The-Password-1!')
    const unknown = await login(UserFactory.create().email, 'Not-The-Password-1!')
    expect(wrong.data.errors?.[0]?.message).toBe(unknown.data.errors?.[0]?.message)
    expect(JSON.stringify(wrong.data.errors)).not.toMatch(/ACCOUNT_PAUSED_UNUSED|paused|disabled/i)
    expect(sweepState(id).nonce).toBe('')

    // The right password: the distinct code, never "contact support", and a fresh keep email.
    const paused = await login(email, user.password)
    expect(paused.data.errors?.[0]?.extensions?.code).toBe('ACCOUNT_PAUSED_UNUSED')
    expect(paused.data.errors?.[0]?.message).toMatch(/paused this unused account/)
    expect(paused.data.errors?.[0]?.message).not.toMatch(/support/i)
    const mailed = sweepState(id).nonce
    expect(mailed).not.toBe('')
    expect(userState(id)).toBe('deactivated')
    // Throttled like the verification resend: a second try sends nothing new.
    await login(email, user.password)
    expect(sweepState(id).nonce).toBe(mailed)

    // The code from that email (planted: the mock mailer sends nothing a spec can read).
    sql(
      `UPDATE "User" SET "emailVerificationCodeHash" = :'hash',
         "emailVerificationCodeExpires" = now() + interval '15 minutes',
         "emailVerificationCodeAttempts" = 0 WHERE id = :'id'`,
      { id, hash: verificationCodeHash(id, email, '271828') },
    )
    const verified = await TestHelpers.graphql<{ verifyEmailCode: boolean }>(VERIFY_CODE, {
      input: { email, code: '271828' },
    })
    expect(verified.data.errors).toBeUndefined()
    expect(userState(id)).toBe('active')
    expect(isVerified(id)).toBe(true)
    expect(sweepState(id)).toEqual({ marker: '', nonce: '' })

    const signedIn = await login(email, user.password)
    expect(signedIn.data.errors).toBeUndefined()
    expect(signedIn.data.data.login.token).toBeTruthy()
  }, 120_000)
})
