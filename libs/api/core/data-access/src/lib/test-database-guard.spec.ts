import { assertTestDatabaseIsLocal } from './test-database-guard'

describe('assertTestDatabaseIsLocal', () => {
  const test = { NODE_ENV: 'test' }

  it('refuses a remote database under NODE_ENV=test', () => {
    expect(() =>
      assertTestDatabaseIsLocal('postgresql://u:p@db.production.example.com:5432/app', test),
    ).toThrow(/Refusing to connect to database host "db.production.example.com"/)
  })

  it('allows this machine', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(() =>
        assertTestDatabaseIsLocal(`postgresql://u:p@${host}:5432/app_test`, test),
      ).not.toThrow()
    }
  })

  it('allows a host named in E2E_ALLOWED_DB_HOSTS (a CI service), case-insensitively', () => {
    const env = { ...test, E2E_ALLOWED_DB_HOSTS: 'Postgres, other-ci-db' }
    expect(() => assertTestDatabaseIsLocal('postgresql://u:p@postgres:5432/app', env)).not.toThrow()
    expect(() =>
      assertTestDatabaseIsLocal('postgresql://u:p@db.example.com:5432/app', env),
    ).toThrow()
  })

  it('refuses an unparseable URL under test', () => {
    expect(() => assertTestDatabaseIsLocal('not a url', test)).toThrow(/not a valid URL/)
  })

  it('does nothing outside NODE_ENV=test, or with no URL', () => {
    expect(() =>
      assertTestDatabaseIsLocal('postgresql://u:p@db.example.com:5432/app', {
        NODE_ENV: 'production',
      }),
    ).not.toThrow()
    expect(() => assertTestDatabaseIsLocal('', test)).not.toThrow()
  })
})
