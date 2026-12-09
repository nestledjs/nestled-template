import { describe, expect, it } from 'vitest'
import { CombinedGraphQLErrors } from '@apollo/client'
import {
  isAccountPausedUnusedError,
  isEmailNotVerifiedError,
  isTwoFactorAttemptsExceededError,
} from '../app/signup-settings'
import {
  ACCOUNT_PAUSED_UNUSED_MESSAGE,
  EMAIL_NOT_VERIFIED_MESSAGE,
} from '../app/routes/_public/login'

function graphQLError(code: string) {
  return new CombinedGraphQLErrors({
    errors: [{ message: 'refused', extensions: { code } }],
  } as never)
}

describe('isEmailNotVerifiedError', () => {
  it('recognises the API refusing an unverified account', () => {
    expect(isEmailNotVerifiedError(graphQLError('EMAIL_NOT_VERIFIED'))).toBe(true)
  })

  it('is false for other refusals and plain errors', () => {
    expect(isEmailNotVerifiedError(graphQLError('UNAUTHENTICATED'))).toBe(false)
    expect(isEmailNotVerifiedError(new Error('EMAIL_NOT_VERIFIED'))).toBe(false)
    expect(isEmailNotVerifiedError(null)).toBe(false)
  })

  it('pairs with a login message that tells the user where the link is', () => {
    expect(EMAIL_NOT_VERIFIED_MESSAGE).toMatch(/verify your email/i)
  })
})

describe('isAccountPausedUnusedError', () => {
  it('recognises the API refusing a sweep-paused account, and nothing else', () => {
    expect(isAccountPausedUnusedError(graphQLError('ACCOUNT_PAUSED_UNUSED'))).toBe(true)
    expect(isAccountPausedUnusedError(graphQLError('EMAIL_NOT_VERIFIED'))).toBe(false)
    expect(isAccountPausedUnusedError(new Error('ACCOUNT_PAUSED_UNUSED'))).toBe(false)
  })

  it('pairs with a login message that asks for the code, never "contact support"', () => {
    expect(ACCOUNT_PAUSED_UNUSED_MESSAGE).toMatch(/paused this unused account/i)
    expect(ACCOUNT_PAUSED_UNUSED_MESSAGE).toMatch(/code/)
    expect(ACCOUNT_PAUSED_UNUSED_MESSAGE).not.toMatch(/support|disabled/i)
  })
})

describe('isTwoFactorAttemptsExceededError', () => {
  it('recognizes the code of a pending sign-in that used up its attempts', () => {
    expect(isTwoFactorAttemptsExceededError(graphQLError('TWO_FACTOR_ATTEMPTS_EXCEEDED'))).toBe(
      true,
    )
  })

  it('is not fooled by another code, or by the words in a message', () => {
    expect(isTwoFactorAttemptsExceededError(graphQLError('BAD_REQUEST'))).toBe(false)
    expect(isTwoFactorAttemptsExceededError(new Error('TWO_FACTOR_ATTEMPTS_EXCEEDED'))).toBe(false)
    expect(isTwoFactorAttemptsExceededError(undefined)).toBe(false)
  })
})
