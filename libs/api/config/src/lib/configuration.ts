import { defaultOrigin, normalizeApiOrigin } from './api-url'
import { cookieDomainFromSetting } from './cookie-domain'
import { sessionCookieName } from './cookie-name'
import { cookieSecret, twoFactorEncryptionKey, twoFactorPreviousEncryptionKeys } from './secrets'

// Treat unset OR `.env.example` placeholder values (e.g. `your-google-client-id`) as "not
// configured", so a plain `cp .env.example .env` does not falsely report OAuth as enabled. Trim
// once and test the TRIMMED value for both conditions — otherwise a copy-pasted value with leading
// whitespace (` your-google-client-id`) would slip past the placeholder check and falsely enable
// OAuth with placeholder credentials.
const isConfigured = (value: string | undefined): boolean => {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 && !trimmed.startsWith('your-')
}

// Parse a boolean-ish env var. Unset/empty falls back to the supplied default, so callers can
// express "on in production, off in test" without every call site re-deriving NODE_ENV.
const envBool = (value: string | undefined, fallback: boolean): boolean => {
  const trimmed = value?.trim().toLowerCase() ?? ''
  if (trimmed.length === 0) return fallback
  return trimmed === 'true' || trimmed === '1'
}

const FLAG_VALUES: Record<string, boolean> = {
  true: true,
  '1': true,
  yes: true,
  false: false,
  '0': false,
  no: false,
}

// Parse a signup-hardening switch strictly: true/false, 1/0 or yes/no, in any case. Unset or empty
// falls back to the default. Anything else throws, so the API fails at startup instead of reading
// a typo (`REQUIRE_EMAIL_VERIFICATION=ture`) as "off".
export const envFlag = (name: string, value: string | undefined, fallback: boolean): boolean => {
  const trimmed = value?.trim().toLowerCase() ?? ''
  if (trimmed.length === 0) return fallback
  const parsed = FLAG_VALUES[trimmed]
  if (parsed === undefined) {
    throw new Error(`${name} must be true/false, 1/0 or yes/no; got "${value}"`)
  }
  return parsed
}

// Parse a non-negative integer env var, falling back on anything unparseable. Plain
// `Number.parseInt` yields NaN for a typo'd value, and NaN survives `??`, so a fat-fingered
// TRUST_PROXY_HOPS would otherwise reach `app.set('trust proxy', NaN)` and silently misconfigure
// the client-IP derivation the signup rate limit depends on.
/** The shortest notice the unused-account sweep may give between its email and deletion. */
export const MIN_SWEEP_NOTICE_DAYS = 7

/**
 * The sweep's day settings, checked: UNVERIFIED_ACCOUNT_DELETE_DAYS must leave at least
 * MIN_SWEEP_NOTICE_DAYS after UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS, or the "keep my account" email
 * would give its reader no time. Refused at startup, whether or not the sweep is on.
 */
export function sweepDays(
  deactivateDays: number,
  deleteDays: number,
): { deactivateDays: number; deleteDays: number } {
  if (!(deactivateDays >= 1) || !(deleteDays >= deactivateDays + MIN_SWEEP_NOTICE_DAYS)) {
    throw new Error(
      `UNVERIFIED_ACCOUNT_DELETE_DAYS (${deleteDays}) must be at least ` +
        `UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS (${deactivateDays}) + ${MIN_SWEEP_NOTICE_DAYS}, and ` +
        'UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS at least 1: the unused-account sweep emails a ' +
        `"keep my account" notice at the first and deletes at the second.`,
    )
  }
  return { deactivateDays, deleteDays }
}

// Parsed the way Joi's number() reads it, so a value validation accepts (`1e2`) means the same
// number here; parseInt would read `1e2` as 1. Anything else falls back to the default.
const envInt = (value: string | undefined, fallback: number): number => {
  const trimmed = value?.trim() ?? ''
  if (trimmed === '') return fallback
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
}

// A comma-separated env var as a list of trimmed, lower-cased, non-empty entries.
const envList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => entry.length > 0)

// PUBLIC_SIGNUP_ENABLED, or the older PUBLIC_REGISTRATION_ENABLED some installations already use.
// The new name wins when both are set; unset, public signup stays on, as it always was.
export const publicSignupEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => {
  const current = env['PUBLIC_SIGNUP_ENABLED']?.trim() ?? ''
  if (current.length > 0) return envFlag('PUBLIC_SIGNUP_ENABLED', current, true)
  return envFlag('PUBLIC_REGISTRATION_ENABLED', env['PUBLIC_REGISTRATION_ENABLED'], true)
}

