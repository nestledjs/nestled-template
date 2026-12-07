import { Controller, ExecutionContext } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import {
  SkipThrottle,
  ThrottlerException,
  ThrottlerModule,
  ThrottlerStorage,
} from '@nestjs/throttler'
import {
  GqlThrottlerGuard,
  LoginThrottle,
  hasLoginThrottle,
  loginIpThrottleTracker,
  loginThrottleTracker,
} from '@nestled-template/api/utils'
import Redis from 'ioredis'
import {
  ResilientThrottlerStorage,
  createThrottlerStorage,
  throttlerRedisUrl,
} from './resilient-throttler-storage'

/**
 * The login limits (LOGIN_THROTTLE_LIMIT per client IP and account, LOGIN_THROTTLE_IP_LIMIT per
 * client IP, per LOGIN_THROTTLE_TTL; defaults 10 and 100 per 15 minutes)
 * through the real guard and throttler module, with its counts in "Redis": an in-process stand-in
 * for the server that runs the storage's own script logic over a Map shared by every client, as
 * a real Redis is shared by every API instance and outlives a restart.
 */
class FakeRedisServer {
  private readonly values = new Map<string, { value: number; expiresAt: number }>()

  constructor(private readonly now: () => number) {}

  private live(key: string) {
    const entry = this.values.get(key)
    if (entry && entry.expiresAt <= this.now()) {
      this.values.delete(key)
      return undefined
    }
    return entry
  }

  /** The script ThrottlerStorageRedisService evaluates, in JavaScript. */
  evalIncrement(hitKey: string, blockKey: string, ttl: number, limit: number, block: number) {
    const hits = this.live(hitKey) ?? { value: 0, expiresAt: this.now() + ttl }
    hits.value += 1
    this.values.set(hitKey, hits)
    let blocked = this.live(blockKey)
    if (!blocked && hits.value > limit) {
      blocked = { value: 1, expiresAt: this.now() + block }
      this.values.set(blockKey, blocked)
    }
    return [
      hits.value,
      hits.expiresAt - this.now(),
      blocked ? 1 : 0,
      blocked ? blocked.expiresAt - this.now() : 0,
    ]
  }

  /** A client of this server: a real ioredis instance (the storage requires one) that never connects. */
  client(): Redis {
    const client = new Redis({ lazyConnect: true })
    ;(client as unknown as { call: unknown }).call = async (
      _command: string,
      _script: string,
      _keys: number,
      hitKey: string,
      blockKey: string,
      _name: string,
      ttl: number,
      limit: number,
      block: number,
    ) => this.evalIncrement(hitKey, blockKey, Number(ttl), Number(limit), Number(block))
    return client
  }
}

@Controller()
class AuthOperations {
  @SkipThrottle({ signup: true })
  @LoginThrottle()
  login() {
    return true
  }

  // A throttled operation without @LoginThrottle: the login limit never applies to it.
  me() {
    return true
  }
}

const LOGIN_LIMIT = 10
// Smaller than the default 100 so the spec stays quick; the same mechanism.
const LOGIN_IP_LIMIT = 25
const LOGIN_TTL_MS = 15 * 60 * 1000

async function guardWith(storage: ThrottlerStorage) {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({
        throttlers: [
          { name: 'signup', ttl: 3_600_000, limit: 1000 },
          {
            name: 'login',
            ttl: LOGIN_TTL_MS,
            limit: LOGIN_LIMIT,
            skipIf: (context: ExecutionContext) => !hasLoginThrottle(context),
            getTracker: loginThrottleTracker,
          },
          {
            name: 'loginIp',
            ttl: LOGIN_TTL_MS,
            limit: LOGIN_IP_LIMIT,
            skipIf: (context: ExecutionContext) => !hasLoginThrottle(context),
            getTracker: loginIpThrottleTracker,
          },
        ],
        storage,
      }),
    ],
    providers: [GqlThrottlerGuard],
  }).compile()
  await moduleRef.init()
  return { guard: moduleRef.get(GqlThrottlerGuard), close: () => moduleRef.close() }
}

