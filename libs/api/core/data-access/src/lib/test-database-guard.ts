const LOCAL_DATABASE_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]']

/**
 * Refuses, under NODE_ENV=test, a database URL whose host is not this machine or one named in
 * E2E_ALLOWED_DB_HOSTS (comma-separated; a CI job's Postgres service name, say).
 *
 * Every process that talks to the database through ApiCoreDataAccessService passes here: the API
 * the e2e suite starts, a unit test that builds the real data-access service, a script run under
 * test. A test process that inherited the ordinary DATABASE_URL from a production env file or a
 * shell opened on a deployment would otherwise write its fixtures there. An unset URL is left to
 * fail on its own.
 */
export function assertTestDatabaseIsLocal(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if ((env['NODE_ENV'] ?? '').trim().toLowerCase() !== 'test') return
  if (!connectionString.trim()) return

  let host: string
  try {
    host = new URL(connectionString).hostname.toLowerCase()
  } catch {
    throw new Error('Refusing to connect under NODE_ENV=test: DATABASE_URL is not a valid URL.')
  }
  const allowed = new Set([
    ...LOCAL_DATABASE_HOSTS,
    ...(env['E2E_ALLOWED_DB_HOSTS'] ?? '')
      .split(',')
      .map(entry => entry.trim().toLowerCase())
      .filter(entry => entry.length > 0),
  ])
  if (!allowed.has(host)) {
    throw new Error(
      `Refusing to connect to database host "${host}" under NODE_ENV=test. Tests use a local ` +
        'database only; list a CI service host in E2E_ALLOWED_DB_HOSTS if it is one.',
    )
  }
}
