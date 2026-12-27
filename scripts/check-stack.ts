// Checks this repository's package.json files against the Nestled stack, .nestled-updates/stack.yaml.
// See docs/template/stack.md.
//
// In the template (no .nestled/upgrade-log.yaml) it fails when:
//   - a stack version is not exact (1.2.3, no ^ or ~),
//   - a package.json declares a stack package with any other specifier,
//   - a direct dependency (not Expo-managed, not workspace:) is missing from the stack,
//   - a bare-name pnpm.overrides entry for a stack package holds another version,
//   - a library published from this repository has another version than its stack entry.
// In a project cloned from the template (.nestled/upgrade-log.yaml exists) only the first two
// apply, packages the project's `stackExceptions` cover are held to the exception instead, and a
// missing stack file is not an error: `npx @nestledjs/upgrades apply` syncs the stack there.
//
// A published library's `dependencies` and `peerDependencies` state the ranges it supports for its
// consumers, so they keep ranges; its devDependencies are pinned like any other.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

const stackFile = '.nestled-updates/stack.yaml'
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
type StackException = { version?: string; paths: string[]; reason: string }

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

function readStack(errors: string[]): Map<string, string> {
  const stack = new Map<string, string>()
  const doc = readYaml(stackFile)
  if (!isRecord(doc) || doc.schemaVersion !== 1 || !isRecord(doc.packages)) {
    errors.push(`${stackFile}: expected \`schemaVersion: 1\` and a \`packages\` map`)
    return stack
  }
  for (const [name, version] of Object.entries(doc.packages)) {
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

function readExceptions(errors: string[]): Map<string, StackException> {
  const exceptions = new Map<string, StackException>()
  if (!existsSync(upgradeLogFile)) return exceptions
  const log = readYaml(upgradeLogFile)
  const entries = isRecord(log) ? log.stackExceptions : undefined
  if (entries === undefined || entries === null) return exceptions
  if (!isRecord(entries)) {
    errors.push(`${upgradeLogFile}: stackExceptions must be a map of package name to exception`)
    return exceptions
  }
  for (const [name, entry] of Object.entries(entries)) {
    const where = `${upgradeLogFile}: stackExceptions.${name}`
    if (!isRecord(entry) || typeof entry.reason !== 'string' || !entry.reason.trim()) {
      errors.push(`${where} needs a \`reason\``)
      continue
    }
    if (entry.version !== undefined && typeof entry.version !== 'string') {
      errors.push(`${where}.version must be a string`)
      continue
    }
    const paths = entry.paths ?? []
    if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string' && p.trim())) {
      errors.push(`${where}.paths must be a list of folders`)
      continue
    }
    exceptions.set(name, {
      version: entry.version,
      reason: entry.reason,
      paths: paths.map(p => p.replace(/\/\*\*$/, '').replace(/\/+$/, '')),
    })
  }
  return exceptions
}

/** The exception covering `name` in the package.json at `manifest`, if any. */
function exceptionFor(
  exceptions: Map<string, StackException>,
  name: string,
  manifest: string,
): StackException | undefined {
  const exception = exceptions.get(name)
  if (!exception) return undefined
  if (exception.paths.length === 0) return exception
  const dir = manifest === 'package.json' ? '.' : manifest.replace(/\/package\.json$/, '')
  return exception.paths.some(p => p === '.' || dir === p || dir.startsWith(`${p}/`))
    ? exception
    : undefined
}

function main(): void {
  const errors: string[] = []
  const isTemplate = !existsSync(upgradeLogFile)

  if (!existsSync(stackFile)) {
    if (isTemplate) {
      console.error(`${stackFile} is missing.`)
      process.exit(1)
    }
    console.log(
      `No ${stackFile} here: \`npx @nestledjs/upgrades apply\` syncs the stack. Nothing to check.`,
    )
    return
  }

  const stack = readStack(errors)
  const exceptions = readExceptions(errors)
  const manifests = findManifests(process.cwd())
  const missing = new Map<string, string>()

  for (const file of manifests) {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as Manifest
    const published = manifest.private !== true && manifest.publishConfig !== undefined

    if (isTemplate && published && manifest.name && stack.has(manifest.name)) {
      const listed = stack.get(manifest.name)
      if (listed !== manifest.version) {
        errors.push(
          `${file}: ${manifest.name} is version ${manifest.version}, but the stack lists ${listed}`,
        )
      }
    }

    for (const section of sections) {
      for (const [name, specifier] of Object.entries(manifest[section] ?? {})) {
        if (localSpecifier.test(specifier) || isExpoManaged(name)) continue
        const version = stack.get(name)
        if (version === undefined) {
          if (isTemplate && section !== 'peerDependencies') missing.set(name, file)
          continue
        }
        if (published && section !== 'devDependencies') continue
        const exception = isTemplate ? undefined : exceptionFor(exceptions, name, file)
        if (exception) {
          if (exception.version !== undefined && specifier !== exception.version) {
            errors.push(
              `${file}: ${section}.${name} is "${specifier}", but its stack exception keeps ${exception.version}`,
            )
          }
          continue
        }
        if (specifier !== version) {
          errors.push(`${file}: ${section}.${name} is "${specifier}"; the stack pins ${version}`)
        }
      }
    }

    if (isTemplate && file === 'package.json') {
      for (const [name, value] of Object.entries(manifest.pnpm?.overrides ?? {})) {
        const version = stack.get(name)
        if (version !== undefined && value !== version) {
          errors.push(
            `package.json: pnpm.overrides.${name} is "${value}"; the stack pins ${version}`,
          )
        }
      }
    }
  }

  for (const [name, file] of missing) {
    errors.push(`${file}: ${name} is a direct dependency but is not in ${stackFile}`)
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(`  - ${error}`)
    console.error(
      `\nStack check failed with ${errors.length} error(s). See docs/template/stack.md.`,
    )
    process.exit(1)
  }

  console.log(
    `Stack check passed: ${stack.size} stack packages, ${manifests.length} package.json file(s).`,
  )
}

main()
