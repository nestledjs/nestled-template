import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const code = file =>
  readFileSync(join(root, file), 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')

// The API's request log prints one line per request. An OAuth callback carries its `code` in the
// query string, so the line must be built from the redacted URL (redactUrl, tested in
// libs/api/config/src/lib/redact-url.spec.ts). apps/api has no test target of its own; this pins
// the wiring: that the middleware redacts, and that the app still applies it to every route.
describe('the API request log', () => {
  const middleware = code('apps/api/src/applogger.middleware.ts')
  const appModule = code('apps/api/src/app.module.ts')
  const main = code('apps/api/src/main.ts')

  it('logs the redacted URL and never the raw one', () => {
    assert.match(middleware, /import \{ redactUrl \} from '@nestled-template\/api\/config'/)
    assert.match(middleware, /\$\{redactUrl\(originalUrl\)\}/)
    assert.doesNotMatch(middleware, /\$\{(request\.)?(originalUrl|url)\}/)
    assert.doesNotMatch(middleware, /\$\{req(uest)?\.(originalUrl|url)\}/)
  })

  it('is applied to every route', () => {
    assert.match(appModule, /import \{ LoggerMiddleware \} from '\.\/applogger\.middleware'/)
    assert.match(
      appModule,
      /consumer\.apply\(LoggerMiddleware\)\.forRoutes\(\{ path: '\*path', method: RequestMethod\.ALL \}\)/,
    )
  })

  it('main.ts puts no raw request URL in a log line', () => {
    for (const line of main.split('\n').filter(text => /Logger\.\w+\(/.test(text))) {
      assert.doesNotMatch(line, /\$\{req\.(originalUrl|url)\}/, line.trim())
    }
  })
})