// Origin-only, self-healing API URL (see api-url.ts). configuration() reads process.env directly
// rather than the Joi-validated value, so normalize here too — not just in validation.ts.
const apiOrigin = () =>
  normalizeApiOrigin(process.env['API_URL'], {
    host: process.env['HOST'],
    port: process.env['PORT'],
  })

// Was WEB_URL supplied by the environment, or is ConfigModule about to manufacture one?
//
// validation.ts defaults WEB_URL to `defaultOrigin(HOST, WEB_PORT, 4200)`, and ConfigModule writes
// that default into process.env BEFORE it resolves the `load` factories. By the time
// `configuration()` runs, an injected value is indistinguishable from a user-supplied one by
// inspection — so the answer has to be captured HERE, at module scope. app.module.ts resolves
// `import { configuration }` before the `ConfigModule.forRoot({...})` argument in its decorator is
// evaluated, so this initialises before assignVariablesToProcess can blur it. Same
// import-time-freeze idiom validation.ts already uses for its own defaults.
//
// The capture depends on the real environment ALREADY being in process.env when this line runs,
// and it is: main.ts:1 is `import 'dotenv/config'`, which precedes the import of this barrel at
// main.ts:5, so a `.env`-supplied WEB_URL is present here (and `nx serve` pre-loads the root .env
// into the task env besides). Only the Joi-manufactured default arrives later, inside forRoot().
// Do not move this to a lazily-evaluated position "to be safe" — reading it after forRoot() is
// exactly what makes a supplied and an injected WEB_URL indistinguishable.
//
// This is what keeps HOST out of the CORS origin. HOST is the API's BIND address: folding it in
// yields `http://0.0.0.0:4200`, or `http://127.0.0.1:4200` (a different origin to a browser sitting
// on `http://localhost:4200`), or the incoherent `http://api.internal:4200` — pairing the API's
// host with the WEB port. Every one of those silently rejects requests that today's default allows.
const WEB_URL_WAS_EXPLICIT = 'WEB_URL' in process.env

// Wildcard BIND addresses, as `new URL(...).hostname` reports them (Node normalizes `[::0]` to
// `[::]`). A server binds to these; a browser never sends one as an Origin.
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '[::]'])

/**
 * Collapse a WEB_URL to a bare browser origin, or return '' when it cannot be one.
 *
 * main.ts matches with `origins.includes(origin)` — exact string equality against the browser's
 * `Origin` header, which is always bare scheme+host+port. So a WEB_URL carrying a trailing slash,
 * a path, or credentials becomes an allow-list entry NOTHING can ever match, silently blocking
 * every request. `url.origin` drops path, query, hash and credentials in one step.
 *
 * Deliberately NOT normalizeApiOrigin: that also strips a trailing `/api` segment, which is
 * API-prefix semantics with no meaning for a web URL.
 *
 * '' means unusable, and the caller falls back to the WEB_PORT-derived origin: an unparseable or
 * scheme-less value (`localhost:4200`), a non-http(s) protocol, or a wildcard bind address.
 */
const toBrowserOrigin = (value: string): string => {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    if (WILDCARD_BIND_HOSTS.has(url.hostname)) return ''
    return url.origin
  } catch {
    return ''
  }
}

// The browser origin the web app is served from. A genuinely user-supplied WEB_URL wins, collapsed
// to an origin; otherwise derive from WEB_PORT alone, so moving the web port does not silently
// break CORS and HOST never leaks in. (validation.ts's own HOST-derived default is deliberately
// left alone — that divergence is out of scope here; this just declines to consume it.)
const webOrigin = () => {
  const supplied = WEB_URL_WAS_EXPLICIT
    ? toBrowserOrigin((process.env['WEB_URL'] ?? '').trim())
    : ''
  return supplied.length > 0 ? supplied : defaultOrigin(undefined, process.env['WEB_PORT'], 4200)
}

