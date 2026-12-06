import { ApiTokenStatus, apiTokenNeedsMembership, apiTokenStatus } from './api-token-status'

describe('apiTokenStatus', () => {
  const now = new Date('2026-06-01T12:00:00Z')
  const token = { revoked: false, expiresAt: null as Date | null, authGeneration: 2 }
  const owner = { authGeneration: 2, isActive: true }

  it('is ACTIVE for an unrevoked, current, unexpired token of an active owner', () => {
    expect(apiTokenStatus(token, owner, true, now)).toBe(ApiTokenStatus.ACTIVE)
    expect(
      apiTokenStatus({ ...token, expiresAt: new Date('2026-06-02T00:00:00Z') }, owner, true, now),
    ).toBe(ApiTokenStatus.ACTIVE)
  })

  it('is EXPIRED once expiresAt has passed, though nothing revoked it', () => {
    expect(
      apiTokenStatus({ ...token, expiresAt: new Date('2026-05-31T00:00:00Z') }, owner, true, now),
    ).toBe(ApiTokenStatus.EXPIRED)
  })

  it("is SUPERSEDED once the owner's credentials were reset or revoked (a newer auth generation)", () => {
    expect(apiTokenStatus(token, { ...owner, authGeneration: 3 }, true, now)).toBe(
      ApiTokenStatus.SUPERSEDED,
    )
  })

  it('is OWNER_INACTIVE when the owner is disabled', () => {
    expect(apiTokenStatus(token, { ...owner, isActive: false }, true, now)).toBe(
      ApiTokenStatus.OWNER_INACTIVE,
    )
  })

  it('is OWNER_INACTIVE, not SUPERSEDED, when disabling also bumped the auth generation', () => {
    expect(apiTokenStatus(token, { authGeneration: 3, isActive: false }, true, now)).toBe(
      ApiTokenStatus.OWNER_INACTIVE,
    )
  })

  it('is NOT_A_MEMBER for an organization-scoped token whose owner left that organization', () => {
    const scoped = { ...token, organizationId: 'org-1' }
    expect(apiTokenStatus(scoped, owner, false, now)).toBe(ApiTokenStatus.NOT_A_MEMBER)
    expect(apiTokenStatus(scoped, owner, true, now)).toBe(ApiTokenStatus.ACTIVE)
    // A user-wide token has no organization to belong to.
    expect(apiTokenStatus(token, owner, false, now)).toBe(ApiTokenStatus.ACTIVE)
  })

  it('reports REVOKED first, whatever else is true', () => {
    expect(
      apiTokenStatus(
        { ...token, revoked: true, expiresAt: new Date('2020-01-01T00:00:00Z') },
        { authGeneration: 9, isActive: false },
        false,
        now,
      ),
    ).toBe(ApiTokenStatus.REVOKED)
  })

  it('needs membership only for an organization-scoped token every other rule calls ACTIVE', () => {
    const scoped = { ...token, organizationId: 'org-1' }
    expect(apiTokenNeedsMembership(scoped, owner, now)).toBe(true)
    // A user-wide token has no organization to check.
    expect(apiTokenNeedsMembership(token, owner, now)).toBe(false)
    // Every other rule is checked first, so membership cannot change these.
    expect(apiTokenNeedsMembership({ ...scoped, revoked: true }, owner, now)).toBe(false)
    expect(apiTokenNeedsMembership(scoped, { ...owner, isActive: false }, now)).toBe(false)
    expect(apiTokenNeedsMembership(scoped, { ...owner, authGeneration: 3 }, now)).toBe(false)
    expect(
      apiTokenNeedsMembership(
        { ...scoped, expiresAt: new Date('2026-05-31T00:00:00Z') },
        owner,
        now,
      ),
    ).toBe(false)
  })
})
