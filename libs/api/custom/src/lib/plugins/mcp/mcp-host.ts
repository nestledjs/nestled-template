import type { ConfigService } from '@nestjs/config'
import type { JwtService } from '@nestjs/jwt'
import type { Request } from 'express'
import type {
  McpAccessTokenParams,
  McpConsentOrganization,
  McpOAuthClientRecord,
  McpOAuthClientStore,
  McpOAuthCodeStore,
  McpOAuthHost,
  McpOAuthPendingStore,
  McpOAuthPruneCriteria,
  McpOAuthRecord,
  McpOAuthRecordStore,
  McpStoredAuthCode,
  McpStoredPendingAuthorization,
} from '@nestledjs/mcp'
import type { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { sessionCookieName } from '@nestled-template/api/config'
import {
  orderSessionTokensNewestFirst,
  requestCookieValues,
  VERIFY_BEFORE_SENSITIVE_ACTIONS_SETTING,
  verifiedEmailRefusal,
} from '@nestled-template/api/utils'
import type { ApiTokensService } from '../api-tokens/api-tokens.service'
import { AuthTokenClaims, isAuthTokenCurrent, isSessionCredential } from '../auth/auth-token-claims'

const CLIENT_SELECT = { id: true, clientName: true, redirectUris: true } as const

/** McpOAuthClient rows: Dynamic Client Registrations, shared by every API instance. */
class PrismaMcpOAuthClientStore implements McpOAuthClientStore {
  constructor(private readonly data: ApiCoreDataAccessService) {}

  create(record: McpOAuthClientRecord): Promise<McpOAuthClientRecord> {
    return this.data.mcpOAuthClient.create({ data: record, select: CLIENT_SELECT })
  }

  find(id: string): Promise<McpOAuthClientRecord | null> {
    return this.data.mcpOAuthClient.findUnique({ where: { id }, select: CLIENT_SELECT })
  }

  async touch(id: string, usedAt: Date): Promise<void> {
    await this.data.mcpOAuthClient.updateMany({ where: { id }, data: { lastUsedAt: usedAt } })
  }

  async prune(criteria: { neverUsedCreatedBefore: Date; lastUsedBefore: Date }): Promise<number> {
    const { count } = await this.data.mcpOAuthClient.deleteMany({
      where: {
        OR: [
          { lastUsedAt: null, createdAt: { lt: criteria.neverUsedCreatedBefore } },
          { lastUsedAt: { lt: criteria.lastUsedBefore } },
        ],
      },
    })
    return count
  }
}

const CODE_SELECT = {
  expiresAt: true,
  userId: true,
  authGeneration: true,
  organizationId: true,
  clientId: true,
  redirectUri: true,
  codeChallenge: true,
  codeChallengeMethod: true,
  scope: true,
  resource: true,
} as const

const PENDING_SELECT = {
  expiresAt: true,
  csrfToken: true,
  userId: true,
  sessionId: true,
  authGeneration: true,
  clientId: true,
  clientName: true,
  redirectUri: true,
  state: true,
  codeChallenge: true,
  scope: true,
  requestedOrganizationId: true,
  issuer: true,
  resource: true,
} as const

/** The longest client name a token's label carries; the rest is cut. */
const MAX_TOKEN_CLIENT_NAME_LENGTH = 100

/**
 * The name of an API token issued to an MCP client: `MCP: <client name> (<when>)`, or
 * `MCP (<when>)` when the client is unnamed. The client's name is its own claim, already stripped
 * of control characters by the package; it labels the token and grants nothing.
 */
export function mcpTokenName(clientName: string | undefined, issuedAt = new Date()): string {
  const name = clientName?.trim().slice(0, MAX_TOKEN_CLIENT_NAME_LENGTH).trim()
  const when = issuedAt.toISOString()
  return name ? `MCP: ${name} (${when})` : `MCP (${when})`
}

/** The queries a record store makes, each against one table keyed by a hashed secret. */
interface RecordTable<T> {
  create(key: string, record: T): Promise<unknown>
  findUnique(key: string): Promise<T | null>
  /** Deletes the row and returns it; Prisma's `P2025` when there is none. */
  delete(key: string): Promise<T>
  deleteExpired(before: Date): Promise<{ count: number }>
  /** The keys of the rows past the newest `skip`, of one user's rows when `userId` is given. */
  keysAfterNewest(skip: number, userId?: string): Promise<string[]>
  deleteKeys(keys: string[]): Promise<{ count: number }>
}

/** Prisma's "record to delete does not exist". */
function isRecordNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2025'
}

