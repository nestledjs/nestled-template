import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import {
  CheckCircleIcon,
  XCircleIcon,
  ArrowPathIcon,
  EnvelopeIcon,
  BuildingOfficeIcon,
  UserIcon,
} from '@heroicons/react/24/outline'
import {
  GetInvitationDetails,
  AcceptOrganizationInvitation,
  AuthStatus,
  Login,
  RegisterWithInvitation,
} from '@nestled-template/shared/sdk'
import { EmailCodeForm } from '../components/email-code-form'
import { TWO_FACTOR_INVITATION } from '../session/sign-in-notice'
import { LEAVING_GRACE_MS } from '../session/session-user-guard'
import { useGlobalCtx } from '@nestled-template/web'
import { Form } from '@nestledjs/forms'
import { FormFieldClass } from '@nestledjs/forms-core'
import { formTheme } from '@nestled-template/shared/styles'
import {
  clearActiveOrganizationForSessionChange,
  isLeavingForSessionChange,
  storeActiveOrganizationId,
} from '@nestled-template/shared/apollo'
import { useQuery, useMutation } from '@apollo/client/react'

type Tab = 'login' | 'signup'

type SignupInput = {
  firstName: string
  lastName: string
  email?: string
  password: string
}

export function buildRegisterWithInvitationInput(
  invitationToken: string,
  invitationEmail: string,
  input: SignupInput,
) {
  return {
    invitationToken,
    email: invitationEmail.trim().toLowerCase(),
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    password: input.password,
  }
}

function extractValidationMessages(value: unknown): string[] {
  if (!value || typeof value !== 'object') return []

  const maybeError = value as {
    extensions?: { originalError?: { message?: string | string[] } }
    graphQLErrors?: Array<{ extensions?: { originalError?: { message?: string | string[] } } }>
    errors?: Array<{ extensions?: { originalError?: { message?: string | string[] } } }>
  }
  const directMessage = maybeError.extensions?.originalError?.message
  if (Array.isArray(directMessage)) return directMessage
  if (typeof directMessage === 'string') return [directMessage]

  const graphQLErrors = maybeError.graphQLErrors ?? maybeError.errors ?? []

  return graphQLErrors.flatMap(error => {
    const message = error.extensions?.originalError?.message
    if (Array.isArray(message)) return message
    if (typeof message === 'string') return [message]
    return []
  })
}

export function getInvitationErrorMessage(error: unknown, fallback: string): string {
  const validationMessages = extractValidationMessages(error)
  if (validationMessages.length > 0) return capitalizeSentence(validationMessages.join(' '))
  if (error instanceof Error && error.message) return error.message
  return fallback
}

