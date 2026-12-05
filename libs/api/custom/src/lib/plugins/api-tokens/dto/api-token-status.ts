import { registerEnumType } from '@nestjs/graphql'

/**
 * Whether a token works right now, by the same rules {@link apiTokenStatus} applies when the token
 * is presented. A token can be unrevoked and still not work, so `revoked` alone must never be read
 * as "active".
 */
export enum ApiTokenStatus {
  /** Accepted when presented. */
  ACTIVE = 'ACTIVE',
  /** Revoked by its owner or an admin. */
  REVOKED = 'REVOKED',
  /** Past `expiresAt`. */
  EXPIRED = 'EXPIRED',
  /** Issued before the owner's credentials were last reset or revoked (an older auth generation). */
  SUPERSEDED = 'SUPERSEDED',
  /** Its owner's account is disabled. */
  OWNER_INACTIVE = 'OWNER_INACTIVE',
  /** Scoped to an organization its owner no longer belongs to. */
  NOT_A_MEMBER = 'NOT_A_MEMBER',
}

registerEnumType(ApiTokenStatus, { name: 'ApiTokenStatus' })

/** The token fields the status rules read. */
export interface ApiTokenStatusToken {
  revoked: boolean
  expiresAt: Date | null
  authGeneration: number
  organizationId?: string | null
}

/** The owner fields the status rules read. */
export interface ApiTokenStatusOwner {
  authGeneration: number
  isActive: boolean
}

/**
 * The single source of truth for whether a token works. ApiTokensService.validateApiToken refuses
 * every token this does not call ACTIVE, and every token the API returns carries the same value, so
 * a list can never call a refused token active.
 *
 * Pure: organization membership is a database lookup, so the caller passes its verdict as
 * `ownerIsMember` (whether the owner still belongs to `token.organizationId`; ignored for a
 * user-wide token).
 */
export function apiTokenStatus(
  token: ApiTokenStatusToken,
  owner: ApiTokenStatusOwner,
  ownerIsMember: boolean,
  now: Date = new Date(),
): ApiTokenStatus {
  if (token.revoked) return ApiTokenStatus.REVOKED
  // Before the generation check: disabling an account also bumps its auth generation, so a disabled
  // owner's tokens would otherwise read as "credentials reset".
  if (!owner.isActive) return ApiTokenStatus.OWNER_INACTIVE
  if (token.authGeneration !== owner.authGeneration) return ApiTokenStatus.SUPERSEDED
  if (token.expiresAt && token.expiresAt < now) return ApiTokenStatus.EXPIRED
  if (token.organizationId && !ownerIsMember) return ApiTokenStatus.NOT_A_MEMBER
  return ApiTokenStatus.ACTIVE
}
