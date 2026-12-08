import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// .githooks/pre-commit run against a throwaway repository. Prettier is replaced by a stand-in that
// rewrites UNFORMATTED to formatted in the files it is given, so the test sees exactly which files
// the hook formatted and what it re-staged, without depending on node_modules. gitleaks is kept off
// PATH, so its step is skipped, except in the tests that put a stand-in for it on PATH.

const workspaceRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const hookSource = join(workspaceRoot, '.githooks', 'pre-commit')

const FAKE_PRETTIER = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
const files = process.argv.slice(process.argv.indexOf('--') + 1)
for (const file of files) writeFileSync(file, readFileSync(file, 'utf8').replaceAll('UNFORMATTED', 'formatted'))
`

let repo

function git(...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

// A gitleaks stand-in that records its arguments. `modern` has the `git` command (gitleaks 8.19+);
// otherwise `git` is an unknown command, as in older releases, and only `protect` exists. With
// `finds`, the scan reports a leak and exits 1, as gitleaks does on a finding.
function fakeGitleaks(modern, finds) {
  return `#!/bin/sh
if [ "$1" = git ] && [ "${modern ? 'yes' : 'no'}" = no ]; then
  echo 'unknown command "git" for "gitleaks"' >&2
  exit 1
fi
case "$*" in *--help*) exit 0 ;; esac
echo "$*" >> "$(dirname "$0")/gitleaks-calls"
if [ "${finds ? 'yes' : 'no'}" = yes ]; then
  echo 'leaks found: 1' >&2
  exit 1
fi
`
}

function installFakeGitleaks(modern, finds = false) {
  const bin = join(repo, 'fake-bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gitleaks'), fakeGitleaks(modern, finds))
  chmodSync(join(bin, 'gitleaks'), 0o755)
  return bin
}

// The external commands .githooks/pre-commit and the gitleaks stand-in call.
const HOOK_COMMANDS = ['sh', 'git', 'xargs', 'tr', 'sed', 'dirname']

function commandPath(command) {
  const found = spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).stdout.trim()
  assert.ok(found.startsWith('/'), `${command} is not on PATH`)
  return found
}

function runHook(extraPath = []) {
  // PATH holds only links to the commands the hook and the stand-ins run, never a whole system
  // directory, so a gitleaks installed anywhere (Homebrew beside node, /usr/bin from a distribution
  // package) is not found.
  const tools = join(repo, 'tool-bin')
  if (!existsSync(tools)) {
    mkdirSync(tools)
    symlinkSync(process.execPath, join(tools, 'node'))
    for (const command of HOOK_COMMANDS) symlinkSync(commandPath(command), join(tools, command))
  }
  const path = [...extraPath, tools].join(':')
  return spawnSync('sh', [join(repo, '.githooks', 'pre-commit')], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: path, HOME: repo, GIT_CONFIG_NOSYSTEM: '1' },
  })
}

function indexCopy(path) {
  return git('show', `:${path}`)
}

describe('.githooks/pre-commit', () => {
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'pre-commit-hook-'))
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    git('config', 'commit.gpgsign', 'false')
    mkdirSync(join(repo, '.githooks'))
    copyFileSync(hookSource, join(repo, '.githooks', 'pre-commit'))
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', '.bin', 'prettier'), FAKE_PRETTIER)
    chmodSync(join(repo, 'node_modules', '.bin', 'prettier'), 0o755)
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.claude/\nfake-bin/\ntool-bin/\n')
    writeFileSync(join(repo, 'app.ts'), 'one\n')
    git('add', '.gitignore', 'app.ts')
    git('commit', '-q', '--no-verify', '-m', 'initial')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('formats a fully staged file and re-stages it', () => {
    writeFileSync(join(repo, 'app.ts'), 'one\nUNFORMATTED\n')
    git('add', 'app.ts')

    const result = runHook()

    assert.equal(result.status, 0, result.stderr)
    assert.equal(indexCopy('app.ts'), 'one\nformatted\n')
    assert.equal(readFileSync(join(repo, 'app.ts'), 'utf8'), 'one\nformatted\n')
  })

  it('refuses a partially staged file and leaves the index and work tree alone', () => {
    writeFileSync(join(repo, 'app.ts'), 'one\nUNFORMATTED staged\n')
    git('add', 'app.ts')
    writeFileSync(join(repo, 'app.ts'), 'one\nUNFORMATTED staged\nnot staged\n')

    const result = runHook()

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /REFUSED/)
    assert.match(result.stderr, /^ {2}app\.ts$/m)
    // Nothing was formatted, and above all the unstaged line did not reach the index.
    assert.equal(indexCopy('app.ts'), 'one\nUNFORMATTED staged\n')
    assert.equal(
      readFileSync(join(repo, 'app.ts'), 'utf8'),
      'one\nUNFORMATTED staged\nnot staged\n',
    )
  })

  it('re-stages a force-added file that matches .gitignore', () => {
    mkdirSync(join(repo, '.claude'))
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"UNFORMATTED": true}\n')
    git('add', '-f', '.claude/settings.json')

    const result = runHook()

    assert.equal(result.status, 0, result.stderr)
    assert.equal(indexCopy('.claude/settings.json'), '{"formatted": true}\n')
  })

  it('warns with install instructions and allows the commit when gitleaks is missing', () => {
    writeFileSync(join(repo, 'app.ts'), 'one\ntwo\n')
    git('add', 'app.ts')

    const result = runHook()

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /gitleaks is not installed, secret scan skipped.*Install: /)
  })

  it('scans the staged changes with `gitleaks git --pre-commit --staged` on gitleaks 8.19+', () => {
    const bin = installFakeGitleaks(true)
    writeFileSync(join(repo, 'app.ts'), 'one\ntwo\n')
    git('add', 'app.ts')

    const result = runHook([bin])

    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(join(bin, 'gitleaks-calls'), 'utf8'), /^git --pre-commit --staged /)
  })

  it('falls back to `gitleaks protect --staged` on a gitleaks without the git command', () => {
    const bin = installFakeGitleaks(false)
    writeFileSync(join(repo, 'app.ts'), 'one\ntwo\n')
    git('add', 'app.ts')

    const result = runHook([bin])

    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(join(bin, 'gitleaks-calls'), 'utf8'), /^protect --staged /)
  })

  for (const [form, modern, command] of [
    ['gitleaks git', true, /^git --pre-commit --staged /],
    ['gitleaks protect', false, /^protect --staged /],
  ]) {
    it(`blocks the commit when \`${form}\` finds a secret`, () => {
      const bin = installFakeGitleaks(modern, true)
      writeFileSync(join(repo, 'app.ts'), 'one\nsecret\n')
      git('add', 'app.ts')

      const hook = runHook([bin])
      // The same scan run by git itself, as the repository's pre-commit hook.
      git('config', 'core.hooksPath', '.githooks')
      const commit = spawnSync(join(repo, 'tool-bin', 'git'), ['commit', '-q', '-m', 'leak'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          PATH: [bin, join(repo, 'tool-bin')].join(':'),
          HOME: repo,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      })

      assert.notEqual(hook.status, 0)
      assert.match(hook.stderr, /leaks found/)
      assert.match(readFileSync(join(bin, 'gitleaks-calls'), 'utf8'), command)
      assert.notEqual(commit.status, 0, commit.stderr)
      assert.match(commit.stderr, /leaks found/)
      assert.equal(git('rev-list', '--count', 'HEAD').trim(), '1')
    })
  }

  it('does nothing when nothing is staged', () => {
    const result = runHook()

    assert.equal(result.status, 0, result.stderr)
  })
})
