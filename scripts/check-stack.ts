// Checks this repository's package.json files against the Nestled stack. See docs/template/stack.md.
//
// The stack is read from .nestled-updates/stack.yaml (the template's own copy) or, failing that,
// .nestled/stack.yaml (the copy `npx @nestledjs/upgrades apply` writes into a project cloned from
// the template, in the same format). With neither, a cloned project has nothing to check yet and
// passes with a notice; the template fails.
//
// In the template (.nestled-updates/stack.yaml and no .nestled/upgrade-log.yaml) it fails when:
//   - a stack version is not exact (1.2.3, no ^ or ~),
//   - a package.json declares a stack package with any other specifier,
//   - a direct dependency (not Expo-managed, not workspace:) is missing from the stack,
//   - a bare-name pnpm.overrides entry for a stack package holds another version,
//   - a library published from this repository has another version than its stack entry.
// In a project cloned from the template only the first two apply, and packages the project's
// `stackExceptions` (in .nestled/upgrade-log.yaml) cover are held to the exception instead.
//
// A published library's `dependencies` and `peerDependencies` state the ranges it supports for its
// consumers, so they keep ranges; its devDependencies are pinned like any other.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

const templateStackFile = '.nestled-updates/stack.yaml'
const projectStackFile = '.nestled/stack.yaml'
const upgradeLogFile = '.nestled/upgrade-log.yaml'
const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const localSpecifier = /^(?:workspace|link|file|portal):/
const sections = ['dependencies', 'devDependencies', 'peerDependencies'] as const
const manifestRoots = ['apps', 'libs', 'packages', 'tools']
// Never package sources: dependency installs, build output (React Router writes
// apps/web/build/client/package.json) and caches.
const skippedDirs = new Set(['node_modules', 'dist', 'build', 'coverage', 'tmp', '.nx', '.cache'])

type Section = (typeof sections)[number]
type Manifest = {
  name?: string
  version?: string
  private?: boolean
  publishConfig?: unknown
  pnpm?: { overrides?: Record<string, string> }
} & Partial<Record<Section, Record<string, string>>>
type StackException = { version: string | undefined; paths: string[]; reason: string }

/** What one run knows and has found so far. */
type Check = {
  stackFile: string
  isTemplate: boolean
  stack: Map<string, string>
  exceptions: Map<string, StackException>
  errors: string[]
  /** Direct dependencies missing from the stack (template only): package name -> a manifest. */
  missing: Map<string, string>
}

const isExpoManaged = (name: string): boolean =>
  name === 'expo' ||
  name.startsWith('expo-') ||
  name === 'react-native' ||
  name.startsWith('react-native-') ||
  name.startsWith('@expo/') ||
  name === 'babel-preset-expo'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readYaml = (file: string): unknown => parse(readFileSync(file, 'utf8'))

/**
 * The fields of a parsed YAML map, read into locals so they narrow the same way under every strict
 * setting (noPropertyAccessFromIndexSignature, exactOptionalPropertyTypes, older compilers).
 */
type StackDoc = { schemaVersion?: unknown; packages?: unknown }
type LogDoc = { stackExceptions?: unknown }
type ExceptionDoc = { version?: unknown; paths?: unknown; reason?: unknown }

/** `apps/mobile/**` and `apps/mobile/` both mean the folder `apps/mobile`. */
function folderOf(path: string): string {
  let end = path.endsWith('/**') ? path.length - 3 : path.length
  while (end > 0 && path.charAt(end - 1) === '/') end--
  return path.slice(0, end)
}

/** Every package.json that declares workspace dependencies: the root and the package folders. */
function findManifests(root: string): string[] {
  const found = existsSync(join(root, 'package.json')) ? ['package.json'] : []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.isDirectory() && !skippedDirs.has(entry.name) && !entry.name.startsWith('.')) {
        walk(join(dir, entry.name))
      } else if (entry.isFile() && entry.name === 'package.json') {
        found.push(join(dir, entry.name))
      }
    }
  }
  for (const dir of manifestRoots) if (existsSync(join(root, dir))) walk(dir)
  return found
}

function readStack(stackFile: string, errors: string[]): Map<string, string> {
  const stack = new Map<string, string>()
  const doc = readYaml(stackFile)
  const { schemaVersion, packages }: StackDoc = isRecord(doc) ? doc : {}
  if (schemaVersion !== 1 || !isRecord(packages)) {
    errors.push(`${stackFile}: expected \`schemaVersion: 1\` and a \`packages\` map`)
    return stack
  }
  for (const [name, version] of Object.entries(packages)) {
    if (typeof version !== 'string' || !exactVersion.test(version)) {
      errors.push(`${stackFile}: ${name} must be an exact version (1.2.3), not ${String(version)}`)
    } else if (isExpoManaged(name)) {
      errors.push(`${stackFile}: ${name} is Expo-managed; leave it to \`npx expo install\``)
    } else {
      stack.set(name, version)
    }
  }
  return stack
}

/** One `stackExceptions` entry, or the error that makes it invalid. */
function parseException(where: string, entry: unknown): StackException | string {
  const fields: ExceptionDoc = isRecord(entry) ? entry : {}
  const { reason, version, paths = [] } = fields
  if (typeof reason !== 'string' || !reason.trim()) return `${where} needs a \`reason\``
  if (version !== undefined && typeof version !== 'string') {
    return `${where}.version must be a string`
  }
  if (!Array.isArray(paths)) return `${where}.paths must be a list of folders`
  const folders: string[] = []
  for (const path of paths as unknown[]) {
    if (typeof path !== 'string' || !path.trim()) return `${where}.paths must be a list of folders`
    folders.push(folderOf(path))
  }
  return { version, reason, paths: folders }
}

