import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { SecurityEventsService } from '../security/security-events.service'
import { randomBytes, createHash } from 'node:crypto'
import { MCP_ADMIN_DATA_SCOPE, MCP_ADMIN_DATA_WRITE_SCOPE } from '@nestledjs/mcp'
import {
  GenerateApiTokenInput,
  RotateApiTokenInput,
  GenerateApiTokenOutput,
  ApiToken,
  ApiTokenStatus,
  apiTokenNeedsMembership,
  apiTokenStatus,
  type ApiTokenStatusOwner,
  type ApiTokenStatusToken,
} from './dto'

/** How long an admin data token lives when the request does not say, and at most. */
export const ADMIN_DATA_TOKEN_DEFAULT_DAYS = 30
export const ADMIN_DATA_TOKEN_MAX_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

/** Every token read that is returned to a caller also reads the owner fields its status needs. */
const WITH_OWNER = { user: { select: { authGeneration: true, isActive: true } } } as const

type TokenRowWithOwner = ApiTokenStatusToken & {
  userId: string
  organizationId: string | null
  user: ApiTokenStatusOwner
}

/** A token row as the API returns it: the row, without its owner, plus its current status. */
function toApiToken<T extends TokenRowWithOwner>(
  row: T,
  ownerIsMember: boolean,
  now: Date,
): Omit<T, 'user'> & { status: ApiTokenStatus } {
  const { user, ...token } = row
  return { ...token, status: apiTokenStatus(token, user, ownerIsMember, now) }
}

/** What {@link ApiTokensService.mintAdminDataToken} is asked to mint. */
export interface MintAdminDataTokenRequest {
  name: string
  /** Also grant `admin:data:write`. */
  write?: boolean
  /** Lifetime in days, clamped to 1..90 (default 30). */
  expiresInDays?: number
}

/** The lifetime an admin data token gets, in whole days: 1..90, default 30. */
export function adminDataTokenDays(requested: number | undefined | null): number {
  if (requested === undefined || requested === null || !Number.isFinite(requested)) {
    return ADMIN_DATA_TOKEN_DEFAULT_DAYS
  }
  return Math.min(ADMIN_DATA_TOKEN_MAX_DAYS, Math.max(1, Math.trunc(requested)))
}

@Injectable()
export class ApiTokensService {
  private readonly logger = new Logger(ApiTokensService.name)

