import * as Joi from 'joi'
import { DEFAULT_SESSION_COOKIE_NAME } from './cookie-name'
import { defaultApiOrigin, defaultOrigin, isHttpOrigin, normalizeApiOrigin } from './api-url'
import { secretsReport } from './secrets'
import { storageConfigErrors } from './storage-config'

export const validationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test'),
  HOST: Joi.alternatives()
    .try(
      Joi.string().ip(), // Allow IP addresses like 0.0.0.0, 127.0.0.1
      Joi.string().hostname(), // Allow hostnames like localhost, example.com
    )
    .default('localhost'),
  PORT: Joi.number().default(3000),
  WEB_PORT: Joi.number().default(4200),
  // This default is computed from process.env when THIS MODULE IS IMPORTED — the value handed to
  // `.default()` is already a concrete string, so WEB_PORT's Joi default above cannot influence it.
  // An unset WEB_PORT therefore interpolated `undefined` and yielded `http://localhost:undefined`.
  // Supply the 4200 fallback here — same defect (and same fix) as the API_URL default below.
  WEB_URL: Joi.string().default(defaultOrigin(process.env['HOST'], process.env['WEB_PORT'], 4200)),
  API_COOKIE_DOMAIN: Joi.string().default('localhost'),
  VITE_COOKIE_NAME: Joi.string().default(DEFAULT_SESSION_COOKIE_NAME),
  // Not read anywhere (cookie-name.ts). A project that sets it to another name had parts that set
  // the session cookie under one name and parts that read another; picking one for it could sign
  // every user out, so starting is refused until the two say the same.
  API_COOKIE_NAME: Joi.string()
    .valid('', Joi.ref('VITE_COOKIE_NAME'))
    .messages({
      'any.only':
        '{{#label}} must be empty or the same as VITE_COOKIE_NAME, which names the session cookie ' +
        '(unset: "__session"). Received {{:#value}}. Before changing either, look up the name of ' +
        'the session cookie in a signed-in browser: that name belongs in VITE_COOKIE_NAME, on the ' +
        'web service too (it is read at build time), and another one signs every user out.',
    }),
  // API_URL is the origin only, WITHOUT the `/api` global prefix. The prefix is appended by the
  // URL-building code (OAuth redirect_uri, MCP base URL, upload public URLs). Keep this consistent
  // with .env.example and docs/template/README.md — a `/api` suffix here breaks all of those.
  // Normalize (trim, strip trailing slash + `/api`) so a misconfigured env self-heals, and fail
  // fast when the value is not an http(s) origin. The default interpolates PORT with a 3000 fallback
  // so an unset PORT never yields `http://localhost:undefined`.
  // On failure raise a dedicated `string.apiOrigin` code rather than the generic `any.invalid`
  // ("contains an invalid value"): this fails fast at STARTUP, so the boot log must say what shape
  // was expected and what was received, or the misconfiguration is undiagnosable from the crash.
  API_URL: Joi.string()
    .default(defaultApiOrigin(process.env['HOST'], process.env['PORT']))
    .custom((value, helpers) => {
      const normalized = normalizeApiOrigin(value, {
        host: process.env['HOST'],
        port: process.env['PORT'],
      })
      // No local context needed: `{:#value}` in the message below already resolves to the received
      // value from Joi's built-in context. Passing `{ value }` here would shadow it for no gain.
      return isHttpOrigin(normalized) ? normalized : helpers.error('string.apiOrigin')
    }, 'origin-only API_URL')
    .messages({
      'string.apiOrigin':
        '{{#label}} must be an http(s) origin only — scheme + host + optional port, with no path, ' +
        'query, or hash (e.g. "http://localhost:3000" or "https://api.example.com"). Do NOT include ' +
        'the `/api` global prefix; URL-building code appends it. Received {{:#value}}.',
    }),
  APP_NAME: Joi.string().default('nestled-template'), // Made optional with default
  APP_EMAIL: Joi.string().email().default('admin@example.com'), // Made optional with default
  APP_SUPPORT_EMAIL: Joi.string().email().default('support@example.com'), // Made optional with default
  APP_ADMIN_EMAILS: Joi.string().default('admin@example.com'), // Made optional with default
  SITE_URL: Joi.string().uri().default('http://localhost:4200'), // Made optional with default
  SMTP_HOST: Joi.string().default('localhost'), // Made optional with default
  SMTP_PORT: Joi.string().default('587'), // Made optional with default
  SMTP_USER: Joi.string().default('user'), // Made optional with default
  SMTP_PASS: Joi.string().default('pass'), // Made optional with default
  // Sessions one user may hold at once (configuration.ts defaults it to 5). Zero or a negative
  // value would sign every user out on each sign-in, so it fails fast instead.
  SESSION_MAX_CONCURRENT: Joi.number().integer().min(1),
  // Days a token issued by the MCP OAuth token endpoint lives (configuration.ts defaults it to 90).
  // A zero or negative value would mean a token that never works, so it fails fast instead.
  MCP_TOKEN_TTL_DAYS: Joi.number().integer().min(1).max(3650),
  // Requests one user may make to /api/mcp per minute, per API instance. Unset or 0: no limit.
  MCP_RATE_LIMIT_PER_MINUTE: Joi.number().integer().min(0),
  // The accepted names, and the refusal of `local` in a deployment, are in storage-config.ts. Here
  // only the spelling is normalized, so every reader sees the same lower-case name.
  STORAGE_PROVIDER: Joi.string().trim().lowercase().allow(''),
  // Unset: private unless AWS_S3_CDN_URL is set (see S3StorageService).
  AWS_S3_PRIVATE: Joi.string().trim().lowercase().valid('true', 'false', ''),
})
  // JWT_SECRET, API_COOKIE_SECRET and TWO_FACTOR_ENCRYPTION_KEY (secrets.ts). Outside
  // NODE_ENV=development and test, a missing JWT_SECRET or a placeholder value published with the
  // template in any of the three stops startup, like a typo in a signup switch does: the API must
  // not come up signing sessions with a key anyone can read. A secret that is merely short is a
  // startup warning (main.ts), so an upgrade never stops an installation that already runs. The
  // rule sits on the whole object because a key-level rule is not run for a variable that is unset.
  // The message names the variables and never contains a value.
  .custom((values: NodeJS.ProcessEnv, helpers) => {
    const { errors } = secretsReport(values)
    return errors.length > 0
      ? helpers.error('secrets.refused', { problems: errors.join(' ') })
      : values
  }, 'placeholder secrets')
  .custom((values: NodeJS.ProcessEnv, helpers) => {
    const errors = storageConfigErrors(values)
    return errors.length > 0
      ? helpers.error('storage.refused', { problems: errors.join(' ') })
      : values
  }, 'storage provider')
  .messages({ 'secrets.refused': '{{#problems}}', 'storage.refused': '{{#problems}}' })
