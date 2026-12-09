import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts

// Every variable the check reads is set here, empty unless a case gives it a value, so nothing
// comes from the machine's environment or a local .env (dotenv never replaces a variable that is
// already set, even to an empty string).
function preflight(env) {
  return spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/tsx/dist/cli.mjs'),
      '--tsconfig',
      'scripts/tsconfig.json',
      'scripts/secrets-preflight.ts',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        JWT_SECRET: '',
        API_COOKIE_SECRET: '',
        TWO_FACTOR_ENCRYPTION_KEY: '',
        TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: '',
        ...env,
      },
    },
  )
}

const own = 'a-secret-of-this-installation-'.repeat(3)

// The pre-deploy command applies migrations before the new release starts. A release that would
// refuse to start must stop before them.
describe('the secrets preflight', () => {
  it('runs before the migrations in the documented pre-deploy command', () => {
    assert.equal(scripts['prisma:deploy'], 'pnpm secrets:preflight && prisma migrate deploy')
    assert.match(scripts['secrets:preflight'], /scripts\/secrets-preflight\.ts$/)
  })

  it('stops on a placeholder, naming the variable and not the value', () => {
    const run = preflight({
      NODE_ENV: 'production',
      JWT_SECRET: own,
      TWO_FACTOR_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
    })

    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /TWO_FACTOR_ENCRYPTION_KEY is still a placeholder/)
    assert.match(run.stderr, /nothing was migrated/)
    assert.doesNotMatch(run.stderr + run.stdout, /change-this-to-a-random/)
  })

  it('stops without a JWT_SECRET, also when NODE_ENV is not set', () => {
    for (const env of [{ NODE_ENV: 'production' }, {}]) {
      const run = preflight(env)
      assert.equal(run.status, 1, run.stderr)
      assert.match(run.stderr, /JWT_SECRET is not set/)
    }
  })

  it('passes with secrets of the installation’s own, a short one included', () => {
    for (const JWT_SECRET of [own, 'short-but-ours']) {
      const run = preflight({ NODE_ENV: 'production', JWT_SECRET })
      assert.equal(run.status, 0, run.stderr)
    }
  })

  it('passes with a placeholder previous 2FA key: that one only decrypts', () => {
    const run = preflight({
      NODE_ENV: 'production',
      JWT_SECRET: own,
      TWO_FACTOR_ENCRYPTION_KEY: own,
      TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY: 'change-this-to-a-random-32-character-key',
    })
    assert.equal(run.status, 0, run.stderr)
  })

  it('is skipped on a developer machine, saying so', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const run = preflight({ NODE_ENV, JWT_SECRET: 'JWT_SECRET' })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /Preflight skipped/)
    }
  })

  // The deployed API is a production build and enforces whatever NODE_ENV the service sets, so a
  // preflight that followed NODE_ENV would pass, migrate, and leave a release that cannot start.
  it('is never skipped on a hosting platform, whatever NODE_ENV says', () => {
    const hosts = [
      { RAILWAY_ENVIRONMENT: 'production' },
      { RAILWAY_SERVICE_ID: 'an-id' },
      { RAILWAY_ANYTHING_ELSE: '' },
      { KUBERNETES_SERVICE_HOST: '10.0.0.1' },
      { DYNO: 'web.1' },
    ]
    for (const host of hosts) {
      for (const NODE_ENV of ['development', 'test']) {
        const run = preflight({ NODE_ENV, JWT_SECRET: 'JWT_SECRET', ...host })
        assert.equal(run.status, 1, `${Object.keys(host)} ${NODE_ENV}: ${run.stdout}`)
        assert.match(run.stderr, /JWT_SECRET is still a placeholder/)
        assert.doesNotMatch(run.stdout, /skipped/)
      }
    }
  })

  it('is not skipped by a NODE_ENV that only resembles a local one', () => {
    for (const NODE_ENV of ['dev', 'Development', 'staging', '']) {
      const run = preflight({ NODE_ENV, JWT_SECRET: 'JWT_SECRET' })
      assert.equal(run.status, 1, `${NODE_ENV}: ${run.stdout}`)
    }
  })
})
