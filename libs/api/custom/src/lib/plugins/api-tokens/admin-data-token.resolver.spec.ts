import { ForbiddenException } from '@nestjs/common'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import {
  AccessPolicyGuard,
  ACCESS_POLICY_KEY,
  AUTH_LEVEL_KEY,
  GqlAuthAdminGuard,
} from '@nestled-template/api/utils'
import { AccountConfirmationGuard } from '../auth/account-confirmation.guard'
import { AdminDataTokenResolver } from './admin-data-token.resolver'

describe('AdminDataTokenResolver', () => {
  const service = {
    mintAdminDataToken: jest.fn().mockResolvedValue({ token: 't' }),
    adminRevokeApiToken: jest.fn().mockResolvedValue({ id: 'token-9', revoked: true }),
    listApiTokens: jest.fn().mockResolvedValue([{ id: 'token-9' }]),
  }
  const config = {
    get: jest.fn((key: string) => (key === 'apiUrl' ? 'https://api.example.com' : undefined)),
  }
  const sendAccountSecurityNotice = jest.fn().mockResolvedValue(undefined)
  const moduleRef = { get: jest.fn().mockReturnValue({ sendAccountSecurityNotice }) }
  const resolver = new AdminDataTokenResolver(service as never, config as never, moduleRef as never)
  const superadmin = { id: 'admin-1', isSuperAdmin: true, authGeneration: 5 } as never
  const context = (req: Record<string, unknown> = {}) =>
    ({
      req: {
        headers: {},
        protocol: 'https',
        get: (name: string) => (name === 'host' ? 'web.example.com' : undefined),
        ...req,
      },
    }) as never

  beforeEach(() => {
    service.mintAdminDataToken.mockClear()
    sendAccountSecurityNotice.mockClear()
    service.adminRevokeApiToken.mockClear()
    service.listApiTokens.mockClear()
  })

  it('is guarded like generated CRUD: superadmin class gate plus the data-browser permission', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AdminDataTokenResolver)).toContain(
      GqlAuthAdminGuard,
    )
    expect(Reflect.getMetadata(AUTH_LEVEL_KEY, AdminDataTokenResolver)).toBe('admin')
    const method = AdminDataTokenResolver.prototype.mintAdminDataToken
    expect(Reflect.getMetadata(GUARDS_METADATA, method)).toContain(AccessPolicyGuard)
    expect(Reflect.getMetadata(ACCESS_POLICY_KEY, method)).toMatchObject({
      scope: 'platform',
      permissions: ['platform.data-browser.manage'],
    })
  })

  it('mints for the session user, bound to the MCP endpoint on the public API origin', async () => {
    await resolver.mintAdminDataToken(superadmin, context(), {
      name: 'Claude',
      write: true,
      expiresInDays: 7,
    })

    expect(service.mintAdminDataToken).toHaveBeenCalledWith(
      'admin-1',
      { name: 'Claude', write: true, expiresInDays: 7 },
      5,
      'https://api.example.com/api/mcp',
    )
  })

  it('asks the superadmin to confirm their account, after every other guard', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      AdminDataTokenResolver.prototype.mintAdminDataToken,
    ) as unknown[]

    expect(guards[guards.length - 1]).toBe(AccountConfirmationGuard)
  })

  it("tells the superadmin's address that a token was minted", async () => {
    await resolver.mintAdminDataToken(superadmin, context(), { name: 'Claude' })

    expect(sendAccountSecurityNotice).toHaveBeenCalledWith(
      'admin-1',
      'An admin data token was created with your account',
      expect.stringContaining('revoke the token'),
    )
  })

  it('mails no notice when no token was minted', async () => {
    await expect(
      resolver.mintAdminDataToken(superadmin, context({ apiTokenId: 'token-1' }), { name: 'x' }),
    ).rejects.toThrow(ForbiddenException)
    expect(sendAccountSecurityNotice).not.toHaveBeenCalled()
  })

  it('refuses a request authenticated with an API token', async () => {
    await expect(
      resolver.mintAdminDataToken(superadmin, context({ apiTokenId: 'token-1' }), { name: 'x' }),
    ).rejects.toThrow(ForbiddenException)
    expect(service.mintAdminDataToken).not.toHaveBeenCalled()
  })

  it('refuses while emulating a user', async () => {
    const emulated = { id: 'user-2', isSuperAdmin: true, isEmulating: true } as never
    await expect(resolver.mintAdminDataToken(emulated, context(), { name: 'x' })).rejects.toThrow(
      /emulating/,
    )
    expect(service.mintAdminDataToken).not.toHaveBeenCalled()
  })
  it('adminRevokeApiToken: same superadmin and data-browser guards, revoking as the session user', async () => {
    const method = AdminDataTokenResolver.prototype.adminRevokeApiToken
    expect(Reflect.getMetadata(GUARDS_METADATA, method)).toContain(AccessPolicyGuard)
    expect(Reflect.getMetadata(ACCESS_POLICY_KEY, method)).toMatchObject({
      scope: 'platform',
      permissions: ['platform.data-browser.manage'],
    })
    await expect(
      resolver.adminRevokeApiToken(superadmin, context(), 'token-9'),
    ).resolves.toMatchObject({
      revoked: true,
    })
    expect(service.adminRevokeApiToken).toHaveBeenCalledWith('admin-1', 'token-9')
  })
  it("adminApiTokens: same guards, any user's tokens", async () => {
    const method = AdminDataTokenResolver.prototype.adminApiTokens
    expect(Reflect.getMetadata(GUARDS_METADATA, method)).toContain(AccessPolicyGuard)
    expect(Reflect.getMetadata(ACCESS_POLICY_KEY, method)).toMatchObject({
      permissions: ['platform.data-browser.manage'],
    })
    await expect(resolver.adminApiTokens(superadmin, context(), 'user-2')).resolves.toEqual([
      { id: 'token-9' },
    ])
    expect(service.listApiTokens).toHaveBeenCalledWith('user-2')
  })
  describe.each([
    [
      'mintAdminDataToken',
      (user: never, ctx: never) => resolver.mintAdminDataToken(user, ctx, { name: 'x' }),
    ],
    ['adminApiTokens', (user: never, ctx: never) => resolver.adminApiTokens(user, ctx, 'user-2')],
    [
      'adminRevokeApiToken',
      (user: never, ctx: never) => resolver.adminRevokeApiToken(user, ctx, 'token-9'),
    ],
  ])('%s, from a signed-in session only', (_name, call) => {
    const emulating = { id: 'admin-1', isSuperAdmin: true, isEmulating: true } as never

    it('refuses API-token authentication, before the service', async () => {
      await expect(call(superadmin, context({ apiTokenId: 'token-1' }))).rejects.toThrow(
        /signed-in session, not an API token/,
      )
      expect(service.mintAdminDataToken).not.toHaveBeenCalled()
      expect(service.listApiTokens).not.toHaveBeenCalled()
      expect(service.adminRevokeApiToken).not.toHaveBeenCalled()
    })

    it('refuses while emulating, before the service', async () => {
      await expect(call(emulating, context())).rejects.toThrow(/while emulating a user/)
      expect(service.mintAdminDataToken).not.toHaveBeenCalled()
      expect(service.listApiTokens).not.toHaveBeenCalled()
      expect(service.adminRevokeApiToken).not.toHaveBeenCalled()
    })
  })
})
