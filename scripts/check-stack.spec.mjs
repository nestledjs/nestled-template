import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tsx = join(root, 'node_modules/.bin/tsx')
const checker = join(root, 'scripts/check-stack.ts')

const workspaces = []

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const stackYaml = packages =>
  [
    'schemaVersion: 1',
    'packages:',
    ...Object.entries(packages).map(([n, v]) => `  "${n}": ${v}`),
  ].join('\n')

/**
 * Runs the check in a workspace built from `files` (relative path -> contents; objects are written
 * as JSON), the same way CI does: from the workspace root.
 */
function check(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'check-stack-'))
  workspaces.push(cwd)
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(
      join(cwd, path),
      typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2),
    )
  }
  const result = spawnSync(tsx, [checker], { cwd, encoding: 'utf8' })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

const stack = { react: '19.3.0', zod: '4.6.7' }
const stackFile = '.nestled-updates/stack.yaml'
const projectStackFile = '.nestled/stack.yaml'
const log = '.nestled/upgrade-log.yaml'

describe('check-stack in the template', () => {
  it('fails when the stack file is missing', () => {
    const result = check({ 'package.json': { private: true } })
    assert.equal(result.status, 1)
    assert.match(result.output, /\.nestled-updates\/stack\.yaml is missing/)
  })

  it('passes when every package.json pins the stack versions', () => {
    const result = check({
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0', zod: '4.6.7' } },
      'apps/web/package.json': {
        private: true,
        dependencies: { react: '19.3.0', '@scope/lib': 'workspace:*' },
      },
    })
    assert.equal(result.status, 0, result.output)
  })

  it('fails on a range where the stack pins an exact version', () => {
    const result = check({
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0', zod: '4.6.7' } },
      'apps/web/package.json': { private: true, dependencies: { react: '^19.3.0' } },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /apps\/web\/package\.json: dependencies\.react is "\^19\.3\.0"/)
  })

  it('fails on a stack version that is not exact', () => {
    const result = check({
      [stackFile]: stackYaml({ react: '^19.3.0' }),
      'package.json': { private: true },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /react must be an exact version/)
  })

  it('fails on a direct dependency missing from the stack, but not on Expo or peers', () => {
    const result = check({
      [stackFile]: stackYaml(stack),
      'package.json': {
        private: true,
        dependencies: { react: '19.3.0', 'left-pad': '1.3.0', expo: '58.0.0' },
        peerDependencies: { 'some-peer': '^1.0.0' },
      },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /left-pad is a direct dependency but is not in/)
    assert.doesNotMatch(result.output, /expo|some-peer/)
  })

  it('lets a published library keep ranges in dependencies and peers, and checks its version', () => {
    const published = {
      name: '@scope/lib',
      version: '1.0.1',
      publishConfig: { access: 'public' },
      dependencies: { zod: '^4.0.0' },
      peerDependencies: { react: '^19.0.0' },
    }
    const ok = check({
      [stackFile]: stackYaml({ ...stack, '@scope/lib': '1.0.1' }),
      'package.json': { private: true, dependencies: { zod: '4.6.7' } },
      'libs/lib/package.json': published,
    })
    assert.equal(ok.status, 0, ok.output)

    const stale = check({
      [stackFile]: stackYaml({ ...stack, '@scope/lib': '1.0.0' }),
      'package.json': { private: true, dependencies: { zod: '4.6.7' } },
      'libs/lib/package.json': published,
    })
    assert.equal(stale.status, 1)
    assert.match(stale.output, /@scope\/lib is version 1\.0\.1, but the stack lists 1\.0\.0/)
  })

  it('fails on a bare-name override holding another version', () => {
    const result = check({
      [stackFile]: stackYaml(stack),
      'package.json': {
        private: true,
        dependencies: { react: '19.3.0' },
        pnpm: { overrides: { react: '19.1.0', 'ws@<8': '8.0.0' } },
      },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /pnpm\.overrides\.react is "19\.1\.0"/)
  })

  it('ignores build output and node_modules', () => {
    const result = check({
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0' } },
      'apps/web/build/client/package.json': { dependencies: { react: '^18.0.0' } },
      'apps/web/node_modules/x/package.json': { dependencies: { react: '^18.0.0' } },
    })
    assert.equal(result.status, 0, result.output)
  })
})

describe('check-stack in a project cloned from the template', () => {
  it('passes without a stack file', () => {
    const result = check({ [log]: 'upgrades: {}\n', 'package.json': { private: true } })
    assert.equal(result.status, 0, result.output)
    assert.match(result.output, /Nothing to check/)
  })

  it('checks against .nestled/stack.yaml, the copy apply writes', () => {
    const files = {
      [log]: 'upgrades: {}\n',
      [projectStackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0', 'left-pad': '^1.3.0' } },
    }
    const ok = check(files)
    assert.equal(ok.status, 0, ok.output)
    assert.match(ok.output, /from \.nestled\/stack\.yaml/)

    const drift = check({
      ...files,
      'apps/web/package.json': { private: true, dependencies: { react: '^19.0.0' } },
    })
    assert.equal(drift.status, 1)
    assert.match(drift.output, /apps\/web\/package\.json: dependencies\.react is "\^19\.0\.0"/)
  })

  it('prefers .nestled-updates/stack.yaml over .nestled/stack.yaml', () => {
    const result = check({
      [log]: 'upgrades: {}\n',
      [stackFile]: stackYaml(stack),
      [projectStackFile]: stackYaml({ react: '18.0.0' }),
      'package.json': { private: true, dependencies: { react: '19.3.0' } },
    })
    assert.equal(result.status, 0, result.output)
  })

  it('treats a project with only .nestled/stack.yaml as a project, not the template', () => {
    const result = check({
      [projectStackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0', 'left-pad': '^1.3.0' } },
    })
    assert.equal(result.status, 0, result.output)
  })

  it('honours an exception against .nestled/stack.yaml, and accepts paths ending in /**', () => {
    const result = check({
      [log]: [
        'stackExceptions:',
        '  react:',
        '    version: 19.1.0',
        '    paths: [apps/mobile/**]',
        '    reason: Expo pins React 19.1.',
      ].join('\n'),
      [projectStackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0' } },
      'apps/mobile/package.json': { private: true, dependencies: { react: '19.1.0' } },
    })
    assert.equal(result.status, 0, result.output)
  })

  it('rejects an exception with a non-string version or bad paths', () => {
    const result = check({
      [log]: [
        'stackExceptions:',
        '  react:',
        '    version: 19',
        '    reason: x',
        '  zod:',
        '    paths: ["  "]',
        '    reason: y',
      ].join('\n'),
      [projectStackFile]: stackYaml(stack),
      'package.json': { private: true },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /stackExceptions\.react\.version must be a string/)
    assert.match(result.output, /stackExceptions\.zod\.paths must be a list of folders/)
  })

  it('allows packages the stack does not list', () => {
    const result = check({
      [log]: 'upgrades: {}\n',
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0', 'left-pad': '^1.3.0' } },
    })
    assert.equal(result.status, 0, result.output)
  })

  it('holds a package covered by an exception to the exception, only under its paths', () => {
    const exception = [
      'stackExceptions:',
      '  react:',
      '    version: 19.1.0',
      '    paths: [apps/mobile]',
      '    reason: Expo pins React 19.1.',
    ].join('\n')
    const ok = check({
      [log]: exception,
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.3.0' } },
      'apps/mobile/package.json': { private: true, dependencies: { react: '19.1.0' } },
    })
    assert.equal(ok.status, 0, ok.output)

    const outside = check({
      [log]: exception,
      [stackFile]: stackYaml(stack),
      'package.json': { private: true, dependencies: { react: '19.1.0' } },
    })
    assert.equal(outside.status, 1)
    assert.match(outside.output, /package\.json: dependencies\.react is "19\.1\.0"; the stack pins/)
  })

  it('requires a reason on every exception', () => {
    const result = check({
      [log]: 'stackExceptions:\n  react:\n    version: 19.1.0\n',
      [stackFile]: stackYaml(stack),
      'package.json': { private: true },
    })
    assert.equal(result.status, 1)
    assert.match(result.output, /stackExceptions\.react needs a `reason`/)
  })
})
