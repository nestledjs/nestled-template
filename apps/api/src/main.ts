import 'dotenv/config' // Load environment variables before anything else
import { BadRequestException, Logger, ValidationError, ValidationPipe } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { NestExpressApplication } from '@nestjs/platform-express'
import {
  ConfigService,
  redactConfig,
  redactUrl,
  secretsStartupWarnings,
} from '@nestled-template/api/config'
import cookieParser from 'cookie-parser'
import { graphqlUploadExpress } from 'graphql-upload-minimal'
import * as express from 'express'
import * as path from 'node:path'
import helmet from 'helmet'
import { NextFunction, Request, Response } from 'express'

import { mcpRootWellKnownRewrite, StorageService } from '@nestled-template/api/custom'
import { mountLocalUploads } from '@nestled-template/api/integrations'
import { AppModule } from './app.module'

const GLOBAL_PREFIX = 'api'

function getValidationMessages(errors: ValidationError[]): string[] {
  return errors.flatMap(error => {
    const ownMessages = Object.values(error.constraints ?? {})
    const childMessages = getValidationMessages(error.children ?? [])
    return [...ownMessages, ...childMessages]
  })
}

// Known valid API prefixes - only actual REST endpoints
const VALID_API_PREFIXES = [
  '/graphql', // GraphQL endpoint
  '/api/uptime', // Core feature controller
  '/api/webhooks/stripe', // Stripe webhook
  '/api/auth', // OAuth controller (google/github)
  '/api/mcp', // MCP OAuth and tool endpoints
  '/api/files', // Public stored files (redirects to a signed URL)
  '/uploads', // Static file uploads
]

// HTTP to HTTPS redirection middleware for Heroku/cloud deployments
const httpsRedirectMiddleware = (req: Request, res: Response, next: NextFunction) => {
  // Check if X-Forwarded-Proto header is set to http (Heroku/load balancer specific)
  if (req.headers['x-forwarded-proto'] === 'http') {
    const host = req.headers.host || req.hostname
    Logger.debug(`[HttpsRedirect] Redirecting to HTTPS: ${redactUrl(req.url)}`)
    return res.redirect(301, `https://${host}${req.originalUrl}`)
  }
  return next()
}

// Early request filter middleware to reject invalid paths quickly
const earlyRequestFilter = (req: Request, res: Response, next: NextFunction) => {
  const path = req.path

  // Special cases that should always be allowed
  if (path === '/.well-known/apple-app-site-association') {
    return next()
  }

  // Check if it's a valid API or GraphQL path
  const isValidPath = VALID_API_PREFIXES.some(
    prefix => path.startsWith(prefix) || (req.baseUrl + path).startsWith(prefix),
  )

  if (!isValidPath) {
    Logger.debug(`[EarlyFilter] Rejecting request: ${path}`)
    res.status(404).json({
      statusCode: 404,
      message: `Cannot ${req.method} ${req.url}`,
      error: 'Not Found',
    })
    return
  }

  return next()
}

