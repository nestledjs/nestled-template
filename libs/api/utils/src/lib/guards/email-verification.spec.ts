import { ExecutionContext } from '@nestjs/common'
import { AllowUnverifiedEmail, allowsUnverifiedEmail } from './email-verification'

class Resolver {
  @AllowUnverifiedEmail()
  me() {
    return true
  }

  myOrganizations() {
    return true
  }
}

type Path = { key: string | number; prev?: Path }

function graphqlContext(handler: () => unknown, req: object | undefined, path?: Path) {
  const args = [{}, {}, req ? { req } : {}, path ? { path } : undefined]
  return {
    getType: () => 'graphql',
    getHandler: () => handler,
    getClass: () => Resolver,
    getArgs: () => args,
    getArgByIndex: (index: number) => args[index],
    switchToHttp: () => ({}),
    switchToRpc: () => ({}),
    switchToWs: () => ({}),
  } as unknown as ExecutionContext
}

function httpContext(handler: () => unknown) {
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => Resolver,
  } as unknown as ExecutionContext
}

const me = Resolver.prototype.me
const myOrganizations = Resolver.prototype.myOrganizations
// A nested field resolver (User.emails, say): no metadata of its own.
const nestedField = () => true

describe('allowsUnverifiedEmail', () => {
  it('follows the decorator on an HTTP handler', () => {
    expect(allowsUnverifiedEmail(httpContext(me))).toBe(true)
    expect(allowsUnverifiedEmail(httpContext(myOrganizations))).toBe(false)
  })

  it('is false for a context Nest did not build', () => {
    expect(allowsUnverifiedEmail({} as ExecutionContext)).toBe(false)
    expect(allowsUnverifiedEmail(undefined as unknown as ExecutionContext)).toBe(false)
  })

  it('opens the fields nested under an allowed root field, and only those', () => {
    const req = {}
    expect(allowsUnverifiedEmail(graphqlContext(me, req, { key: 'me' }))).toBe(true)

    const underMe = { key: 'emails', prev: { key: 'me' } }
    expect(allowsUnverifiedEmail(graphqlContext(nestedField, req, underMe))).toBe(true)

    const underOrganizations = { key: 'members', prev: { key: 0, prev: { key: 'orgs' } } }
    expect(allowsUnverifiedEmail(graphqlContext(nestedField, req, underOrganizations))).toBe(false)
  })

  it('refuses a root field without the decorator, whatever was allowed before', () => {
    const req = {}
    allowsUnverifiedEmail(graphqlContext(me, req, { key: 'me' }))
    expect(allowsUnverifiedEmail(graphqlContext(myOrganizations, req, { key: 'me2' }))).toBe(false)
    // The same response key cannot be borrowed by another root field.
    expect(allowsUnverifiedEmail(graphqlContext(myOrganizations, req, { key: 'me' }))).toBe(false)
  })

  it('does not carry an allowance to another request', () => {
    allowsUnverifiedEmail(graphqlContext(me, {}, { key: 'me' }))
    const underMe = { key: 'emails', prev: { key: 'me' } }
    expect(allowsUnverifiedEmail(graphqlContext(nestedField, {}, underMe))).toBe(false)
  })

  it('falls back to the declaration without GraphQL info or a request', () => {
    expect(allowsUnverifiedEmail(graphqlContext(me, undefined, { key: 'me' }))).toBe(true)
    expect(allowsUnverifiedEmail(graphqlContext(myOrganizations, {}, undefined))).toBe(false)
  })
})
