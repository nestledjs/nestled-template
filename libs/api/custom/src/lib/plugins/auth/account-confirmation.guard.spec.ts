import { UnauthorizedException } from '@nestjs/common'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import { GqlExecutionContext } from '@nestjs/graphql'
import { GqlAuthGuard } from '@nestled-template/api/utils'
import {
  ACCOUNT_CONFIRMATION_ARG,
  AccountConfirmationGuard,
  confirmAccountOwner,
} from './account-confirmation.guard'
import { AuthResolver } from './auth.resolver'
import { AuthService } from './auth.service'
import { ApiTokensResolver } from '../api-tokens/api-tokens.resolver'
import { OrganizationResolver } from '../../default/organization/organization.resolver'

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({ createToken: jest.fn() })),
}))

describe('AccountConfirmationGuard', () => {
  let confirmAccountAction: jest.Mock
  let moduleRef: { get: jest.Mock }
  let guard: AccountConfirmationGuard

  function request(
    user: unknown,
    args: Record<string, unknown>,
    req: Record<string, unknown> = {},
  ) {
    jest.spyOn(GqlExecutionContext, 'create').mockReturnValue({
      getContext: () => ({ req: { user, ...req } }),
      getArgs: () => args,
    } as unknown as GqlExecutionContext)
    return guard.canActivate({} as never)
  }

  beforeEach(() => {
    confirmAccountAction = jest.fn().mockResolvedValue(undefined)
    moduleRef = { get: jest.fn().mockReturnValue({ confirmAccountAction }) }
    guard = new AccountConfirmationGuard(moduleRef as never)
  })

  afterEach(() => jest.restoreAllMocks())

  it('confirms the signed-in account with what the mutation was given', async () => {
    await expect(
      request({ id: 'user-1' }, { [ACCOUNT_CONFIRMATION_ARG]: { currentPassword: 'secret' } }),
    ).resolves.toBe(true)

    // Looked up across modules: the guard is used where AuthModule cannot be imported.
    expect(moduleRef.get).toHaveBeenCalledWith(AuthService, { strict: false })
    expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
      currentPassword: 'secret',
      emailCode: undefined,
    })
  })

  it('passes a mailed code along', async () => {
    await request({ id: 'user-1' }, { confirmation: { emailCode: '123 456' } })

    expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
      currentPassword: undefined,
      emailCode: '123 456',
    })
  })

  it('refuses the mutation when the account is not confirmed', async () => {
    confirmAccountAction.mockRejectedValue(new Error('Current password is incorrect'))

    await expect(
      request({ id: 'user-1' }, { confirmation: { currentPassword: 'wrong' } }),
    ).rejects.toThrow('Current password is incorrect')
  })

  it.each([[undefined], [null], ['a string'], [42]])(
    'asks the service with nothing when the argument is %p, so it answers what is required',
    async given => {
      await request({ id: 'user-1' }, { confirmation: given })

      expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
        currentPassword: undefined,
        emailCode: undefined,
      })
    },
  )

  it('drops values that are not strings, and an oversized code: guards run before validation', async () => {
    await request(
      { id: 'user-1' },
      { confirmation: { currentPassword: { $ne: '' }, emailCode: '1'.repeat(17) } },
    )

    expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
      currentPassword: undefined,
      emailCode: undefined,
    })
  })

  it('passes on a password longer than registration allows: sign-in accepts it too', async () => {
    const longPassword = 'x'.repeat(200)

    await request({ id: 'user-1' }, { confirmation: { currentPassword: longPassword } })

    expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
      currentPassword: longPassword,
      emailCode: undefined,
    })
  })

  it('refuses a request nobody is signed in to', async () => {
    await expect(request(undefined, {})).rejects.toBeInstanceOf(UnauthorizedException)
    expect(confirmAccountAction).not.toHaveBeenCalled()
  })

  describe('from a signed-in session only', () => {
    const rightPassword = { [ACCOUNT_CONFIRMATION_ARG]: { currentPassword: 'secret' } }

    it('refuses an emulated session outright, whatever it sends: no attempt is counted', async () => {
      await expect(request({ id: 'user-1', isEmulating: true }, rightPassword)).rejects.toThrow(
        /while emulating a user/,
      )
      expect(confirmAccountAction).not.toHaveBeenCalled()
    })

    it('refuses a request authenticated with an API token outright', async () => {
      await expect(
        request({ id: 'user-1' }, rightPassword, { apiTokenId: 'token-1' }),
      ).rejects.toThrow(/signed-in session, not an API token/)
      expect(confirmAccountAction).not.toHaveBeenCalled()
    })
  })

  describe('confirmAccountOwner, for a mutation that asks only for some inputs', () => {
    const run = (req: unknown, given: unknown) =>
      confirmAccountOwner(moduleRef as never, req as never, given)

    it('confirms the signed-in account with what it was given', async () => {
      await run({ user: { id: 'user-1' } }, { emailCode: '482913' })

      expect(confirmAccountAction).toHaveBeenCalledWith('user-1', {
        currentPassword: undefined,
        emailCode: '482913',
      })
    })

    it('refuses emulation, an API token, and nobody signed in', async () => {
      await expect(run({ user: { id: 'user-1', isEmulating: true } }, {})).rejects.toThrow(
        /while emulating a user/,
      )
      await expect(run({ user: { id: 'user-1' }, apiTokenId: 'token-1' }, {})).rejects.toThrow(
        /not an API token/,
      )
      await expect(run(undefined, {})).rejects.toBeInstanceOf(UnauthorizedException)
      expect(confirmAccountAction).not.toHaveBeenCalled()
    })
  })

  // Each of these would let a borrowed session keep the account or hand it on.
  describe.each([
    ['linkOAuthAccount', AuthResolver.prototype.linkOAuthAccount],
    ['unlinkOAuthAccount', AuthResolver.prototype.unlinkOAuthAccount],
    ['deleteUserAccount', AuthResolver.prototype.deleteUserAccount],
    ['transferOrganizationOwnership', AuthResolver.prototype.transferOrganizationOwnership],
    [
      'transferOrganizationOwnership (organization resolver)',
      OrganizationResolver.prototype.transferOrganizationOwnership,
    ],
    ['generateApiToken', ApiTokensResolver.prototype.generateApiToken],
    ['rotateApiToken', ApiTokensResolver.prototype.rotateApiToken],
  ])('%s', (_name, handler) => {
    const guards = () => (Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[]

    it('asks for confirmation, after the request is authenticated', () => {
      expect(guards()).toContain(AccountConfirmationGuard)
      expect(guards()).toContain(GqlAuthGuard)
      expect(guards().indexOf(GqlAuthGuard)).toBeLessThan(
        guards().indexOf(AccountConfirmationGuard),
      )
      // Last: every other guard of the operation has let the request through by then.
      expect(guards()[guards().length - 1]).toBe(AccountConfirmationGuard)
    })
  })
})