function gqlContext(handler: () => unknown, ip: string, email: string): ExecutionContext {
  const req = { ip, headers: {} }
  const res = { header: jest.fn(), setHeader: jest.fn() }
  const args = [{}, { input: { email } }, { req, res }, {}]
  return {
    getType: () => 'graphql',
    getHandler: () => handler,
    getClass: () => AuthOperations,
    getArgs: () => args,
    getArgByIndex: (index: number) => args[index],
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext
}

async function attempt(
  guard: GqlThrottlerGuard,
  handler: () => unknown,
  ip = '198.51.100.7',
  email = 'ada@example.com',
) {
  return guard.canActivate(gqlContext(handler, ip, email)).then(
    () => 'allowed',
    (error: unknown) => (error instanceof ThrottlerException ? 'throttled' : Promise.reject(error)),
  )
}

describe('login rate limit', () => {
  const server = new FakeRedisServer(() => Date.now())
  const redisEnv = { REDIS_URL: 'redis://redis.internal:6379' }
  const login = AuthOperations.prototype.login
  const me = AuthOperations.prototype.me

  it('throttles the 11th login for one account from one IP within 15 minutes, and no one else', async () => {
    const { guard, close } = await guardWith(
      createThrottlerStorage(redisEnv, () => server.client()),
    )
    try {
      const results: string[] = []
      for (let index = 0; index < LOGIN_LIMIT + 1; index++)
        results.push(await attempt(guard, login))

      expect(results.slice(0, LOGIN_LIMIT).every(result => result === 'allowed')).toBe(true)
      expect(results[LOGIN_LIMIT]).toBe('throttled')
      // Another address has its own count.
      expect(await attempt(guard, login, '198.51.100.8')).toBe('allowed')
      // So does another account from the same address (an office NAT): one person's mistakes do
      // not lock out the people behind it. The address is matched case-insensitively.
      expect(await attempt(guard, login, '198.51.100.7', 'grace@example.com')).toBe('allowed')
      expect(await attempt(guard, login, '198.51.100.7', ' ADA@example.com ')).toBe('throttled')
      // The login limit applies only where @LoginThrottle() is.
      expect(await attempt(guard, me)).toBe('allowed')
    } finally {
      await close()
    }
  })

  it('caps one IP across accounts at the looser LOGIN_THROTTLE_IP_LIMIT', async () => {
    const { guard, close } = await guardWith(createThrottlerStorage({}))
    try {
      const ip = '192.0.2.44'
      const results: string[] = []
      for (let index = 0; index < LOGIN_IP_LIMIT + 1; index++) {
        results.push(await attempt(guard, login, ip, `user${index}@example.com`))
      }
      expect(results.slice(0, LOGIN_IP_LIMIT).every(result => result === 'allowed')).toBe(true)
      expect(results[LOGIN_IP_LIMIT]).toBe('throttled')
      expect(await attempt(guard, login, '192.0.2.45', 'user0@example.com')).toBe('allowed')
    } finally {
      await close()
    }
  })

  it('keeps its counts across an API restart when they are in Redis', async () => {
    const ip = '203.0.113.50'
    const first = await guardWith(createThrottlerStorage(redisEnv, () => server.client()))
    for (let index = 0; index < LOGIN_LIMIT; index++) {
      expect(await attempt(first.guard, login, ip)).toBe('allowed')
    }
    await first.close()

    // A new process: new module, new storage, new client, the same Redis.
    const second = await guardWith(createThrottlerStorage(redisEnv, () => server.client()))
    try {
      expect(await attempt(second.guard, login, ip)).toBe('throttled')
    } finally {
      await second.close()
    }
  })

  it('counts in memory, and starts over on restart, without REDIS_URL', async () => {
    const ip = '203.0.113.60'
    const storage = createThrottlerStorage({})
    expect(storage).not.toBeInstanceOf(ResilientThrottlerStorage)
    const first = await guardWith(storage)
    for (let index = 0; index < LOGIN_LIMIT + 1; index++) await attempt(first.guard, login, ip)
    expect(await attempt(first.guard, login, ip)).toBe('throttled')
    await first.close()

    const second = await guardWith(createThrottlerStorage({}))
    try {
      expect(await attempt(second.guard, login, ip)).toBe('allowed')
    } finally {
      await second.close()
    }
  })
})

describe('ResilientThrottlerStorage', () => {
  it('falls back to memory, still limiting, while Redis fails', async () => {
    const failing = { increment: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) }
    const storage = new ResilientThrottlerStorage(failing)
    try {
      const results = []
      for (let index = 0; index < 3; index++) {
        results.push((await storage.increment('k', 60_000, 2, 60_000, 'login')).isBlocked)
      }
      expect(results).toEqual([false, false, true])
      expect(failing.increment).toHaveBeenCalledTimes(3)
    } finally {
      storage.onApplicationShutdown()
    }
  })

  it('disconnects its client on shutdown', async () => {
    const onDestroy = jest.fn()
    const storage = new ResilientThrottlerStorage({ increment: jest.fn() }, undefined, onDestroy)
    await storage.onModuleDestroy()
    expect(onDestroy).toHaveBeenCalled()
  })
})

describe('throttlerRedisUrl', () => {
  it('reads REDIS_URL, then REDIS_PRIVATE_URL, and ignores blanks', () => {
    expect(throttlerRedisUrl({ REDIS_URL: 'redis://a:6379' })).toBe('redis://a:6379')
    expect(throttlerRedisUrl({ REDIS_PRIVATE_URL: 'redis://b:6379' })).toBe('redis://b:6379')
    expect(throttlerRedisUrl({ REDIS_URL: '  ' })).toBeUndefined()
    expect(throttlerRedisUrl({})).toBeUndefined()
  })

  it('connects lazily with certificate-checked TLS for rediss: URLs', () => {
    const createClient = jest.fn(() => new Redis({ lazyConnect: true }))
    createThrottlerStorage(
      { REDIS_URL: 'rediss://secure:6380', REDIS_PASSWORD: 'pw' },
      createClient,
    )
    expect(createClient).toHaveBeenCalledWith(
      'rediss://secure:6380',
      expect.objectContaining({ lazyConnect: true, password: 'pw', tls: {} }),
    )
  })
})