/**
 * Short-lived, single-use OAuth records in a table keyed by the hash of their secret: codes in
 * McpOAuthCode, consent requests in McpOAuthPendingAuthorization. Shared by every API instance.
 */
class PrismaMcpOAuthRecordStore<T extends McpOAuthRecord> implements McpOAuthRecordStore<T> {
  constructor(private readonly table: RecordTable<T>) {}

  async create(key: string, record: T): Promise<void> {
    await this.table.create(key, record)
  }

  async find(key: string, now: Date): Promise<T | null> {
    const row = await this.table.findUnique(key)
    return row && row.expiresAt.getTime() > now.getTime() ? row : null
  }

  /**
   * One `DELETE ... RETURNING`: of concurrent takes of one key, on any instance, only one deletes
   * the row and gets it back; the others find nothing to delete.
   */
  async take(key: string, now: Date): Promise<T | null> {
    let row: T
    try {
      row = await this.table.delete(key)
    } catch (err) {
      if (isRecordNotFound(err)) return null
      throw err
    }
    return row.expiresAt.getTime() > now.getTime() ? row : null
  }

  async prune(criteria: McpOAuthPruneCriteria): Promise<number> {
    let deleted = (await this.table.deleteExpired(criteria.expiredBefore)).count
    // The writing user's own oldest first, so one account never crowds out another's.
    if (criteria.user) {
      const owned = await this.table.keysAfterNewest(criteria.user.keepNewest, criteria.user.userId)
      if (owned.length > 0) deleted += (await this.table.deleteKeys(owned)).count
    }
    const overflow = await this.table.keysAfterNewest(criteria.keepNewest)
    if (overflow.length > 0) deleted += (await this.table.deleteKeys(overflow)).count
    return deleted
  }
}

/** McpOAuthCode rows: authorization codes, keyed by `codeHash`. */
function codeTable(data: ApiCoreDataAccessService): RecordTable<McpStoredAuthCode> {
  const table = data.mcpOAuthCode
  return {
    create: (codeHash, record) => table.create({ data: { ...record, codeHash } }),
    findUnique: codeHash => table.findUnique({ where: { codeHash }, select: CODE_SELECT }),
    delete: codeHash => table.delete({ where: { codeHash }, select: CODE_SELECT }),
    deleteExpired: before => table.deleteMany({ where: { expiresAt: { lte: before } } }),
    keysAfterNewest: async (skip, userId) =>
      (
        await table.findMany({
          where: userId ? { userId } : undefined,
          orderBy: [{ createdAt: 'desc' }, { codeHash: 'desc' }],
          skip,
          select: { codeHash: true },
        })
      ).map(row => row.codeHash),
    deleteKeys: keys => table.deleteMany({ where: { codeHash: { in: keys } } }),
  }
}

/** McpOAuthPendingAuthorization rows: consent requests, keyed by `idHash`. */
function pendingTable(data: ApiCoreDataAccessService): RecordTable<McpStoredPendingAuthorization> {
  const table = data.mcpOAuthPendingAuthorization
  return {
    create: (idHash, record) => table.create({ data: { ...record, idHash } }),
    findUnique: idHash => table.findUnique({ where: { idHash }, select: PENDING_SELECT }),
    delete: idHash => table.delete({ where: { idHash }, select: PENDING_SELECT }),
    deleteExpired: before => table.deleteMany({ where: { expiresAt: { lte: before } } }),
    keysAfterNewest: async (skip, userId) =>
      (
        await table.findMany({
          where: userId ? { userId } : undefined,
          orderBy: [{ createdAt: 'desc' }, { idHash: 'desc' }],
          skip,
          select: { idHash: true },
        })
      ).map(row => row.idHash),
    deleteKeys: keys => table.deleteMany({ where: { idHash: { in: keys } } }),
  }
}

/**
 * libs/mcp/src/testing/prisma-shaped-host.ts (nestled-dev-template only) mirrors this class for the
 * package's specs: change it in the same commit as this one.
 *
 * The template's side of the @nestledjs/mcp OAuth authorization server: sessions are the API's
 * session cookie and JWTs, accounts and organizations are Prisma rows, and the token a client gets
 * is an API token bound to the MCP endpoint.
 */
export class TemplateMcpHost implements McpOAuthHost<AuthTokenClaims> {
  readonly clients: McpOAuthClientStore
  readonly codes: McpOAuthCodeStore
  readonly pending: McpOAuthPendingStore

