import { registerEnumType } from '@nestjs/graphql'

/** What an auth mutation (register, login) did. */
export enum AuthStatus {
  /** A session was issued: the response carries a token, and the cookie is set. */
  SIGNED_IN = 'SIGNED_IN',
  /** The password was right; the second factor is next (complete2FALogin with the temp token). */
  TWO_FACTOR_REQUIRED = 'TWO_FACTOR_REQUIRED',
  /** The account exists but has no session until its email is verified: "check your email". */
  VERIFICATION_REQUIRED = 'VERIFICATION_REQUIRED',
}

registerEnumType(AuthStatus, {
  name: 'AuthStatus',
  description:
    'What an auth mutation did: signed in, needs the second factor, or needs email verification',
})
