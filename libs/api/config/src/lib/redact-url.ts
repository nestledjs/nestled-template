// What a log line may show of a request URL. The provider sign-in callback arrives as
// `/api/auth/<provider>/callback?code=...&state=...`, the MCP authorization endpoints carry
// `code_challenge`, `state` and `request`, and the links the API emails carry `token`. The path
// and the harmless parameters are kept; the value of a secret-bearing parameter is replaced.
// apps/web/access-log.js does the same for the web server's access log; keep the two in step.

const REDACTED = '[redacted]'

// Parameters whose value is a credential on some route or in an OAuth flow.
const SECRET_PARAMETERS = new Set([
  'assertion',
  'code',
  'key',
  'nonce',
  'oauth_2fa',
  'request',
  'session_id',
  'sig',
  'state',
  'ticket',
])

// ...and any name that says so itself: token, access_token, client_secret, password, signature,
// code_verifier, code_challenge, otp, api_key, jwt, auth, authorization, session, assertion,
// SAMLResponse.
const SECRET_NAME = /token|secret|passw|signature|code_|otp|key$|jwt|auth|session|assertion|saml/i

// A URL inside a parameter (`return_url=/accept-invitation?token=...`) is read this deep; past
// that the whole value is replaced.
const MAX_DEPTH = 3

// A value encoded more often than this (a URL in a URL in a URL...) is replaced whole.
const MAX_DECODES = 4

/**
 * The value with every layer of percent-encoding removed, so a nested URL that was encoded twice
 * (`return_url=%252Fx%253Ftoken%253D...`) is read like one encoded once. Undefined when it cannot
 * be decoded, or is encoded deeper than MAX_DECODES: what cannot be read is not printed.
 */
function fullyDecoded(text: string): string | undefined {
  let value = text
  for (let pass = 0; pass <= MAX_DECODES; pass++) {
    let next: string
    try {
      next = decodeURIComponent(value.replaceAll('+', ' '))
    } catch {
      return undefined
    }
    if (next === value) return value
    value = next
  }
  return undefined
}

function isSecretParameter(name: string): boolean {
  const lowered = name.toLowerCase()
  return SECRET_PARAMETERS.has(lowered) || SECRET_NAME.test(lowered)
}

// What a decoded value is read as: a URL (it has a query or a fragment), a bare query string
// (`token=...&x=1`), or plain text, which is returned as it is.
function redactNested(value: string, depth: number): string {
  if (value.includes('?') || value.includes('#')) return redact(value, depth)
  if (value.includes('=')) return redactQuery(value, depth)
  return value
}

function redactPair(pair: string, depth: number): string {
  const equals = pair.indexOf('=')
  if (equals === -1) return pair
  const rawName = pair.slice(0, equals)
  const rawValue = pair.slice(equals + 1)
  if (rawValue.length === 0) return pair
  const name = fullyDecoded(rawName)
  if (name === undefined || isSecretParameter(name)) return `${rawName}=${REDACTED}`

  const value = fullyDecoded(rawValue)
  if (value === undefined) return `${rawName}=${REDACTED}`
  if (!/[?#=]/.test(value)) return pair
  if (depth >= MAX_DEPTH) return `${rawName}=${REDACTED}`
  const inner = redactNested(value, depth + 1)
  return inner === value ? pair : `${rawName}=${encodeURIComponent(inner)}`
}

function redactQuery(query: string, depth: number): string {
  return query
    .split('&')
    .map(pair => redactPair(pair, depth))
    .join('&')
}

function redact(url: string, depth: number): string {
  // A fragment is never sent to a server; one that shows up here is dropped, not printed.
  const hashStart = url.indexOf('#')
  const beforeHash = hashStart === -1 ? url : url.slice(0, hashStart)
  const queryStart = beforeHash.indexOf('?')
  if (queryStart === -1) return beforeHash
  return `${beforeHash.slice(0, queryStart)}?${redactQuery(beforeHash.slice(queryStart + 1), depth)}`
}

/**
 * A request URL safe to log: the path and query as received, with the value of every
 * secret-bearing parameter replaced by `[redacted]`, also inside a URL carried as a parameter.
 * Use it wherever a request URL reaches a log line, never `req.url` or `req.originalUrl` itself.
 */
export function redactUrl(url: string | undefined): string {
  return redact(url ?? '', 0)
}