function capitalizeSentence(message: string): string {
  const trimmed = message.trim()
  if (!trimmed) return message
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`
}

/**
 * Where a session started on this page goes on: in a new document, so nothing cached for a previous
 * user is left (see login.tsx `signedIn`). An invitation accepted by a user who was already signed in
 * starts no session, and stays a client navigation.
 */
function loadMembersArea() {
  clearActiveOrganizationForSessionChange()
  globalThis.location.replace('/members')
}

// Set once a log-in here has asked for a new document; see `loadInvitationForNewSession`.
let sessionLoadTimer: ReturnType<typeof setTimeout> | undefined

/** For specs: forget the document load a log-in asked for, as a new document does. */
export function __resetInvitationSessionLoad(): void {
  clearTimeout(sessionLoadTimer)
  sessionLoadTimer = undefined
}

/** Whether `target` is the current address, or differs from it only in its fragment. */
function isCurrentDocument(target: string): boolean {
  const current = new URL(globalThis.location.href)
  const next = new URL(target, current)
  current.hash = ''
  next.hash = ''
  return next.href === current.href
}

/**
 * Where a log-in on this page goes on: this same invitation, in a new document, which accepts it as
 * the user now signed in (the automatic acceptance below). This document does not accept it: it was
 * rendered for whoever was here before, and a single-use invitation accepted here and again by the
 * new document fails the second time. From here on this document accepts nothing
 * (`isLeavingForSessionChange`). A log-in answered after the user moved on loads where they are now.
 *
 * A target that is this document's own address, or differs from it only in its fragment, is a
 * reload: replacing it would only scroll, and this document would stay, sending no organization.
 * If no new document has replaced this one after `LEAVING_GRACE_MS` (the user stopped the load), it
 * is loaded again, once, so the page never stays on its "Logging in…" state.
 */
function loadInvitationForNewSession(invitationPath: string | null) {
  clearActiveOrganizationForSessionChange()
  const target = invitationPath ?? globalThis.location.href
  if (isCurrentDocument(target)) globalThis.location.reload()
  else globalThis.location.replace(target)
  sessionLoadTimer ??= setTimeout(() => globalThis.location.reload(), LEAVING_GRACE_MS)
}

export default function AcceptInvitation() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { user } = useGlobalCtx()
  const [activeTab, setActiveTab] = useState<Tab>('signup')
  const [formError, setFormError] = useState<string | null>(null)
  const [isProcessing, setIsProcessing] = useState(false)
  // REQUIRE_EMAIL_VERIFICATION: the new account joined the organization but has no session until it
  // verifies its email (the invitation link does not prove the address).
  const [verifyEmailFor, setVerifyEmailFor] = useState<string | null>(null)
  const [invitedVerified, setInvitedVerified] = useState(false)

  const token = searchParams.get('token')

  // The invitation this page shows now, or null once it is gone: a log-in's answer that arrives
  // after the user left, or moved to another invitation link, is not acted on for this one.
  const shownTokenRef = useRef<string | null>(token)
  useEffect(() => {
    shownTokenRef.current = token
    return () => {
      shownTokenRef.current = null
    }
  }, [token])

  // Fetch invitation details
  const {
    data: inviteData,
    loading: inviteLoading,
    error: inviteError,
  } = useQuery(GetInvitationDetails, {
    variables: { token: token || '' },
    skip: !token,
  })

  // Throw on a GraphQL error so the catch below sees it (also the client default; kept explicit).
  const [acceptInvitation] = useMutation(AcceptOrganizationInvitation, { errorPolicy: 'none' })
  const [login] = useMutation(Login, { errorPolicy: 'none' })
  const [registerWithInvitation] = useMutation(RegisterWithInvitation, { errorPolicy: 'none' })

  const invitationDetails = inviteData?.getInvitationDetails

  // A signed-in user's invitation is accepted automatically (the effect below). The accepting
  // screen shows from the first render that can start it until it fails, derived here rather than
  // set from the effect. The failure is recorded per token, so moving to another invitation link
  // in the same tab shows that invitation's own accepting state.
  const [failedToken, setFailedToken] = useState<string | null>(null)
  const autoAccepting = Boolean(user && token && invitationDetails) && failedToken !== token
  // The invitation this document has seen accepted. Only then does the page say so: while the
  // acceptance is pending, or the document is waiting for a new one after a log-in, it says it is
  // working on it.
  const [acceptedToken, setAcceptedToken] = useState<string | null>(null)

  // An invitation token is single-use, so it is accepted once per token however often the effect
  // below re-runs for it (React StrictMode replays effects, and a new `user` or `invitationDetails`
  // object re-runs it too). Each token's request is stored for the route's lifetime, and every run
  // for that token observes that one request, including a run after moving to another invitation
  // link and back while it is still pending. A failed attempt stays stored, so a re-run shows its
  // error rather than retrying in a loop.
  const acceptancesRef = useRef(new Map<string, Promise<unknown>>())

  // Settles in promise callbacks, which always run after the effect that starts it returns, so no
  // state is set synchronously inside that effect. A synchronous throw from the mutation still
  // lands in the catch: starting it inside `.then` turns it into a rejection. A run that a newer
  // one has superseded (the effect re-ran, for the same invitation or for another invitation link)
  // settles without touching state or navigating, so a late result can't overwrite the current
  // run's, and the current run still sees the shared request through to its redirect. The
  // redirect is delayed, so its timer checks `isCurrent()` again when it fires and is cleared when
  // the run is superseded: a run that has moved on (to another invitation link, away from the
  // route, or to an effect re-run after acceptance) never navigates, and only one run redirects.
  const acceptInvitationAsync = useCallback(
    (
      isCurrent: () => boolean,
      onRedirectScheduled: (timer: ReturnType<typeof setTimeout>) => void,
    ) => {
      if (!token) return Promise.resolve()

      let acceptance = acceptancesRef.current.get(token)
      if (!acceptance) {
        acceptance = Promise.resolve().then(() =>
          acceptInvitation({
            variables: {
              input: { token },
            },
          }),
        )
        acceptancesRef.current.set(token, acceptance)
      }

      return acceptance
        .then(() => {
          if (!isCurrent()) return
          setAcceptedToken(token)
          // Redirect to members area
          onRedirectScheduled(
            setTimeout(() => {
              if (!isCurrent()) return
              navigate('/members', { replace: true })
            }, 1500),
          )
        })
        .catch(error => {
          if (!isCurrent()) return
          setFormError(
            getInvitationErrorMessage(error, 'Failed to accept invitation. Please try again.'),
          )
          setFailedToken(token)
        })
    },
    [acceptInvitation, navigate, token],
  )

  // If user is already logged in, accept the invitation automatically
  useEffect(() => {
    if (!(user && token && invitationDetails)) return
    // A log-in on this page is loading a new document, which accepts it (`handleLogin`).
    if (isLeavingForSessionChange()) return
    let current = true
    let redirectTimer: ReturnType<typeof setTimeout> | undefined
    void acceptInvitationAsync(
      () => current,
      timer => {
        redirectTimer = timer
      },
    )
    return () => {
      current = false
      clearTimeout(redirectTimer)
    }
  }, [acceptInvitationAsync, invitationDetails, token, user])

  async function handleLogin(input: { email: string; password: string; remember?: boolean }) {
    if (!token) return

    setFormError(null)
    setIsProcessing(true)

    try {
      const { data } = await login({
        variables: { input },
      })
      const stillShown = shownTokenRef.current === token

      if (data?.login?.user?.id && !data.login.requires2FA) {
        // A new session: the invitation is accepted in a new document, never in this one.
        loadInvitationForNewSession(
          stillShown ? `/accept-invitation?token=${encodeURIComponent(token)}` : null,
        )
        return
      }

      // The user left, or this page shows another invitation now: nothing more to do for this one.
      if (!stillShown) return

      if (data?.login?.requires2FA) {
        // No session yet: the second factor is asked for on the login page, which comes back here
        // signed in. It sends a signed-in visitor straight on, so a second account cannot go there.
        setIsProcessing(false)
        if (user) {
          setFormError(
            'This account uses two-factor authentication. Sign out first, then open the invitation link again.',
          )
          return
        }
        const invitation = `/accept-invitation?token=${encodeURIComponent(token)}`
        // nestled-session-allow: the user is signing in, and the second factor is collected there
        void navigate(`/login?return_url=${encodeURIComponent(invitation)}`, {
          state: TWO_FACTOR_INVITATION,
        })
        return
      }

      setFormError('Invalid email or password')
      setIsProcessing(false)
    } catch (error) {
      if (shownTokenRef.current !== token) return
      setFormError(getInvitationErrorMessage(error, 'Failed to login. Please try again.'))
      setIsProcessing(false)
    }
  }

  async function handleSignup(input: SignupInput) {
    if (!token || !invitationDetails) return

    setFormError(null)
    setIsProcessing(true)

    try {
      const result = await registerWithInvitation({
        variables: {
          input: buildRegisterWithInvitationInput(token, invitationDetails.email, input),
        },
      })
      const registered = result.data?.registerWithInvitation
      if (registered?.status === AuthStatus.VerificationRequired) {
        setVerifyEmailFor(registered.email ?? invitationDetails.email)
        setIsProcessing(false)
      } else if (registered?.user?.id) {
        // The new account is signed in: forget an organization stored for a previous user.
        storeActiveOrganizationId(null)
        // Registration successful, redirect to members area
        setTimeout(loadMembersArea, 1500)
      } else {
        setFormError('Failed to create account')
        setIsProcessing(false)
      }
    } catch (error) {
      setFormError(getInvitationErrorMessage(error, 'Failed to create account. Please try again.'))
      setIsProcessing(false)
    }
  }

  if (verifyEmailFor) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
        <div className="w-full max-w-md space-y-6 rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 text-center shadow-xl">
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
            {invitedVerified ? 'Email verified' : 'Check your email'}
          </h1>
          {invitedVerified ? (
            <a href="/login" className="font-semibold text-emerald-600 hover:text-emerald-500">
              Sign in
            </a>
          ) : (
            <>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Your account is created. We sent a verification link and a code to{' '}
                <span className="font-semibold">{verifyEmailFor}</span>: open the link, or enter the
                code below, then sign in.
              </p>
              <EmailCodeForm
                mode="signed-out"
                email={verifyEmailFor}
                onVerified={() => setInvitedVerified(true)}
              />
            </>
          )}
        </div>
      </div>
    )
  }

  // Show loading state
  if (!token) {
    return (
      <InvitationErrorState
        title="Invalid Invitation"
        message="No invitation token provided. Please check your invitation link."
      />
    )
  }

  if (inviteLoading) {
    return <InvitationLoadingState />
  }

  if (inviteError || !invitationDetails) {
    return (
      <InvitationErrorState
        title="Invitation Not Found"
        message={inviteError?.message || 'This invitation link is invalid or has expired.'}
      />
    )
  }

  // Signed in: joined once the acceptance succeeded here, and working on it until then.
  if (user && acceptedToken === token) {
    return <InvitationAcceptedState organizationName={invitationDetails.organizationName} />
  }
  if (user && (isProcessing || autoAccepting)) {
    return <InvitationAcceptingState organizationName={invitationDetails.organizationName} />
  }

  const loginFields = [
    FormFieldClass.email('email', {
      label: 'Email Address',
      required: true,
      defaultValue: invitationDetails.email,
    }),
    FormFieldClass.password('password', {
      label: 'Password',
      required: true,
      validate: (value: unknown) =>
        typeof value === 'string' && value.length >= 8
          ? true
          : 'Password must be at least 8 characters',
    }),
    FormFieldClass.button('submit', {
      text: isProcessing ? 'Logging in...' : 'Login & Accept Invitation',
      type: 'submit',
      fullWidth: true,
      disabled: isProcessing,
    }),
  ]

  const signupFields = [
    FormFieldClass.email('email', {
      label: 'Email Address',
      required: true,
      defaultValue: invitationDetails.email,
      disabled: true,
    }),
    FormFieldClass.text('firstName', {
      label: 'First Name',
      required: true,
    }),
    FormFieldClass.text('lastName', {
      label: 'Last Name',
      required: true,
    }),
    FormFieldClass.password('password', {
      label: 'Password',
      required: true,
    }),
    FormFieldClass.button('submit', {
      text: isProcessing ? 'Creating Account...' : 'Sign Up & Accept Invitation',
      type: 'submit',
      fullWidth: true,
      disabled: isProcessing,
    }),
  ]

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        {/* Invitation Header */}
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl mb-6">
          <div className="text-center mb-6">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-500/10 mb-4">
              <EnvelopeIcon className="h-8 w-8 text-emerald-600 dark:text-emerald-400" />
            </div>
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">
              You're Invited!
            </h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              {invitationDetails.inviterName} has invited you to join
            </p>
          </div>

          {/* Organization Info */}
          <div className="space-y-3">
            <div className="flex items-center gap-3 p-3 rounded-lg bg-zinc-50 dark:bg-white/5">
              <BuildingOfficeIcon className="h-5 w-5 text-zinc-400" />
              <div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">Organization</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                  {invitationDetails.organizationName}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3 p-3 rounded-lg bg-zinc-50 dark:bg-white/5">
              <UserIcon className="h-5 w-5 text-zinc-400" />
              <div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">Your Role</p>
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                  {invitationDetails.roleName}
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Login/Signup Tabs */}
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl">
          {/* Tab Headers */}
          <div className="flex gap-2 mb-6">
            <button
              onClick={() => setActiveTab('signup')}
              className={`flex-1 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === 'signup'
                  ? 'bg-emerald-500 text-white'
                  : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'
              }`}
            >
              Sign Up
            </button>
            <button
              onClick={() => setActiveTab('login')}
              className={`flex-1 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === 'login'
                  ? 'bg-emerald-500 text-white'
                  : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'
              }`}
            >
              Login
            </button>
          </div>

          {formError && (
            <div className="mb-4 rounded-lg text-sm text-rose-300 bg-rose-500/10 border border-rose-500/20 p-3">
              {formError}
            </div>
          )}

          {/* Tab Content */}
          {activeTab === 'signup' && (
            <div>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mb-4">
                Create a new account to join {invitationDetails.organizationName}
              </p>
              <Form
                id="signup-form"
                theme={formTheme}
                fields={signupFields}
                submit={handleSignup}
              />
            </div>
          )}

          {activeTab === 'login' && (
            <div>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mb-4">
                Sign in with your existing account to accept this invitation
              </p>
              <Form id="login-form" theme={formTheme} fields={loginFields} submit={handleLogin} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// Helper Components

function InvitationLoadingState() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-sky-100 dark:bg-sky-500/10 mb-4">
              <ArrowPathIcon className="h-8 w-8 text-sky-600 dark:text-sky-400 animate-spin" />
            </div>
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">
              Loading Invitation
            </h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Please wait while we fetch your invitation details...
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function InvitationAcceptingState({ organizationName }: { readonly organizationName: string }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-sky-100 dark:bg-sky-500/10 mb-4">
              <ArrowPathIcon className="h-8 w-8 text-sky-600 dark:text-sky-400 animate-spin" />
            </div>
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">
              Accepting your invitation
            </h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Joining <strong>{organizationName}</strong>…
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function InvitationAcceptedState({ organizationName }: { readonly organizationName: string }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-500/10 mb-4">
              <CheckCircleIcon className="h-8 w-8 text-emerald-600 dark:text-emerald-400" />
            </div>
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">Welcome!</h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400 mb-2">
              You've successfully joined <strong>{organizationName}</strong>
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-500">
              Redirecting you to your dashboard...
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function InvitationErrorState({
  title,
  message,
}: {
  readonly title: string
  readonly message: string
}) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-zinc-50 to-zinc-100 dark:from-zinc-900 dark:to-zinc-950 p-4">
      <div className="w-full max-w-md">
        <div className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-white/5 p-8 backdrop-blur shadow-xl">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-rose-100 dark:bg-rose-500/10 mb-4">
              <XCircleIcon className="h-8 w-8 text-rose-600 dark:text-rose-400" />
            </div>
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white mb-2">{title}</h1>
            <p className="text-sm text-zinc-600 dark:text-zinc-400 mb-6">{message}</p>
            <a
              href="/"
              className="inline-block px-4 py-2 bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-white rounded-lg text-sm font-medium hover:bg-zinc-300 dark:hover:bg-zinc-700 transition-colors"
            >
              Go to Home
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
