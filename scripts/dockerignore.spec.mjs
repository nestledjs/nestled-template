import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = file => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '')
const patterns = read('.dockerignore')
  .split('\n')
  .map(line => line.trim())
  .filter(line => line.length > 0 && !line.startsWith('#'))

// Docker does not read .gitignore. Without these entries `COPY . .` puts the local .env, the git
// history and the development databases' data directories into an image layer.
describe('.dockerignore', () => {
  for (const pattern of [
    '.env',
    '.env.*',
    '**/.env',
    '**/.env.*',
    '.git',
    '.dev/tmp',
    'node_modules',
    '**/node_modules',
    '.nestled-local',
    '**/*.pem',
    '**/*.key',
    '**/*.p12',
    '**/*.pfx',
    '**/service-account.json',
  ]) {
    it(`keeps ${pattern} out of the build context`, () => {
      assert.ok(patterns.includes(pattern), `.dockerignore has no "${pattern}" entry`)
    })
  }

  it('lets .env.example through, after the rules that exclude .env files', () => {
    const excluded = Math.max(patterns.indexOf('.env.*'), patterns.indexOf('**/.env.*'))
    assert.ok(patterns.indexOf('!.env.example') > excluded)
    assert.ok(patterns.indexOf('!**/.env.example') > excluded)
  })

  it('re-includes nothing else: an exception would be a way back in for a secret', () => {
    assert.deepEqual(
      patterns.filter(pattern => pattern.startsWith('!')),
      ['!.env.example', '!**/.env.example'],
    )
  })

  it('covers the data directory the dev compose file mounts', () => {
    // ${NESTLED_DEV_DATA_DIR:-./tmp}/<service>, relative to .dev: `.dev/tmp` in the context.
    const mounts = read('.dev/docker-compose.yml').match(/\$\{NESTLED_DEV_DATA_DIR:-([^}]+)\}/g)
    assert.ok(mounts && mounts.length > 0)
    for (const mount of mounts) assert.equal(mount, '${NESTLED_DEV_DATA_DIR:-./tmp}')
  })

  // Railway's builder (Railpack) honours this file for the api and web builds, so a pattern that
  // matches a file the app needs removes it from production.
  it('has no broad pattern that could remove source, build input or runtime data', () => {
    for (const broad of [
      'tmp',
      '**/tmp',
      'uploads',
      '**/uploads',
      'dist',
      'coverage',
      '*.db',
      '**/*.db',
      '*.dump',
      '*.sql.gz',
      '*.log',
      '*.json',
    ]) {
      assert.ok(!patterns.includes(broad), `.dockerignore must not carry the broad "${broad}"`)
    }
  })

  it('matches no tracked file', () => {
    // git reads the file with .gitignore rules, close enough to Docker's for these patterns.
    const matched = execFileSync(
      'git',
      ['ls-files', '--cached', '--ignored', '--exclude-from=.dockerignore'],
      { cwd: root, encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean)
    assert.deepEqual(matched, [], `.dockerignore would remove tracked files: ${matched.join(', ')}`)
  })
})

describe('.dev/Dockerfile', () => {
  const lines = read('.dev/Dockerfile')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))

  it('does not run the app as root', () => {
    const user = lines.findLast(line => line.startsWith('USER '))
    assert.ok(user, 'no USER instruction')
    assert.notEqual(user, 'USER root')
    assert.ok(lines.indexOf(user) < lines.findIndex(line => line.startsWith('CMD ')))
  })

  it('passes no secret at build time', () => {
    for (const line of lines) {
      assert.doesNotMatch(line, /^(ARG|ENV)\s+\S*(SECRET|TOKEN|PASSWORD|KEY)/i, line)
    }
  })
})
