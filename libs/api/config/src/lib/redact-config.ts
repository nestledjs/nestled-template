// Values that must never reach a log line: signing and encryption secrets, API keys, passwords,
// tokens and DSNs. A key whose name matches is replaced by '[set]' or '[unset]', so a debug dump
// still shows whether it is configured without showing what it is.
const SECRET_KEYS = [
  /secret|password|passwd|^pass$|token|credential|dsn/i,
  /(api|private|encryption|signing|hmac)[-_]?key/i,
]

// `scheme://user:password@host...`: the password part of a connection URL under any key. The
// password runs to the last `@` before the path, so an unencoded `@` in it, or an email address
// as the user name, is masked too.
const URL_CREDENTIALS = /^(\s*[a-z][a-z0-9+.-]*:\/\/[^:/?#\s]*):[^/?#\s]*@/i

/**
 * A copy of a config object safe to log. Every string or object under a secret-looking key (at any
 * depth) becomes '[set]' or '[unset]'; the password in any `scheme://user:pass@host` string
 * becomes `***`; an object met again (a circular reference) becomes '[circular]'. The input is not
 * changed. Use it for any debug dump of configuration, e.g.
 * `JSON.stringify(redactConfig(configService.cookie))`, never the config object itself.
 */
export function redactConfig<T>(value: T): T {
  return redact(value, new WeakSet()) as T
}

function redact(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return value.replace(URL_CREDENTIALS, '$1:***@')
  if (value === null || typeof value !== 'object' || value instanceof Date) return value
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(entry => redact(entry, seen))
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      isSecretEntry(key, entry) ? redactedMarker(entry) : redact(entry, seen),
    ]),
  )
}

// Numbers and booleans under a matching key are settings, not secrets (`tokenTtlDays: 90`).
function isSecretEntry(key: string, entry: unknown): boolean {
  return (
    SECRET_KEYS.some(pattern => pattern.test(key)) &&
    typeof entry !== 'number' &&
    typeof entry !== 'boolean'
  )
}

function redactedMarker(entry: unknown): '[set]' | '[unset]' {
  return entry === undefined || entry === null || entry === '' ? '[unset]' : '[set]'
}