function readExceptions(errors: string[]): Map<string, StackException> {
  const exceptions = new Map<string, StackException>()
  if (!existsSync(upgradeLogFile)) return exceptions
  const log = readYaml(upgradeLogFile)
  const { stackExceptions: entries }: LogDoc = isRecord(log) ? log : {}
  if (entries === undefined || entries === null) return exceptions
  if (!isRecord(entries)) {
    errors.push(`${upgradeLogFile}: stackExceptions must be a map of package name to exception`)
    return exceptions
  }
  for (const [name, entry] of Object.entries(entries)) {
    const parsed = parseException(`${upgradeLogFile}: stackExceptions.${name}`, entry)
    if (typeof parsed === 'string') errors.push(parsed)
    else exceptions.set(name, parsed)
  }
  return exceptions
}

/** The exception covering `name` in the package.json at `manifest`, if any. */
function exceptionFor(check: Check, name: string, manifest: string): StackException | undefined {
  if (check.isTemplate) return undefined
  const exception = check.exceptions.get(name)
  if (!exception) return undefined
  if (exception.paths.length === 0) return exception
  const dir = manifest === 'package.json' ? '.' : manifest.replace(/\/package\.json$/, '')
  return exception.paths.some(p => p === '.' || dir === p || dir.startsWith(`${p}/`))
    ? exception
    : undefined
}

/** A library this repository publishes must carry its stack version (template only). */
function checkPublishedVersion(check: Check, file: string, manifest: Manifest): void {
  if (!check.isTemplate || !manifest.name) return
  const listed = check.stack.get(manifest.name)
  if (listed !== undefined && listed !== manifest.version) {
    check.errors.push(
      `${file}: ${manifest.name} is version ${manifest.version}, but the stack lists ${listed}`,
    )
  }
}

function checkDependency(
  check: Check,
  file: string,
  section: Section,
  name: string,
  specifier: string,
  published: boolean,
): void {
  if (localSpecifier.test(specifier) || isExpoManaged(name)) return
  const version = check.stack.get(name)
  if (version === undefined) {
    if (check.isTemplate && section !== 'peerDependencies') check.missing.set(name, file)
    return
  }
  if (published && section !== 'devDependencies') return
  const exception = exceptionFor(check, name, file)
  if (!exception) {
    if (specifier !== version) {
      check.errors.push(`${file}: ${section}.${name} is "${specifier}"; the stack pins ${version}`)
    }
    return
  }
  if (exception.version !== undefined && specifier !== exception.version) {
    check.errors.push(
      `${file}: ${section}.${name} is "${specifier}", but its stack exception keeps ${exception.version}`,
    )
  }
}

/** Bare-name pnpm.overrides in the root package.json must hold the stack version (template only). */
function checkOverrides(check: Check, manifest: Manifest): void {
  for (const [name, value] of Object.entries(manifest.pnpm?.overrides ?? {})) {
    const version = check.stack.get(name)
    if (version !== undefined && value !== version) {
      check.errors.push(
        `package.json: pnpm.overrides.${name} is "${value}"; the stack pins ${version}`,
      )
    }
  }
}

function checkManifest(check: Check, file: string): void {
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest
  const published = manifest.private !== true && manifest.publishConfig !== undefined
  if (published) checkPublishedVersion(check, file, manifest)
  for (const section of sections) {
    for (const [name, specifier] of Object.entries(manifest[section] ?? {})) {
      checkDependency(check, file, section, name, specifier, published)
    }
  }
  if (check.isTemplate && file === 'package.json') checkOverrides(check, manifest)
}

function main(): void {
  const stackFile = [templateStackFile, projectStackFile].find(file => existsSync(file))
  const hasUpgradeLog = existsSync(upgradeLogFile)

  if (stackFile === undefined) {
    if (!hasUpgradeLog) {
      console.error(`${templateStackFile} is missing.`)
      process.exit(1)
    }
    console.log(
      `No ${projectStackFile} here yet: \`npx @nestledjs/upgrades apply\` writes it. Nothing to check.`,
    )
    return
  }

  const check: Check = {
    stackFile,
    isTemplate: stackFile === templateStackFile && !hasUpgradeLog,
    stack: new Map(),
    exceptions: new Map(),
    errors: [],
    missing: new Map(),
  }
  check.stack = readStack(stackFile, check.errors)
  check.exceptions = readExceptions(check.errors)

  const manifests = findManifests(process.cwd())
  for (const file of manifests) checkManifest(check, file)
  for (const [name, file] of check.missing) {
    check.errors.push(`${file}: ${name} is a direct dependency but is not in ${check.stackFile}`)
  }

  if (check.errors.length > 0) {
    for (const error of check.errors) console.error(`  - ${error}`)
    console.error(
      `\nStack check failed with ${check.errors.length} error(s). See docs/template/stack.md.`,
    )
    process.exit(1)
  }

  console.log(
    `Stack check passed: ${check.stack.size} stack packages from ${stackFile}, ${manifests.length} package.json file(s).`,
  )
}

main()
