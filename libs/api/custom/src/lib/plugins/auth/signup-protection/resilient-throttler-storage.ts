import { Logger, OnApplicationShutdown, OnModuleDestroy } from '@nestjs/common'
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler'
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis'
import Redis from 'ioredis'

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>
type ShutdownAware = Partial<OnApplicationShutdown>

// A rate-limit check sits on the login and signup request path, so a slow or unreachable Redis must
// fail fast: one retry, a 2s connect timeout, a 1s command timeout. Falling back to memory then
// keeps the limit in force on this instance instead of failing the request.
export const THROTTLER_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  commandTimeout: 1000,
  lazyConnect: true,
  // Railway's private network resolves to IPv6 only; 0 lets the resolver return either family.
  family: 0,
} as const

// One warning per outage, not one per request.
const FALLBACK_WARNING_INTERVAL_MS = 60_000

/**
 * Throttler counts in Redis, so a deploy does not reset them and every API instance shares them,
 * with the in-memory store as the fallback: when Redis cannot answer, this instance keeps counting
 * on its own rather than letting every request through or failing it.
 */
export class ResilientThrottlerStorage
  implements ThrottlerStorage, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(ResilientThrottlerStorage.name)
  private lastWarningAt = 0

  constructor(
    private readonly primary: ThrottlerStorage,
    private readonly fallback: ThrottlerStorage = new ThrottlerStorageService(),
    private readonly onDestroy?: () => Promise<void> | void,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    try {
      return await this.primary.increment(key, ttl, limit, blockDuration, throttlerName)
    } catch (error) {
      this.warn(error)
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName)
    }
  }

  /** Closes the Redis client this storage was given to own. */
  async onModuleDestroy(): Promise<void> {
    await this.onDestroy?.()
  }

  /** Clears the memory store's expiry timers, as the throttler does for its own store. */
  onApplicationShutdown(): void {
    ;(this.fallback as ShutdownAware).onApplicationShutdown?.()
  }

  private warn(error: unknown): void {
    const now = Date.now()
    if (now - this.lastWarningAt < FALLBACK_WARNING_INTERVAL_MS) return
    this.lastWarningAt = now
    this.logger.warn(
      `Rate-limit store unavailable, counting in memory on this instance: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    )
  }
}

/** The Redis URL the API uses for everything else, or undefined when none is configured. */
export function throttlerRedisUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = (env['REDIS_URL'] ?? env['REDIS_PRIVATE_URL'] ?? '').trim()
  return url.length > 0 ? url : undefined
}

/**
 * The storage AuthModule hands the throttler: Redis (with the memory fallback) when REDIS_URL is
 * set, memory alone otherwise. Tests and local development without Redis get the memory store.
 * `createClient` is replaced in specs.
 */
export function createThrottlerStorage(
  env: NodeJS.ProcessEnv = process.env,
  createClient: (url: string, options: object) => Redis = (url, options) => new Redis(url, options),
): ThrottlerStorage {
  const url = throttlerRedisUrl(env)
  if (!url) {
    return new ThrottlerStorageService()
  }
  const password = env['REDIS_PASSWORD'] ?? ''
  const client = createClient(url, {
    ...THROTTLER_REDIS_OPTIONS,
    ...(password && { password }),
    // TLS with certificate checks. Should a provider's certificate not verify, the counts fall back
    // to memory (and warn) rather than trusting an unverified server.
    ...(url.startsWith('rediss:') && { tls: {} }),
  })
  client.on('error', () => {
    // Every failed command already falls back and warns (ResilientThrottlerStorage). Without a
    // listener, ioredis would report each reconnect attempt as an unhandled error event.
  })
  return new ResilientThrottlerStorage(
    new ThrottlerStorageRedisService(client),
    new ThrottlerStorageService(),
    () => {
      client.disconnect()
    },
  )
}
