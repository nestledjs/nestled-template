import { createHash } from 'node:crypto'

export interface RotationKey {
  /** The environment variable the key was read from. */
  variable: string
  value: string
}

export interface RotationArguments {
  apply: boolean
  newKey: RotationKey
  oldKey: RotationKey
}

const USAGE =
  'Usage: pnpm auth:rotate-two-factor-key --new-key-env <VARIABLE> --old-key-env <VARIABLE> ' +
  '[--apply]. Each names an environment variable of the shell that runs the command; a value ' +
  'from a .env file is not used.'

function named(args: string[], flag: string): string | undefined {
  const inline = args.find(arg => arg.startsWith(`${flag}=`))
  if (inline) return inline.slice(flag.length + 1)
  const at = args.indexOf(flag)
  return at === -1 ? undefined : args[at + 1]
}

/**
 * The rotation script's arguments. Both keys are named explicitly, as environment variables, and
 * read from `env` as given: pass the environment as it was BEFORE any .env file was loaded, so the
 * key that everything gets re-encrypted with is never one that a local file supplied unnoticed.
 * The old key may be blank (an earlier release encrypted with a blank TWO_FACTOR_ENCRYPTION_KEY);
 * the new one may not.
 */
export function rotationArguments(args: string[], env: NodeJS.ProcessEnv): RotationArguments {
  const newVariable = named(args, '--new-key-env')
  const oldVariable = named(args, '--old-key-env')
  if (
    !newVariable ||
    !oldVariable ||
    newVariable.startsWith('--') ||
    oldVariable.startsWith('--')
  ) {
    throw new Error(USAGE)
  }
  const newValue = env[newVariable]
  const oldValue = env[oldVariable]
  if (newValue === undefined || newValue.trim().length === 0) {
    throw new Error(
      `${newVariable} (--new-key-env) is not set in this shell's environment. ${USAGE}`,
    )
  }
  if (oldValue === undefined) {
    throw new Error(
      `${oldVariable} (--old-key-env) is not set in this shell's environment. ${USAGE}`,
    )
  }
  if (newValue === oldValue) {
    throw new Error(`${newVariable} and ${oldVariable} hold the same key: nothing to do.`)
  }
  return {
    apply: args.includes('--apply'),
    newKey: { variable: newVariable, value: newValue },
    oldKey: { variable: oldVariable, value: oldValue },
  }
}

/**
 * A short fingerprint to compare a key with the one set on the service, without showing it: the
 * first 8 hex digits of its SHA-256. (Of a placeholder it is as guessable as the placeholder.)
 */
export function keyFingerprint(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 8)
}

/** `VARIABLE (sha256 1a2b3c4d)`, or a note that the value is blank. Never the value. */
export function describeKey(key: RotationKey): string {
  const blank = key.value.trim().length === 0 ? ', blank' : ''
  return `${key.variable} (sha256 ${keyFingerprint(key.value)}${blank})`
}
