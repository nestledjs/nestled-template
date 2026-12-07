import { ForbiddenException, type ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants'
import { lastValueFrom, of } from 'rxjs'
import {
  isAwaitingEmailVerification,
  REQUIRE_VERIFIED_EMAIL_KEY,
  RequireVerifiedEmail,
  RequireVerifiedEmailInterceptor,
  verifiedEmailRefusal,
} from './require-verified-email'

function httpContext(user: object | undefined): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext
}

function interceptor(enabled: boolean | undefined) {
  return new RequireVerifiedEmailInterceptor({
    get: (key: string) =>
      key === 'signupProtection.verifyBeforeSensitiveActions' ? enabled : undefined,
  } as never)
}

const unverified = { id: 'u', accountVerifiedAt: null }
const verified = { id: 'u', accountVerifiedAt: new Date() }

describe('RequireVerifiedEmail', () => {
  it('marks the handler and attaches the interceptor', () => {
    class Resolver {
      @RequireVerifiedEmail()
      invite() {
        return true
      }
    }
    const handler = Resolver.prototype.invite
    expect(new Reflector().get(REQUIRE_VERIFIED_EMAIL_KEY, handler)).toBe(true)
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, handler)).toEqual([
      RequireVerifiedEmailInterceptor,
    ])
  })

  it('refuses an unverified account with EMAIL_VERIFICATION_REQUIRED_FOR_ACTION when on', () => {
    const next = { handle: jest.fn(() => of('ran')) }
    let thrown: unknown
    try {
      interceptor(true).intercept(httpContext(unverified), next)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ForbiddenException)
    expect((thrown as ForbiddenException).getResponse()).toMatchObject({
      statusCode: 403,
      code: 'EMAIL_VERIFICATION_REQUIRED_FOR_ACTION',
    })
    expect(next.handle).not.toHaveBeenCalled()
  })

  it.each([
    ['the switch is off', false, unverified],
    ['the switch is unset (the default)', undefined, unverified],
    ['the account is verified', true, verified],
    ['an admin is emulating the account', true, { ...unverified, isEmulating: true }],
    ['there is no user (the auth guard decides)', true, undefined],
    ['the row predates the column', true, { id: 'u' }],
  ])('lets the operation run when %s', async (_case, enabled, user) => {
    const next = { handle: jest.fn(() => of('ran')) }
    await expect(
      lastValueFrom(interceptor(enabled).intercept(httpContext(user), next)),
    ).resolves.toBe('ran')
  })

  it('reads the user off a GraphQL request', () => {
    const context = {
      getType: () => 'graphql',
      getArgs: () => [{}, {}, { req: { user: unverified } }, {}],
      getArgByIndex: (index: number) => [{}, {}, { req: { user: unverified } }, {}][index],
      getClass: () => Object,
      getHandler: () => () => undefined,
    } as unknown as ExecutionContext
    expect(() => interceptor(true).intercept(context, { handle: () => of(null) })).toThrow(
      ForbiddenException,
    )
  })

  it('exposes the same rule for code that is not a resolver', () => {
    expect(verifiedEmailRefusal(true, unverified)).toBeInstanceOf(ForbiddenException)
    expect(verifiedEmailRefusal(false, unverified)).toBeNull()
    expect(isAwaitingEmailVerification(null)).toBe(false)
  })
})