  constructor(
    private readonly data: ApiCoreDataAccessService,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  /**
   * Generate a cryptographically secure API token.
   *
   * `authGeneration` is the owner's User.authGeneration as read when the issuing request
   * authenticated (the row JwtStrategy loaded). The token is only valid while the owner's value is
   * unchanged. Omitted, it is read here.
   *
   * `options.resource` binds the token to one RFC 8707 resource (the MCP endpoint, for tokens the
   * MCP OAuth token endpoint issues). A bound token is refused everywhere except that resource.
   * Tokens without one, which is every token a user creates, work across the API as before.
   */
  async generateApiToken(
    userId: string,
    input: GenerateApiTokenInput,
    authGeneration?: number,
    options: { resource?: string } = {},
  ): Promise<GenerateApiTokenOutput> {
    const organizationId = input.organizationId?.trim() || undefined

    // Generate a secure random token (32 bytes = 64 hex characters)
    const tokenValue = randomBytes(32).toString('hex')

    // Hash the token for storage (we only store the hash)
    const tokenHash = this.hashToken(tokenValue)

    if (organizationId) {
      await this.assertOrganizationMembership(userId, organizationId)
    }

    // Create the API token record
    const apiToken = await this.data.apiToken.create({
      data: {
        name: input.name,
        tokenHash,
        userId,
        authGeneration: authGeneration ?? (await this.currentAuthGeneration(userId)),
        expiresAt: input.expiresAt,
        organizationId,
        resource: options.resource ?? null,
        // Never scoped: admin scopes come only from mintAdminDataToken.
        scopes: [],
        lastUsedAt: null,
        revoked: false,
      },
      include: WITH_OWNER,
    })

    // Log security event
    await this.securityEvents.logEvent(userId, 'API_TOKEN_CREATED', {
      metadata: {
        tokenId: apiToken.id,
        tokenName: input.name,
        organizationId: organizationId ?? null,
        resource: options.resource ?? null,
      },
    })

    this.logger.log(`API token generated for user ${userId}: ${input.name}`)

    // Return the plaintext token (only shown once!) and the token record
    return {
      token: tokenValue,
      apiToken: await this.withStatus(apiToken),
    }
  }

  /**
   * An API token for the MCP superadmin data tools: scopes `admin:data` (and `admin:data:write`
   * when `write`), user-wide (no organization), bound to `resource` (the MCP endpoint, so it is
   * refused everywhere else in the API), and expiring in 1..90 days (default 30).
   *
   * Only for an active platform superadmin, checked here against the database as well as by the
   * resolver's guards. The data tools check the owner is still a superadmin on every call, so a
   * demoted owner's token stops working at once.
   */
  async mintAdminDataToken(
    userId: string,
    request: MintAdminDataTokenRequest,
    authGeneration: number | undefined,
    resource: string,
  ): Promise<GenerateApiTokenOutput> {
    const name = request.name?.trim()
    if (!name) {
      throw new BadRequestException('A token name is required')
    }
    if (!resource) {
      throw new BadRequestException('The MCP endpoint for the token is unknown')
    }
    const owner = await this.data.user.findUnique({
      where: { id: userId },
      select: { isSuperAdmin: true, isActive: true, authGeneration: true },
    })
    if (!owner?.isSuperAdmin || owner.isActive === false) {
      throw new ForbiddenException('Only a platform superadmin can mint an admin data token')
    }

    const scopes = request.write
      ? [MCP_ADMIN_DATA_SCOPE, MCP_ADMIN_DATA_WRITE_SCOPE]
      : [MCP_ADMIN_DATA_SCOPE]
    const days = adminDataTokenDays(request.expiresInDays)
    const expiresAt = new Date(Date.now() + days * DAY_MS)
    const tokenValue = randomBytes(32).toString('hex')

    const apiToken = await this.data.apiToken.create({
      data: {
        name,
        tokenHash: this.hashToken(tokenValue),
        userId,
        authGeneration: authGeneration ?? owner.authGeneration,
        expiresAt,
        organizationId: null,
        resource,
        scopes,
        lastUsedAt: null,
        revoked: false,
      },
      include: WITH_OWNER,
    })

    await this.securityEvents.logEvent(userId, 'API_TOKEN_CREATED', {
      metadata: {
        tokenId: apiToken.id,
        tokenName: name,
        scopes,
        resource,
        expiresAt: expiresAt.toISOString(),
      },
    })
    this.logger.log(
      `Admin data token minted for user ${userId}: ${apiToken.id} (${scopes.join(' ')}, ${days} days)`,
    )

    return { token: tokenValue, apiToken: await this.withStatus(apiToken) }
  }

  /**
   * List all API tokens for a user (without token values)
   */
  async listApiTokens(userId: string): Promise<ApiToken[]> {
    const rows = await this.data.apiToken.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: WITH_OWNER,
    })
    return this.withStatuses(rows)
  }

  /**
   * A platform superadmin revokes any user's token (ApiToken has no generated CRUD). One
   * way only: nothing un-revokes a token. Recorded as the owner's API_TOKEN_REVOKED event, naming
   * the admin who did it.
   */
  async adminRevokeApiToken(adminId: string, tokenId: string): Promise<ApiToken> {
    const token = await this.data.apiToken.findUnique({ where: { id: tokenId } })
    if (!token) {
      throw new NotFoundException('API token not found')
    }
    if (token.revoked) {
      throw new BadRequestException('API token is already revoked')
    }
    const revokedToken = await this.data.apiToken.update({
      where: { id: tokenId },
      data: { revoked: true },
      include: WITH_OWNER,
    })
    await this.securityEvents.logEvent(token.userId, 'API_TOKEN_REVOKED', {
      metadata: { tokenId, tokenName: token.name, revokedBy: adminId },
    })
    this.logger.log(`API token ${tokenId} of user ${token.userId} revoked by admin ${adminId}`)
    return this.withStatus(revokedToken)
  }

  /**
   * Revoke an API token
   */
  async revokeApiToken(userId: string, tokenId: string): Promise<ApiToken> {
    // Verify the token belongs to the user
    const token = await this.data.apiToken.findUnique({
      where: { id: tokenId },
    })

    if (token?.userId !== userId) {
      throw new BadRequestException('API token not found')
    }

    if (token.revoked) {
      throw new BadRequestException('API token is already revoked')
    }

    // Revoke the token
    const revokedToken = await this.data.apiToken.update({
      where: { id: tokenId },
      data: { revoked: true },
      include: WITH_OWNER,
    })

    // Log security event
    await this.securityEvents.logEvent(userId, 'API_TOKEN_REVOKED', {
      metadata: { tokenId, tokenName: token.name },
    })

    this.logger.log(`API token revoked for user ${userId}: ${token.name}`)

    return this.withStatus(revokedToken)
  }

  /**
   * Rotate an API token (generate new token, optionally keep old one active)
   */
  async rotateApiToken(
    userId: string,
    input: RotateApiTokenInput,
    authGeneration?: number,
  ): Promise<GenerateApiTokenOutput> {
    // Get the existing token
    const oldToken = await this.data.apiToken.findUnique({
      where: { id: input.tokenId },
    })

    if (oldToken?.userId !== userId) {
      throw new BadRequestException('API token not found')
    }

    // A scoped token (an admin data token) is never copied: rotation would extend its life past
    // the limit it was minted with, without the superadmin-only path. Mint a new one instead.
    if ((oldToken.scopes ?? []).length > 0) {
      throw new BadRequestException(
        'An admin data token cannot be rotated; revoke it and mint a new one',
      )
    }

    // Generate new token with same name
    const newTokenValue = randomBytes(32).toString('hex')
    const newTokenHash = this.hashToken(newTokenValue)

    // Create new token record
    const newApiToken = await this.data.apiToken.create({
      data: {
        name: oldToken.name,
        tokenHash: newTokenHash,
        userId,
        authGeneration: authGeneration ?? (await this.currentAuthGeneration(userId)),
        expiresAt: oldToken.expiresAt,
        organizationId: oldToken.organizationId ?? undefined,
        // A rotated token keeps the binding of the token it replaces.
        resource: oldToken.resource ?? null,
        scopes: [],
        lastUsedAt: null,
        revoked: false,
      },
      include: WITH_OWNER,
    })

    // Revoke old token unless keepOldTokenActive is true
    if (!input.keepOldTokenActive) {
      await this.data.apiToken.update({
        where: { id: input.tokenId },
        data: { revoked: true },
      })
    }

    // Log security event
    await this.securityEvents.logEvent(userId, 'API_TOKEN_ROTATED', {
      metadata: {
        oldTokenId: input.tokenId,
        newTokenId: newApiToken.id,
        tokenName: oldToken.name,
        organizationId: oldToken.organizationId ?? null,
        keepOldTokenActive: input.keepOldTokenActive,
      },
    })

    this.logger.log(`API token rotated for user ${userId}: ${oldToken.name}`)

    return {
      token: newTokenValue,
      apiToken: await this.withStatus(newApiToken),
    }
  }

  /**
   * Validate an API token and return the associated user
   */
  async validateApiToken(token: string): Promise<{
    userId: string
    tokenId: string
    organizationId: string | null
    /** The RFC 8707 resource the token is bound to, or null for a token usable across the API. */
    resource: string | null
    /** Scopes beyond the owner's normal access (`admin:data`...); empty for almost every token. */
    scopes: string[]
  } | null> {
    const tokenHash = this.hashToken(token)

    // Find token by hash
    const apiToken = await this.data.apiToken.findFirst({
      where: {
        tokenHash,
        revoked: false,
      },
      include: { user: { select: { authGeneration: true, isActive: true } } },
    })

    if (!apiToken) {
      return null
    }

    // The same rules every returned token reports (apiTokenStatus): an older auth generation (the
    // owner's credentials were reset or revoked since), a disabled owner, past expiry, or an
    // organization the owner has left. Membership is looked up only when it decides the answer, so
    // a failed lookup cannot turn a token refused anyway into an error; it still never accepts one.
    const now = new Date()
    const organizationId = apiToken.organizationId
    const ownerIsMember =
      !organizationId ||
      !apiTokenNeedsMembership(apiToken, apiToken.user, now) ||
      (await this.hasOrganizationMembership(apiToken.userId, organizationId))
    const status = apiTokenStatus(apiToken, apiToken.user, ownerIsMember, now)
    if (status !== ApiTokenStatus.ACTIVE) {
      this.logger.warn(`API token refused (${status}): ${apiToken.id}`)
      return null
    }

    // lastUsedAt is not updated here: a valid token can still be refused by the caller (a token
    // bound to a resource, presented anywhere else). Callers record use once they accept it.
    return {
      userId: apiToken.userId,
      tokenId: apiToken.id,
      organizationId: apiToken.organizationId ?? null,
      resource: apiToken.resource ?? null,
      scopes: apiToken.scopes ?? [],
    }
  }

  /**
   * Record that a token was used. Call it only once the request presenting the token has been
   * accepted, so a token refused where it was presented does not look in use. Does not block the
   * request; a failure is logged.
   */
  recordTokenUse(tokenId: string): void {
    this.data.apiToken
      .update({ where: { id: tokenId }, data: { lastUsedAt: new Date() } })
      .catch(error => this.logger.error(`Failed to update lastUsedAt for token ${tokenId}`, error))
  }

  /**
   * Hash a token using SHA-256
   */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex')
  }

  private async assertOrganizationMembership(
    userId: string,
    organizationId: string,
  ): Promise<void> {
    if (!(await this.hasOrganizationMembership(userId, organizationId))) {
      throw new ForbiddenException('You are not a member of this organization')
    }
  }

  /** {@link withStatuses} for one row. */
  private async withStatus<T extends TokenRowWithOwner>(row: T) {
    const [token] = await this.withStatuses([row])
    return token
  }

  /**
   * Rows as the API returns them, each with its status, by the same rule validateApiToken applies.
   * Membership is read in one query, and only for the organization-scoped rows it decides (those
   * otherwise ACTIVE): a revoked, expired or superseded token needs no lookup, so revoking one
   * succeeds even when the lookup would fail.
   */
  private async withStatuses<T extends TokenRowWithOwner>(rows: T[]) {
    const now = new Date()
    const needsMembership = rows.filter(row => apiTokenNeedsMembership(row, row.user, now))
    const memberships = needsMembership.length
      ? await this.data.organizationMember.findMany({
          where: {
            OR: needsMembership.map(row => ({
              userId: row.userId,
              organizationId: row.organizationId!,
            })),
          },
          select: { userId: true, organizationId: true },
        })
      : []
    const member = new Set(memberships.map(m => `${m.userId} ${m.organizationId}`))
    const checked = new Set(needsMembership)
    return rows.map(row =>
      toApiToken(row, !checked.has(row) || member.has(`${row.userId} ${row.organizationId}`), now),
    )
  }

  private async hasOrganizationMembership(
    userId: string,
    organizationId: string,
  ): Promise<boolean> {
    const membership = await this.data.organizationMember.findFirst({
      where: { userId, organizationId },
      select: { id: true },
    })

    return Boolean(membership)
  }

  private async currentAuthGeneration(userId: string): Promise<number> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      select: { authGeneration: true },
    })
    return user?.authGeneration ?? 0
  }
}