// `req.ip` is only as trustworthy as Express's `trust proxy` setting, and the signup rate limit
// keys on it. Left at 0 behind a load balancer, every request carries the balancer's address and
// all users share a single bucket — the limit locks out the whole app after a few signups. Warn
// loudly rather than let that surface as a mystery outage.
function configureTrustProxy(app: NestExpressApplication, configService: ConfigService) {
  const hops = configService.trustProxyHops
  app.set('trust proxy', hops)

  if (hops > 0) {
    Logger.log(`[TrustProxy] Trusting ${hops} proxy hop(s) when deriving client IPs`)
    return
  }

  if (configService.environment === 'production') {
    Logger.warn(
      '[TrustProxy] TRUST_PROXY_HOPS is 0 in production. If the API sits behind a load balancer ' +
        '(Railway, Heroku, Fly, nginx), every client will appear to share the balancer IP and the ' +
        'signup rate limit will throttle all users together. Set TRUST_PROXY_HOPS to the number of ' +
        'proxies in front of the API (Railway/Heroku/Fly: 1).',
    )
  }
}

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Disable NestJS's default body parser for custom handling
    bodyParser: false,
  })
  app.enableShutdownHooks()

  // Enable validation globally
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: false, // Allow fields without decorators (for generated DTOs)
      forbidNonWhitelisted: false,
      transform: true,
      skipMissingProperties: false, // Validate even if properties are present but empty
      forbidUnknownValues: false,
      exceptionFactory: errors => {
        const messages = getValidationMessages(errors)
        const message = messages[0] ?? 'Request validation failed'
        Logger.warn(`[ValidationPipe] ${messages.join('; ') || message}`)
        return new BadRequestException(message)
      },
    }),
  )

  const configService = app.get(ConfigService)

  // Get individual properties with fallbacks
  const port = configService.port || 3000
  const host = configService.host || 'localhost'

  configureTrustProxy(app, configService)
  // Too-short or unset secrets (a placeholder has already stopped startup, in validation.ts).
  for (const warning of secretsStartupWarnings()) Logger.warn(`[Secrets] ${warning}`)

  // Add HTTPS redirection middleware first to ensure all requests are properly redirected
  app.use(httpsRedirectMiddleware)

  // Configure helmet with options that won't interfere with GraphQL or POST requests
  app.use(
    helmet({
      // Disable contentSecurityPolicy for GraphQL playground
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://cdn.jsdelivr.net'],
          styleSrc: [
            "'self'",
            "'unsafe-inline'",
            'https://fonts.googleapis.com',
            'https://cdn.jsdelivr.net',
          ],
          imgSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          connectSrc: ["'self'"],
        },
      },
      // Ensure compatibility with GraphQL subscriptions (WebSockets)
      crossOriginEmbedderPolicy: false,
      // Public uploads are served by the API and embedded by the web app on a different origin.
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  )

  // Set global prefix early, before request filtering
  app.setGlobalPrefix(GLOBAL_PREFIX)

  // Use the apiCorsOrigins getter and handle as array
  const origins = configService.apiCorsOrigins.length
    ? configService.apiCorsOrigins
    : ['http://localhost:4200']

  if (process.env['DEBUG_CONFIG'] === 'true') {
    Logger.debug(`CORS origins: ${JSON.stringify(origins)}`)
    // The cookie config carries the signing secret: redactConfig logs it as '[set]'/'[unset]'.
    Logger.debug(`Cookie config: ${JSON.stringify(redactConfig(configService.cookie))}`)
  }

  app.enableCors({
    credentials: true,
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      if (origins.includes(origin)) {
        return callback(null, true)
      }
      return callback(new Error('Not allowed by CORS'))
    },
  })

  // Serve the MCP discovery documents RFC 9728 / RFC 8414 place at the origin root
  // (/.well-known/.../api/mcp) from their /api/mcp/.well-known routes. Before the early filter,
  // which only admits API prefixes.
  app.use(mcpRootWellKnownRewrite)

  // Add early request filter after CORS is configured
  app.use(earlyRequestFilter)

  // Create body parsers once at startup (not per-request) for efficiency
  const stripeRawBodyParser = express.raw({
    type: 'application/json',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf
    },
  })
  const jsonBodyParser = express.json()

  // Custom body parsing logic
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.originalUrl.startsWith(`/${GLOBAL_PREFIX}/webhooks/stripe`)) {
      // For Stripe webhooks, use express.raw to preserve the raw body for HMAC verification
      stripeRawBodyParser(req, res, next)
    } else {
      // For all other routes, use the standard express.json parser
      jsonBodyParser(req, res, next)
    }
  })
  app.use(express.urlencoded({ extended: true }))

  // Additional security headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader(
      'Permissions-Policy',
      'interest-cohort=(), sync-xhr=(), document-domain=(), payment=()',
    )
    next()
  })

  // No built-in secret: with API_COOKIE_SECRET empty, cookies are parsed and none can be signed.
  app.use(cookieParser(configService.cookie.secret))

  // Serve files stored on local storage. Mounted whatever STORAGE_PROVIDER is: after a switch to a
  // cloud provider, files already stored locally (on a persistent volume) stay readable through
  // their signed links and /api/files. Only public files and signed links are served, so the route
  // exposes nothing when no local files exist.
  const uploadsPath = configService.config.get<string>('LOCAL_STORAGE_PATH') || './uploads'
  // Uploaded bytes never run on the API origin: nosniff, a sandboxed CSP for this route, a
  // download for everything that is not a plain raster image, and no link out of the directory
  // (see mountLocalUploads).
  const storage = app.get(StorageService, { strict: false })
  mountLocalUploads(app, express.static, uploadsPath, (filePath, query) =>
    storage.mayServeLocalUpload(filePath, query),
  )
  Logger.log(`📁 Serving stored local files from: ${path.resolve(uploadsPath)}`)

  // Configure graphql-upload middleware to handle multipart requests
  app.use('/graphql', graphqlUploadExpress({ maxFileSize: 10000000, maxFiles: 10 }))

  await app.listen(port, host, () => {
    Logger.log(`Listening at http://${host}:${port}/${GLOBAL_PREFIX}`)
    Logger.log(`Listening at http://${host}:${port}/graphql`)
  })
}

bootstrap().catch(error => {
  Logger.error('Failed to start the application', error)
  process.exit(1)
})

type GlobalPrismaHandle = typeof globalThis & {
  prisma?: {
    $disconnect?: () => Promise<void> | void
  }
}

async function disconnectGlobalPrisma(): Promise<void> {
  await (globalThis as GlobalPrismaHandle).prisma?.$disconnect?.()
}

// Graceful shutdown for local dev restarts
process.once('SIGINT', async () => {
  try {
    await disconnectGlobalPrisma()
  } finally {
    process.exit(0)
  }
})
process.once('SIGTERM', async () => {
  try {
    await disconnectGlobalPrisma()
  } finally {
    process.exit(0)
  }
})
