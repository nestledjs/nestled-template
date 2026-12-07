/**
 * The TLS setting for a Postgres connection: on for the hosted databases that require it (Heroku,
 * Railway, AWS RDS) and whenever DATABASE_SSL=true. Shared by the API and the maintenance scripts,
 * so a script reaches every database the API reaches.
 */
export function databaseSsl(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): { rejectUnauthorized: false } | undefined {
  const requireSsl =
    connectionString.includes('amazonaws.com') ||
    connectionString.includes('.railway.app') ||
    connectionString.includes('heroku') ||
    env['DATABASE_SSL'] === 'true'
  return requireSsl ? { rejectUnauthorized: false } : undefined
}