  constructor(
    private readonly data: ApiCoreDataAccessService,
    private readonly apiTokensService: Pick<ApiTokensService, 'generateApiToken'>,
    private readonly jwtService: Pick<JwtService, 'verify'>,
    private readonly config: Pick<ConfigService, 'get'>,
  ) {
    this.clients = new PrismaMcpOAuthClientStore(data)
    this.codes = new PrismaMcpOAuthRecordStore(codeTable(data))
    this.pending = new PrismaMcpOAuthRecordStore(pendingTable(data))
  }

  /** Every session cookie on the request, newest first by unverified `iat`. */
  sessionTokens(req: Request): string[] {
    return orderSessionTokensNewestFirst(requestCookieValues(req, sessionCookieName()))
  }

  /** Throws when the token does not verify, which the package treats as "not this one". */
  verifySessionToken(token: string): AuthTokenClaims {
    const claims = this.jwtService.verify<AuthTokenClaims>(token)
    // The 2FA hand-off token, or one signed for another purpose, is not a session.
    if (!isSessionCredential(claims)) throw new Error('Not a session token')
    return claims
  }

  /**
   * The same check JwtStrategy applies, for the session cookie /authorize reads directly: pass
   * claims only from a verified token. A deactivated account's session is not current.
   */
  async isSessionCurrent(claims: AuthTokenClaims): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: claims.userId },
      select: { id: true, authGeneration: true, isActive: true },
    })
    // JwtStrategy refuses a deactivated account's session; so does /authorize.
    if (!user || user.isActive === false) return false
    return isAuthTokenCurrent(this.data, claims, user)
  }

  /**
   * Whether the account may be issued a token: it exists and is not deactivated (the check
   * JwtStrategy applies to every session and API token), and, when VERIFY_BEFORE_SENSITIVE_ACTIONS
   * is on, it has verified its email (`@RequireVerifiedEmail()` refuses the GraphQL token
   * mutations the same way). /token asks before it issues one, and answers `invalid_grant`.
   */
  async isUserActive(userId: string): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      select: { isActive: true, accountVerifiedAt: true },
    })
    if (!user || user.isActive === false) return false
    const verifyFirst = this.config.get<boolean>(VERIFY_BEFORE_SENSITIVE_ACTIONS_SETTING) === true
    return verifiedEmailRefusal(verifyFirst, user) === null
  }

  async listUserOrganizations(userId: string): Promise<McpConsentOrganization[]> {
    const memberships = await this.data.organizationMember.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: { organization: { select: { id: true, name: true } } },
    })
    return memberships.map(m => ({ id: m.organization.id, name: m.organization.name }))
  }

  async getAccountSummary(userId: string): Promise<{ name: string | null; email: string | null }> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      select: {
        firstName: true,
        lastName: true,
        emails: {
          orderBy: [{ primary: 'desc' }, { createdAt: 'asc' }],
          take: 1,
          select: { email: true },
        },
      },
    })
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
    return { name: name || null, email: user?.emails[0]?.email ?? null }
  }

  async validateOrgMembership(userId: string, organizationId: string): Promise<boolean> {
    const membership = await this.data.organizationMember.findFirst({
      where: { userId, organizationId },
      select: { id: true },
    })
    return !!membership
  }

  /**
   * An API token for the MCP client, bound to `resource` (the MCP endpoint): it is accepted at
   * `/api/mcp` and nowhere else, until `expiresAt` (MCP_TOKEN_TTL_DAYS from now). Named after the
   * client it was issued to, so the user can tell their connections apart in settings.
   *
   * It never carries scopes (generateApiToken writes none): `params.scope` is what the client
   * asked for, already stripped of `admin:` scopes by the package, and is not stored. The MCP
   * admin data tools are only for tokens minted by mintAdminDataToken.
   */
  async createAccessToken(params: McpAccessTokenParams): Promise<string> {
    const result = await this.apiTokensService.generateApiToken(
      params.userId,
      {
        name: mcpTokenName(params.client?.clientName),
        organizationId: params.organizationId ?? undefined,
        // ApiTokensService.validateApiToken refuses the token after this.
        expiresAt: params.expiresAt,
      },
      params.authGeneration,
      { resource: params.resource },
    )
    return result.token
  }

  /** API_URL is the origin only (no `/api` suffix — see libs/api/config/src/lib/validation.ts). */
  apiUrl(): string | undefined {
    return this.config.get<string>('apiUrl')
  }

  siteUrl(): string | undefined {
    return this.config.get<string>('siteUrl')
  }
}
