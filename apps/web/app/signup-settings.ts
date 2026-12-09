import { CombinedGraphQLErrors } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { SignupSettings } from '@nestled-template/shared/sdk'

/**
 * Whether to offer the signup page (PUBLIC_SIGNUP_ENABLED on the API). Shown until the API says
 * otherwise, so an outage or a slow answer never hides it; the API refuses a closed signup anyway.
 */
export function usePublicSignupEnabled(): boolean {
  const { data } = useQuery(SignupSettings)
  return data?.signupSettings?.publicSignupEnabled !== false
}

/**
 * The API refused a correct sign-in because the unused-account sweep paused the account
 * (ACCOUNT_PAUSED_UNUSED). It has just emailed a keep-account link and code.
 */
export function isAccountPausedUnusedError(error: unknown): boolean {
  return (
    CombinedGraphQLErrors.is(error) &&
    error.errors.some(({ extensions }) => extensions?.code === 'ACCOUNT_PAUSED_UNUSED')
  )
}

/** The API refused a sign-in because the account has not verified its email (EMAIL_NOT_VERIFIED). */
export function isEmailNotVerifiedError(error: unknown): boolean {
  return (
    CombinedGraphQLErrors.is(error) &&
    error.errors.some(({ extensions }) => extensions?.code === 'EMAIL_NOT_VERIFIED')
  )
}

/**
 * The API voided a pending two-factor sign-in after too many wrong codes
 * (TWO_FACTOR_ATTEMPTS_EXCEEDED): the sign-in starts again from the first step.
 */
export function isTwoFactorAttemptsExceededError(error: unknown): boolean {
  return (
    CombinedGraphQLErrors.is(error) &&
    error.errors.some(({ extensions }) => extensions?.code === 'TWO_FACTOR_ATTEMPTS_EXCEEDED')
  )
}
