import { ApiTokensResolver } from './api-tokens.resolver'
import { AuthService } from '../auth/auth.service'

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: jest.fn() })),
}))
jest.mock('@octokit/oauth-app', () => ({
  OAuthApp: jest.fn().mockImplementation(() => ({ createToken: jest.fn() })),
}))

describe('ApiTokensResolver', () => {
  const service = {
    generateApiToken: jest.fn().mockResolvedValue({ token: 't' }),
    rotateApiToken: jest.fn().mockResolvedValue({ token: 't' }),
  }
  const sendAccountSecurityNotice = jest.fn().mockResolvedValue(undefined)
  const moduleRef = { get: jest.fn().mockReturnValue({ sendAccountSecurityNotice }) }
  const resolver = new ApiTokensResolver(service as never, moduleRef as never)
  // The row JwtStrategy loaded for the request, which carries the user's auth generation.
  const user = { id: 'user-1', authGeneration: 2 } as never

  beforeEach(() => jest.clearAllMocks())

  it('issues new tokens under the generation the request authenticated with', async () => {
    await resolver.generateApiToken(user, { name: 'CLI' })
    await resolver.rotateApiToken(user, { tokenId: 'token-1', keepOldTokenActive: false })

    expect(service.generateApiToken).toHaveBeenCalledWith('user-1', { name: 'CLI' }, 2)
    expect(service.rotateApiToken).toHaveBeenCalledWith(
      'user-1',
      { tokenId: 'token-1', keepOldTokenActive: false },
      2,
    )
  })

  it('tells the account by email when a token is created or replaced', async () => {
    await expect(resolver.generateApiToken(user, { name: 'CLI' })).resolves.toEqual({ token: 't' })
    await resolver.rotateApiToken(user, { tokenId: 'token-1', keepOldTokenActive: false })

    expect(moduleRef.get).toHaveBeenCalledWith(AuthService, { strict: false })
    expect(sendAccountSecurityNotice.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['user-1', 'An API token was created for your account'],
      ['user-1', 'An API token of your account was replaced with a new one'],
    ])
    // Never the token itself.
    expect(JSON.stringify(sendAccountSecurityNotice.mock.calls)).not.toContain('"t"')
  })

  it('sends no notice when no token was issued', async () => {
    service.generateApiToken.mockRejectedValueOnce(new Error('limit reached'))

    await expect(resolver.generateApiToken(user, { name: 'CLI' })).rejects.toThrow('limit reached')
    expect(sendAccountSecurityNotice).not.toHaveBeenCalled()
  })
})