export const configuration = () => ({
  prefix: 'api',
  environment: process.env['NODE_ENV'],
  host: process.env['HOST'] ?? '0.0.0.0',
  port: Number.parseInt(process.env['PORT'] ?? '3000', 10),
  apiUrl: apiOrigin(),
  // Number of reverse proxies in front of the API, handed to Express's `trust proxy`. This decides
  // how much of `X-Forwarded-For` is believed when computing `req.ip`, which the signup rate limit
  // keys on — so it is a security setting, not a cosmetic one:
  //   too low  => every request looks like it came from the proxy, one shared bucket for all users
  //   too high => clients can forge `X-Forwarded-For` and mint a fresh bucket per request
  // Defaults to 0 (no proxy, correct for local dev). Railway/Heroku/Fly put exactly one hop in
  // front, so those deployments want 1. main.ts warns at boot if this is 0 in production.
  trustProxyHops: envInt(process.env['TRUST_PROXY_HOPS'], 0),
  session: {
    // Sessions one user may hold at once (SESSION_MAX_CONCURRENT, validated in validation.ts).
    // Signing in past it invalidates that user's least recently active session. Default 5.
    maxConcurrent: envInt(process.env['SESSION_MAX_CONCURRENT'], 5),
  },
  mcp: {
    // Days a token issued by the MCP OAuth token endpoint lives (MCP_TOKEN_TTL_DAYS, validated in
    // validation.ts). Tokens issued earlier keep the expiry they were issued with.
    tokenTtlDays: envInt(process.env['MCP_TOKEN_TTL_DAYS'], 90),
    // Requests one user may make to /api/mcp per minute, counted per API instance
    // (MCP_RATE_LIMIT_PER_MINUTE). Unset (or 0): no limit.
    rateLimitPerMinute: envInt(process.env['MCP_RATE_LIMIT_PER_MINUTE'], 0) || undefined,
  },
  api: {
    cookie: {
      name: sessionCookieName(),
      // Undefined when API_COOKIE_SECRET is empty: the API then signs no cookie, never with a
      // built-in value (secrets.ts).
      secret: cookieSecret(),
      options: {
        // A host-only cookie for an unset value, `localhost`, `127.0.0.1` or `[::1]`; the first
        // entry of a comma-separated list otherwise (cookie-domain.ts).
        ...(() => {
          const domain = cookieDomainFromSetting(process.env['API_COOKIE_DOMAIN'])
          return domain ? { domain } : {}
        })(),
        httpOnly: true,
        secure: process.env['NODE_ENV'] === 'production',
        sameSite: 'lax',
        path: '/',
      },
    },
    cors: {
      // An empty ALLOWED_ORIGINS used to yield [] and hand main.ts's hardcoded
      // ['http://localhost:4200'] the job, so moving WEB_PORT blocked every request with no
      // visible error. Fall back to the derived web origin instead — identical to the old
      // behavior when nothing is set.
      origin: (() => {
        const explicit = (process.env['ALLOWED_ORIGINS'] ?? '')
          .split(',')
          .map(o => o.trim())
          .filter(o => o.length > 0)
        return explicit.length > 0 ? explicit : [webOrigin()]
      })(),
    },
  },
  siteUrl: process.env['SITE_URL'] ?? apiOrigin(),
  app: {
    email: process.env['APP_EMAIL'],
    supportEmail: process.env['APP_SUPPORT_EMAIL'],
    adminEmails: process.env['APP_ADMIN_EMAILS'],
    name: process.env['APP_NAME'],
  },
  email: {
    provider: process.env['EMAIL_PROVIDER'] ?? 'smtp',
  },
  smtp: {
    host: process.env['SMTP_HOST'],
    port: process.env['SMTP_PORT'],
    user: process.env['SMTP_USER'],
    pass: process.env['SMTP_PASS'],
  },
  twoFactor: {
    // Issuer name shown in authenticator apps
    issuer: process.env['TWO_FACTOR_ISSUER'] ?? process.env['APP_NAME'] ?? 'MyApp',
    // Window for time drift (in 30-second increments, 2 = 60 seconds tolerance)
    window: Number.parseInt(process.env['TWO_FACTOR_WINDOW'] ?? '2', 10),
    // Encryption key for stored 2FA secrets: TWO_FACTOR_ENCRYPTION_KEY, or JWT_SECRET when that is
    // empty (secrets.ts). Never a built-in value.
    encryptionKey: twoFactorEncryptionKey(),
    // Decrypt-only keys for secrets the current key cannot read while a key change is rolled out
    // (TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY; secrets.ts). Never used to encrypt.
    previousEncryptionKeys: twoFactorPreviousEncryptionKeys(),
  },
  oauth: {
    google: {
      clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'],
      clientSecret: process.env['GOOGLE_OAUTH_CLIENT_SECRET'],
      enabled:
        isConfigured(process.env['GOOGLE_OAUTH_CLIENT_ID']) &&
        isConfigured(process.env['GOOGLE_OAUTH_CLIENT_SECRET']),
    },
    github: {
      clientId: process.env['GITHUB_OAUTH_CLIENT_ID'],
      clientSecret: process.env['GITHUB_OAUTH_CLIENT_SECRET'],
      enabled:
        isConfigured(process.env['GITHUB_OAUTH_CLIENT_ID']) &&
        isConfigured(process.env['GITHUB_OAUTH_CLIENT_SECRET']),
    },
  },
  // Abuse controls for the unauthenticated signup surface (register, resendVerificationEmail).
  // Every check here runs BEFORE any outbound mail: the send is the abuse, so a gate that runs
  // after it protects nothing.
  signupProtection: {
    // Optional, like Stripe: absent secret key => disabled, and register accepts a missing token.
    turnstile: {
      secretKey: process.env['TURNSTILE_SECRET_KEY'],
      enabled: isConfigured(process.env['TURNSTILE_SECRET_KEY']),
    },
    throttle: {
      // Off under test so api-e2e can register many users from one IP without tripping the limit.
      enabled: envBool(process.env['SIGNUP_THROTTLE_ENABLED'], process.env['NODE_ENV'] !== 'test'),
      ttlSeconds: envInt(process.env['SIGNUP_THROTTLE_TTL'], 3600),
      limit: envInt(process.env['SIGNUP_THROTTLE_LIMIT'], 3),
    },
    // MX lookup costs a DNS round trip and fails for the fake domains dev/test fixtures use
    // (example.com publishes no MX record), so it defaults on only in production.
    requireMx: envBool(process.env['SIGNUP_REQUIRE_MX'], process.env['NODE_ENV'] === 'production'),
    mxTimeoutMs: envInt(process.env['SIGNUP_MX_TIMEOUT_MS'], 3000),
    // Static list, no network, no false positives on fixture domains — safe to default on.
    blockDisposable: envBool(process.env['SIGNUP_BLOCK_DISPOSABLE'], true),
    // Off: register answers a clear error and the web hides its signup link. Invitations still work.
    publicSignupEnabled: publicSignupEnabled(),
    // Off by default: a new account is signed in at once and its organization created; the
    // verification email is still sent and can be followed later. On, a new account gets no
    // session, no organization and no API access until it verifies its email, and existing
    // unverified accounts are refused too, so run the grandfather backfill before turning it on.
    requireEmailVerification: envFlag(
      'REQUIRE_EMAIL_VERIFICATION',
      process.env['REQUIRE_EMAIL_VERIFICATION'],
      false,
    ),
    // Off by default. On, an account that has not verified its email (it may still use the app
    // when REQUIRE_EMAIL_VERIFICATION is off) is refused the operations marked
    // @RequireVerifiedEmail(): inviting teammates and creating API, MCP and admin data tokens in
    // the template, and whatever an app marks itself (checkout, sending email, exports).
    verifyBeforeSensitiveActions: envFlag(
      'VERIFY_BEFORE_SENSITIVE_ACTIONS',
      process.env['VERIFY_BEFORE_SENSITIVE_ACTIONS'],
      false,
    ),
    // Limits on login, the password-reset request and code entry, separate from the per-account
    // lockout: LOGIN_THROTTLE_LIMIT per client IP and account (the address tried), and the looser
    // LOGIN_THROTTLE_IP_LIMIT per client IP, both per LOGIN_THROTTLE_TTL seconds. Off under test,
    // like the signup throttle, so e2e suites can sign in freely.
    loginThrottle: {
      enabled: envFlag(
        'LOGIN_THROTTLE_ENABLED',
        process.env['LOGIN_THROTTLE_ENABLED'],
        process.env['NODE_ENV'] !== 'test',
      ),
      ttlSeconds: envInt(process.env['LOGIN_THROTTLE_TTL'], 900),
      limit: envInt(process.env['LOGIN_THROTTLE_LIMIT'], 10),
      ipLimit: envInt(process.env['LOGIN_THROTTLE_IP_LIMIT'], 100),
    },
    // The register form's hidden field and signed minimum time-to-submit. A register call that
    // fails either gets the normal "check your email" answer and creates nothing. Off under test,
    // where API suites register without the form.
    formTrap: {
      enabled: envFlag(
        'SIGNUP_FORM_TRAP_ENABLED',
        process.env['SIGNUP_FORM_TRAP_ENABLED'],
        process.env['NODE_ENV'] !== 'test',
      ),
      minSeconds: envInt(process.env['SIGNUP_FORM_MIN_SECONDS'], 3),
      maxAgeSeconds: envInt(process.env['SIGNUP_FORM_MAX_AGE_SECONDS'], 3600),
    },
  },
  // The unused-account sweep: accounts that never verified their email, were not used after the
  // day they signed up, and hold no data. Off until an installation has reviewed the dry run
  // (`pnpm accounts:cleanup-unverified`) and turns it on (see .env.example).
  unverifiedAccountCleanup: {
    enabled: envFlag(
      'UNVERIFIED_ACCOUNT_CLEANUP_ENABLED',
      process.env['UNVERIFIED_ACCOUNT_CLEANUP_ENABLED'],
      false,
    ),
    ...sweepDays(
      envInt(process.env['UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS'], 7),
      envInt(process.env['UNVERIFIED_ACCOUNT_DELETE_DAYS'], 30),
    ),
    // Service and agent identities the backfill and the cleanup must never touch.
    excludedEmailDomains: envList(process.env['CLEANUP_EXCLUDED_EMAIL_DOMAINS']),
  },
})
