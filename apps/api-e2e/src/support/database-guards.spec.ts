import { describe, expect, it } from 'vitest'
import {
  DESTINATION_OVERRIDES,
  allowedDatabaseHosts,
  assertE2eFixtureEnvironment,
  assertSafeE2eEnvironment,
  assertDisposableTestDatabase,
  databaseProbe,
  describeDatabase,
  developmentServerReason,
  isDisposableTestDatabase,
  nonDisposableReason,
  psqlEnvironment,
  psqlProcessEnvironment,
  resetTestDatabase,
  runOnTestDatabase,
  type DatabaseClients,
} from './database-guards'

// Built at runtime, so no credential-shaped literal sits in the source for secret scanners to flag.
const PASSWORD = ['fixture', 'pw', String(process.pid)].join('-')
// Where no development port is known: CI sets no POSTGRES_PORT and runs its test Postgres on 5432.
const IN_CI = { CI: 'true' }
const URL_WITH_PASSWORD = `postgresql://u:${PASSWORD}@localhost:5433/app_test`

describe('test database guards', () => {
  it.each([
    'postgresql://prisma:prisma@localhost:5432/nestled_template_test',
    'postgresql://u:p@127.0.0.1:55460/app_test?sslmode=disable',
    'postgres://u:p@localhost/app_test',
    'postgresql://u:p@[::1]:5433/APP_TEST',
  ])('treats %s as disposable', url => {
    expect(isDisposableTestDatabase(url, IN_CI)).toBe(true)
    expect(assertDisposableTestDatabase(url, IN_CI)).toBe('disposable')
  })

  it.each([
    'postgresql://u:p@localhost:5432/nestled_template',
    'postgresql://u:p@localhost:5432/test_data',
    'postgresql://u:p@db.example.com:5432/app_test',
    'postgresql://u:p@postgres:5432/app_test',
    'postgresql://u:p@localhost:5432/app_test?schema=other',
    'postgresql://u:p@localhost:5432/app_test#fragment',
    'mysql://u:p@localhost:5432/app_test',
    'not a url',
  ])('refuses %s before setup touches it, naming no password', url => {
    expect(isDisposableTestDatabase(url, IN_CI)).toBe(false)
    expect(() => assertDisposableTestDatabase(url, IN_CI)).toThrow(/Refusing to run e2e setup/)
    expect(() => assertDisposableTestDatabase(url, IN_CI)).not.toThrow(/u:p@/)
  })

  it.each(DESTINATION_OVERRIDES)(
    'refuses a URL whose %s parameter overrides the destination',
    key => {
      const url = `postgresql://u:p@localhost:5432/app_test?${key}=elsewhere`
      const upperCased = url.replace(`?${key}=`, `?${key.toUpperCase()}=`)
      expect(isDisposableTestDatabase(url, IN_CI)).toBe(false)
      expect(isDisposableTestDatabase(upperCased, IN_CI)).toBe(false)
      expect(() => assertDisposableTestDatabase(url, IN_CI)).toThrow(/Refusing to run e2e setup/)
    },
  )

  it.each([
    ['postgresql://u:p@localhost:5432/app_test', '5432'],
    ['postgresql://u:p@127.0.0.1/app_test', '5432'],
    ['postgresql://u:p@[::1]:55460/app_test', '55460'],
  ])(
    'refuses %s, on the development server (POSTGRES_PORT=%s), even with the opt-out',
    (url, port) => {
      expect(developmentServerReason(url, { POSTGRES_PORT: port })).toContain(
        'development Postgres',
      )
      // Named *_test and local, so only the development-server rule refuses it.
      expect(isDisposableTestDatabase(url, IN_CI)).toBe(true)
      expect(isDisposableTestDatabase(url, { POSTGRES_PORT: port })).toBe(false)
      expect(nonDisposableReason(url, { POSTGRES_PORT: port })).toEqual({
        reason: expect.stringContaining('development Postgres'),
        overridable: false,
      })
      expect(() => assertDisposableTestDatabase(url, { POSTGRES_PORT: port })).toThrow(
        /Refusing to run e2e setup .*: it is on port \d+, where the development Postgres listens/,
      )
      expect(() =>
        assertDisposableTestDatabase(url, {
          POSTGRES_PORT: port,
          E2E_ALLOW_NON_DISPOSABLE_DB: '1',
        }),
      ).toThrow(/does not apply to a URL on the development server/)
    },
  )

  it.each([
    ['postgresql://u:p@localhost:5433/app_test', { POSTGRES_PORT: '5432' }],
    ['postgresql://u:p@localhost:5432/app_test', IN_CI],
    ['postgresql://u:p@localhost:5432/app_test', { CI: '1', POSTGRES_PORT: ' ' }],
    ['postgresql://u:p@localhost:5432/app_test', { POSTGRES_PORT: '5442' }],
    ['postgresql://u:p@localhost:5433/app_test', {}],
    ['postgresql://u:p@db.example.com:5432/app_test', { POSTGRES_PORT: '5432' }],
    ['postgresql://u:p@db.example.com:5432/app_test', {}],
    ['not a url', { POSTGRES_PORT: '5432' }],
  ])('does not place %s on the development server (%o)', (url, env) => {
    expect(developmentServerReason(url, env)).toBeUndefined()
  })

  it.each([
    [{}],
    [{ POSTGRES_PORT: '' }],
    [{ POSTGRES_PORT: ' ' }],
    [{ CI: '' }],
    [{ CI: 'false' }],
    [{ CI: '0' }],
  ])('takes 5432 as the development port when POSTGRES_PORT is unset outside CI (%o)', env => {
    for (const url of [
      'postgresql://u:p@localhost:5432/app_test',
      'postgresql://u:p@127.0.0.1/app_test',
      'postgresql://u:p@[::1]:5432/app_test',
    ]) {
      expect(nonDisposableReason(url, env)).toEqual({
        reason: expect.stringMatching(
          /on port 5432, where the development Postgres .*POSTGRES_PORT/,
        ),
        overridable: false,
      })
      // The same rule as a POSTGRES_PORT that is set: the opt-out never admits it.
      expect(() =>
        assertDisposableTestDatabase(url, { ...env, E2E_ALLOW_NON_DISPOSABLE_DB: '1' }),
      ).toThrow(/does not apply to a URL on the development server/)
    }
  })

  it('still refuses POSTGRES_PORT in CI when one is set', () => {
    const url = 'postgresql://u:p@localhost:5432/app_test'
    expect(isDisposableTestDatabase(url, { ...IN_CI, POSTGRES_PORT: '5432' })).toBe(false)
  })

  it('lets an explicit opt-out through, and only the value 1', () => {
    const url = 'postgresql://u:p@localhost:5432/app'
    expect(assertDisposableTestDatabase(url, { ...IN_CI, E2E_ALLOW_NON_DISPOSABLE_DB: '1' })).toBe(
      'allowed',
    )
    expect(() =>
      assertDisposableTestDatabase(url, { ...IN_CI, E2E_ALLOW_NON_DISPOSABLE_DB: 'true' }),
    ).toThrow()
  })

  it.each([
    'postgresql://u:p@localhost:5432/app',
    'postgresql://u:p@localhost:5432/app_test?schema=other',
  ])('lets the opt-out through for %s, a choice of name or schema', url => {
    expect(assertDisposableTestDatabase(url, { ...IN_CI, E2E_ALLOW_NON_DISPOSABLE_DB: '1' })).toBe(
      'allowed',
    )
  })

  it.each([
    'postgresql://u:p@db.example.com:5432/app_test',
    'postgresql://u:p@postgres:5432/app_test',
  ])('never lets the opt-out through for a remote host: %s', url => {
    expect(() =>
      assertDisposableTestDatabase(url, { ...IN_CI, E2E_ALLOW_NON_DISPOSABLE_DB: '1' }),
    ).toThrow(/Refusing to run e2e setup/)
  })

  it('treats a host named in E2E_ALLOWED_DB_HOSTS as local (a CI database service)', () => {
    const url = 'postgresql://u:p@postgres:5432/app_test'
    const env = { ...IN_CI, E2E_ALLOWED_DB_HOSTS: ' Postgres , ci-db' }
    expect(allowedDatabaseHosts(env).has('postgres')).toBe(true)
    expect(assertDisposableTestDatabase(url, env)).toBe('disposable')
  })

  // A fixture (src/support/*.fixture.ts) ships with every project made from the template and
  // writes to whatever DATABASE_URL is set, so it must refuse anything that is not an e2e run.
  describe('assertE2eFixtureEnvironment', () => {
    const LOCAL_TEST_DB = 'postgresql://prisma:prisma@localhost:5433/nestled_template_test'
    const run = (env: NodeJS.ProcessEnv) => () => assertE2eFixtureEnvironment(env)

    it('returns the database URL inside an e2e run', () => {
      expect(
        assertE2eFixtureEnvironment({ ...IN_CI, NODE_ENV: 'test', DATABASE_URL: LOCAL_TEST_DB }),
      ).toBe(LOCAL_TEST_DB)
    })

    it.each([[undefined], ['development'], ['production'], ['Test'], ['']])(
      'refuses NODE_ENV=%s, whatever the database',
      nodeEnv => {
        expect(run({ ...IN_CI, NODE_ENV: nodeEnv, DATABASE_URL: LOCAL_TEST_DB })).toThrow(
          /NODE_ENV=test/,
        )
      },
    )

    it('refuses a database on another host, opt-out or not, naming no password', () => {
      const env = {
        ...IN_CI,
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://u:secret@db.production.example.com:5432/app_test',
        E2E_ALLOW_NON_DISPOSABLE_DB: '1',
      }
      expect(run(env)).toThrow(/Refusing to run/)
      expect(run(env)).not.toThrow(/secret/)
    })

    it('refuses a local database that is not a test database', () => {
      expect(
        run({ ...IN_CI, NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5433/app' }),
      ).toThrow(/does not end in _test/)
    })

    it('refuses the development server, and a missing DATABASE_URL', () => {
      expect(
        run({
          NODE_ENV: 'test',
          POSTGRES_PORT: '5432',
          DATABASE_URL: 'postgresql://u:p@localhost:5432/app_test',
        }),
      ).toThrow(/development Postgres/)
      expect(run({ ...IN_CI, NODE_ENV: 'test' })).toThrow(/DATABASE_URL is not set/)
    })

    it('refuses when another connection setting points at a remote database', () => {
      expect(
        run({
          ...IN_CI,
          NODE_ENV: 'test',
          DATABASE_URL: LOCAL_TEST_DB,
          DIRECT_URL: 'postgresql://u:p@db.example.com:5432/app',
        }),
      ).toThrow(/DIRECT_URL/)
    })
  })

  describe('assertSafeE2eEnvironment', () => {
    it('refuses NODE_ENV=production', () => {
      expect(() => assertSafeE2eEnvironment({ NODE_ENV: 'production' })).toThrow(
        /NODE_ENV=production/,
      )
      expect(() => assertSafeE2eEnvironment({ NODE_ENV: ' Production ' })).toThrow()
    })

    it.each(['DATABASE_URL', 'DIRECT_URL'])(
      'refuses a %s on a remote host, naming no password',
      name => {
        const env = { [name]: 'postgresql://u:secret@db.production.example.com:5432/app' }
        expect(() => assertSafeE2eEnvironment(env)).toThrow(/Refusing to run e2e/)
        expect(() => assertSafeE2eEnvironment(env)).not.toThrow(/secret/)
      },
    )

    it('refuses an unparseable DATABASE_URL', () => {
      expect(() => assertSafeE2eEnvironment({ DATABASE_URL: 'garbage' })).toThrow(/unparseable URL/)
    })

    it('ignores the opt-out flag for a remote host', () => {
      expect(() =>
        assertSafeE2eEnvironment({
          DATABASE_URL: 'postgresql://u:p@db.example.com:5432/app_test',
          E2E_ALLOW_NON_DISPOSABLE_DB: '1',
        }),
      ).toThrow()
    })

    it('accepts local URLs, hosts in E2E_ALLOWED_DB_HOSTS, and no URL at all', () => {
      expect(() =>
        assertSafeE2eEnvironment({
          NODE_ENV: 'test',
          DATABASE_URL: 'postgresql://prisma:prisma@localhost:5432/nestled_template_test',
          DIRECT_URL: 'postgresql://prisma:prisma@127.0.0.1:5432/nestled_template_test',
        }),
      ).not.toThrow()
      expect(() =>
        assertSafeE2eEnvironment({
          DATABASE_URL: 'postgresql://u:p@postgres:5432/app_test',
          E2E_ALLOWED_DB_HOSTS: 'postgres',
        }),
      ).not.toThrow()
      expect(() => assertSafeE2eEnvironment({})).not.toThrow()
    })
  })

  it.each([
    ...DESTINATION_OVERRIDES.map(key => `postgresql://u:p@postgres:5432/app_test?${key}=elsewhere`),
    'postgresql://u:p@localhost:5432/app_test#elsewhere',
    'mysql://u:p@localhost:5432/app_test',
    'postgresql://u:p@localhost:5432/app%ZZ_test',
    'not a url',
  ])('refuses %s even with the opt-out, since it could connect elsewhere', url => {
    expect(() => assertDisposableTestDatabase(url, { E2E_ALLOW_NON_DISPOSABLE_DB: '1' })).toThrow(
      /does not apply to a URL on the development server or one that could connect somewhere other/,
    )
  })

  it('says why a database was refused', () => {
    const refusal = (url: string) => {
      try {
        assertDisposableTestDatabase(url, IN_CI)
      } catch (error) {
        return (error as Error).message
      }
      return ''
    }
    expect(refusal('postgresql://u:p@localhost/app')).toContain('does not end in _test')
    expect(refusal('postgresql://u:p@db.example.com/app_test')).toContain('host is not localhost')
    expect(refusal('postgresql://u:p@localhost/app_test?schema=x')).toContain('?schema=')
    expect(refusal('postgresql://u:p@localhost/app_test?PORT=1')).toContain('?port=')
    expect(refusal('postgresql://u:p@localhost/app_test#x')).toContain('fragment')
    expect(refusal('mysql://u:p@localhost/app_test')).toContain('mysql:')
    expect(refusal('postgresql://u:p@localhost/app%ZZ_test')).toContain('percent-encoding')
  })

  it('describes a database by host and name only', () => {
    expect(describeDatabase(URL_WITH_PASSWORD)).toBe('localhost:5433/app_test')
  })

  it('probes with the pg runner unless psql is asked for', () => {
    expect(databaseProbe({})).toBe('pg')
    expect(databaseProbe({ E2E_DATABASE_PROBE: 'psql' })).toBe('psql')
    expect(() => databaseProbe({ E2E_DATABASE_PROBE: 'pg_isready' })).toThrow(/"pg" or "psql"/)
  })

  it('hands psql the URL as libpq variables, keeping the password off its command line', () => {
    expect(
      psqlEnvironment('postgresql://us%40r:p%3Ass@[::1]:55460/app_test?sslmode=disable'),
    ).toEqual({
      PGHOST: '::1',
      PGPORT: '55460',
      PGDATABASE: 'app_test',
      PGUSER: 'us@r',
      PGPASSWORD: 'p:ss',
      PGSSLMODE: 'disable',
    })
    expect(psqlEnvironment('postgresql://localhost/app_test')).toEqual({
      PGHOST: 'localhost',
      PGPORT: '5432',
      PGDATABASE: 'app_test',
    })
  })

  it('drops inherited libpq variables from the psql environment and keeps the rest', () => {
    const environment = psqlProcessEnvironment('postgresql://u:p@localhost:5433/app_test', {
      PATH: '/usr/bin',
      PGHOSTADDR: '10.0.0.5',
      PGSERVICE: 'production',
      PGPASSFILE: 'other.pgpass',
      PGPASSWORD: 'stale',
      PGOPTIONS: '-c search_path=other',
    })
    expect(environment).toEqual({
      PATH: '/usr/bin',
      PGHOST: 'localhost',
      PGPORT: '5433',
      PGDATABASE: 'app_test',
      PGUSER: 'u',
      PGPASSWORD: 'p',
    })
  })
})

describe('runOnTestDatabase', () => {
  const url = URL_WITH_PASSWORD
  const clients = (psqlStatus: number | null = 0) => {
    const calls: { client: string; args: unknown[] }[] = []
    const fake: DatabaseClients = {
      pg: (...args) => {
        calls.push({ client: 'pg', args })
      },
      psql: (...args) => {
        calls.push({ client: 'psql', args })
        return { status: psqlStatus }
      },
    }
    return { calls, fake }
  }

  it('runs the statement through the pg runner by default', () => {
    const { calls, fake } = clients()
    runOnTestDatabase(url, 'SELECT 1', fake, { env: {}, timeout: 10000 })
    expect(calls).toEqual([{ client: 'pg', args: [url, 'SELECT 1', 10000] }])
  })

  it('runs the probe and the reset through psql when E2E_DATABASE_PROBE=psql', () => {
    const { calls, fake } = clients()
    const env = { E2E_DATABASE_PROBE: 'psql', PATH: '/usr/bin', PGSERVICE: 'production' }
    const reset = 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'
    runOnTestDatabase(url, 'SELECT 1', fake, { env })
    runOnTestDatabase(url, reset, fake, { env })
    expect(calls.map(call => call.client)).toEqual(['psql', 'psql'])
    const [args, psqlEnv] = calls[1].args as [string[], NodeJS.ProcessEnv]
    expect(args).toEqual(['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-c', reset])
    // The URL reaches psql through its environment only, never its arguments.
    expect(args.join(' ')).not.toContain(PASSWORD)
    expect(psqlEnv).toMatchObject({ PATH: '/usr/bin', PGPASSWORD: PASSWORD, PGPORT: '5433' })
    expect(psqlEnv.PGSERVICE).toBeUndefined()
  })

  it("includes psql's own error output, so a failure says why", () => {
    const fake: DatabaseClients = {
      pg: () => undefined,
      psql: () => ({
        status: 2,
        stderr:
          'psql: error: connection to server at "localhost", port 5433 failed: Connection refused\n',
      }),
    }
    expect(() =>
      runOnTestDatabase(url, 'SELECT 1', fake, { env: { E2E_DATABASE_PROBE: 'psql' } }),
    ).toThrow(
      'psql failed against localhost:5433/app_test (exit 2):\npsql: error: connection to server at "localhost", port 5433 failed: Connection refused',
    )
  })

  it('caps long psql error output', () => {
    const fake: DatabaseClients = {
      pg: () => undefined,
      psql: () => ({ status: 3, stderr: 'x'.repeat(5000) }),
    }
    let message = ''
    try {
      runOnTestDatabase(url, 'SELECT 1', fake, { env: { E2E_DATABASE_PROBE: 'psql' } })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message.length).toBeLessThan(2200)
    expect(message.endsWith('…')).toBe(true)
  })

  it('throws when psql fails, naming the database without its password', () => {
    const { fake } = clients(3)
    expect(() =>
      runOnTestDatabase(url, 'SELECT 1', fake, { env: { E2E_DATABASE_PROBE: 'psql' } }),
    ).toThrow('psql failed against localhost:5433/app_test (exit 3)')
  })
})

describe('resetTestDatabase', () => {
  const reset = 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'
  const recording = () => {
    const statements: string[] = []
    const clients: DatabaseClients = {
      pg: (_url, statement) => {
        statements.push(statement)
      },
      psql: () => ({ status: 0 }),
    }
    return { statements, clients }
  }

  it('empties the schema of a disposable test database', () => {
    const { statements, clients } = recording()
    resetTestDatabase('postgresql://u:p@localhost:5433/app_test', clients, {
      POSTGRES_PORT: '5432',
    })
    expect(statements).toEqual([reset])
  })

  it.each([
    [{}, 'pg'],
    [{ E2E_DATABASE_PROBE: 'psql' }, 'psql'],
  ])(
    'gives the reset 30 seconds, so a blocked DROP fails instead of hanging (%o)',
    (env, client) => {
      const timeouts: Record<string, (number | undefined)[]> = { pg: [], psql: [] }
      resetTestDatabase(
        'postgresql://u:p@localhost:5433/app_test',
        {
          pg: (_url, _statement, timeout) => {
            timeouts.pg.push(timeout)
          },
          psql: (_args, _env, timeout) => {
            timeouts.psql.push(timeout)
            return { status: 0 }
          },
        },
        env,
      )
      expect(timeouts).toEqual({ pg: [], psql: [], [client]: [30_000] })
    },
  )

  it('names the pattern a test database must match, not one database, when it refuses', () => {
    const { clients } = recording()
    let message = ''
    try {
      resetTestDatabase('postgresql://u:p@localhost:5433/app', clients, {})
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('database named *_test')
    // The only name in it is the one refused.
    expect(new Set(message.match(/\w*_test\b/g))).toEqual(new Set(['_test']))
  })

  it.each([
    [{}],
    [{ POSTGRES_PORT: '5432' }],
    [{ POSTGRES_PORT: '5432', E2E_ALLOW_NON_DISPOSABLE_DB: '1' }],
  ])('never drops a *_test database on the development server, running no SQL (%o)', env => {
    const { statements, clients } = recording()
    expect(() =>
      resetTestDatabase('postgresql://u:p@localhost:5432/app_test', clients, env),
    ).toThrow(
      /Refusing to reset localhost:5432\/app_test: it is on port 5432, where the development/,
    )
    expect(statements).toEqual([])
  })

  it.each([
    'postgresql://u:p@localhost:5433/app',
    'postgresql://u:p@postgres:5432/app_test',
    'postgresql://u:p@localhost:5433/app_test?schema=other',
  ])('refuses %s even with the opt-out, running no SQL', url => {
    const { statements, clients } = recording()
    expect(() => resetTestDatabase(url, clients, { E2E_ALLOW_NON_DISPOSABLE_DB: '1' })).toThrow(
      /Refusing to reset/,
    )
    expect(statements).toEqual([])
  })
})
