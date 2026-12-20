import { waitForPortOpen } from '@nx/node/utils'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import axios, { type AxiosInstance } from 'axios'
import { killApiProcessTree, ownedProcessOptions, registerApiProcessCleanup } from './api-process'
import { lastOutputLines } from './api-readiness'
import { testDatabaseUrl } from './test-db'
import { apiSecret } from './verification'

const workspaceRoot = resolve(__dirname, '../../../..')
const builtApi = resolve(workspaceRoot, 'dist/apps/api/main.js')

export type ExtraApi = {
  /** An axios client for this API (GraphQL at `/graphql`). */
  client: AxiosInstance
  stop(): void
}

/**
 * A second API, for a spec that needs settings the suite's API does not run with (the switches are
 * read once, at startup). Runs the build global setup's `nx serve` already made, on its own port,
 * against the same test database, with the suite's environment plus `env`. Stop it in `afterAll`.
 */
export async function startExtraApi(env: Record<string, string>, port = 3190): Promise<ExtraApi> {
  if (!existsSync(builtApi)) {
    throw new Error(`No API build at ${builtApi}: global setup's \`nx serve api\` makes it`)
  }
  const host = process.env.HOST ?? 'localhost'
  const child = spawn(process.execPath, [builtApi], {
    cwd: workspaceRoot,
    env: {
      ...process.env,
      DATABASE_URL: testDatabaseUrl,
      DIRECT_URL: testDatabaseUrl,
      NODE_ENV: 'test',
      EMAIL_PROVIDER: 'mock',
      // The suite's own switches (global setup sets them in its process, which may not be this one).
      SIGNUP_THROTTLE_ENABLED: 'false',
      SIGNUP_REQUIRE_MX: 'false',
      LOGIN_THROTTLE_ENABLED: 'false',
      SIGNUP_FORM_TRAP_ENABLED: 'false',
      STORAGE_PROVIDER: 'local',
      STORAGE_ALLOW_LOCAL: 'true',
      JWT_SECRET: apiSecret(),
      PORT: String(port),
      HOST: host,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    ...ownedProcessOptions({ shell: false }),
  })
  registerApiProcessCleanup(child)
  let output = ''
  child.stdout?.on('data', data => (output += data.toString()))
  child.stderr?.on('data', data => (output += data.toString()))
  try {
    await waitForPortOpen(port, { host, retries: 120, retryDelay: 1000 })
  } catch (error) {
    killApiProcessTree(child)
    throw new Error(
      `The extra API did not start on ${host}:${port}: ${String(error)}\n${lastOutputLines(output)}`,
      { cause: error },
    )
  }
  const client = axios.create({ baseURL: `http://${host}:${port}` })
  return { client, stop: () => killApiProcessTree(child) }
}
