import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const lines = readFileSync(join(root, '.env.example'), 'utf8').split('\n')

// The last uncommented assignment of a name, as dotenv reads the file.
const value = name =>
  lines
    .filter(line => line.startsWith(`${name}=`))
    .map(line => line.slice(name.length + 1))
    .at(-1)

// `cp .env.example .env` is the documented first step, so whatever the example assigns is what an
// installation runs with until somebody changes it.
describe('.env.example ships no secret and no data-logging switch', () => {
  const generatorBeside = at => {
    const comment = []
    for (let i = at - 1; i >= 0 && lines[i].startsWith('#'); i--) comment.push(lines[i])
    assert.match(comment.join('\n'), /openssl rand -hex 32/)
  }

  for (const name of ['JWT_SECRET', 'API_COOKIE_SECRET']) {
    it(`${name} is empty, with the command that generates one beside it`, () => {
      assert.equal(value(name), '', `${name} must be assigned no value`)
      generatorBeside(lines.findLastIndex(line => line.startsWith(`${name}=`)))
    })
  }

  // Set-but-empty is not the same as unset for this one: an empty assignment is what earlier
  // releases used as the key itself, so the API keeps reading with it and warns at every start.
  it('TWO_FACTOR_ENCRYPTION_KEY is not assigned at all: a commented-out line, generator beside it', () => {
    assert.equal(value('TWO_FACTOR_ENCRYPTION_KEY'), undefined)
    const at = lines.indexOf('# TWO_FACTOR_ENCRYPTION_KEY=')
    assert.notEqual(at, -1, 'the commented-out line is missing')
    generatorBeside(at)
  })

  it('leaves Prisma query logging off', () => {
    assert.equal(value('LOG_PRISMA_QUERIES'), 'false')
  })

  it('runs in development mode, where empty secrets are allowed', () => {
    assert.equal(value('NODE_ENV'), 'development')
  })
})
