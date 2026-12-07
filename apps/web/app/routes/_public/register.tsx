import React, { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { Form } from '@nestledjs/forms'
import { FormFieldClass } from '@nestledjs/forms-core'
import { AuthLayout, TurnstileWidget, turnstileSiteKey } from '@nestled-template/web'
import { AuthStatus, RegisterInput, Register, SignupSettings } from '@nestled-template/shared/sdk'
import { DEFAULT_POST_LOGIN } from '../../session/return-url'
import { formTheme } from '@nestled-template/shared/styles'
import { clearActiveOrganizationForSessionChange } from '@nestled-template/shared/apollo'
import { EmailCodeForm } from '../../components/email-code-form'
import { useMutation, useQuery } from '@apollo/client/react'

// Renew the form token this long before it expires, so it is still valid when the API reads it.
const TOKEN_RENEWAL_MARGIN_SECONDS = 60

interface RegisterFormInput extends RegisterInput {
  organizationName: string
}

/**
 * The honeypot: a field people never see or fill (off-screen, out of the tab order, hidden from
 * assistive technology). A bot that fills every input fills it, and the API then answers exactly
 * as it does for a real signup without creating anything. Outside the form library on purpose, so
 * it is a plain DOM input any form-filler finds.
 */
function HoneypotField({
  value,
  onChange,
}: Readonly<{ value: string; onChange: (value: string) => void }>) {
  return (
    <div aria-hidden="true" style={{ position: 'absolute', left: '-10000px', top: 'auto' }}>
      <label htmlFor="register-leave-blank">Leave this field blank</label>
      <input
        id="register-leave-blank"
        name="leaveBlank"
        type="text"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        value={value}
        onChange={event => onChange(event.target.value)}
      />
    </div>
  )
}

/**
 * After a signup that needs verification: no session yet, the link and a 6-digit code are in the
 * inbox. Entering the code here does what the link does.
 */
function CheckYourEmail({ email }: Readonly<{ email: string }>) {
  const [verified, setVerified] = useState(false)
  if (verified) {
    return (
      <AuthLayout title="Email verified" subtitle="Your account is ready">
        <div className="space-y-6 text-center">
          <p className="text-sm text-zinc-400">Your email is verified. Sign in to get started.</p>
          <Link
            to="/login"
            className="text-sm font-semibold text-emerald-400 hover:text-emerald-300"
          >
            Sign in
          </Link>
        </div>
      </AuthLayout>
    )
  }
  return (
    <AuthLayout title="Check your email" subtitle="One more step to finish creating your account">
      <div className="space-y-6 text-center">
        <p className="text-sm text-zinc-400">
          We sent a verification link and a code to <span className="font-semibold">{email}</span>.
          Open the link, or enter the code below, to activate your account.
        </p>
        <EmailCodeForm mode="signed-out" email={email} onVerified={() => setVerified(true)} />
        <p className="text-sm text-zinc-400">
          Didn't get it?{' '}
          <Link
            to="/resend-verification"
            className="font-semibold text-emerald-400 hover:text-emerald-300"
          >
            Send it again
          </Link>
        </p>
        <Link to="/login" className="text-sm font-semibold text-emerald-400 hover:text-emerald-300">
          Back to sign in
        </Link>
      </div>
    </AuthLayout>
  )
}

/** PUBLIC_SIGNUP_ENABLED=false: accounts come from invitations only. */
function SignupClosed() {
  return (
    <AuthLayout title="Signup is by invitation" subtitle="New accounts need an invitation">
      <div className="space-y-6 text-center">
        <p className="text-sm text-zinc-400">
          Ask a member of your organization to invite you. The invitation email has a link to create
          your account.
        </p>
        <Link to="/login" className="text-sm font-semibold text-emerald-400 hover:text-emerald-300">
          Already have an account? Log in
        </Link>
      </div>
    </AuthLayout>
  )
}

export default function RegisterPage() {
  const [formError, setFormError] = useState<string | null>(null)
  const [verificationSentTo, setVerificationSentTo] = useState<string | null>(null)
  const [leaveBlank, setLeaveBlank] = useState('')
  // A fresh signed form timestamp for every visit: the API refuses a submission sooner than a
  // person could fill the form, or long after it was opened.
  const { data: settingsData, refetch: refetchSettings } = useQuery(SignupSettings, {
    fetchPolicy: 'network-only',
  })
  const settings = settingsData?.signupSettings
  // When this browser received the current form token: its age is measured locally, so a clock
  // difference with the server does not matter.
  const tokenReceivedAt = useRef(0)
  useEffect(() => {
    tokenReceivedAt.current = Date.now()
  }, [settings?.formToken])
  const [preparing, setPreparing] = useState(false)
  const [captchaToken, setCaptchaToken] = useState<string | undefined>()
  // Bumping this remounts the widget for a fresh challenge. A Turnstile token is single-use, so
  // every failed attempt — including the common "email already in use" — burns it, and without a
  // reset the retry would fail the captcha instead of showing the real error.
  const [captchaKey, setCaptchaKey] = useState(0)
  // Throw on a GraphQL error so the catch below sees it (also the client default; kept explicit).
  const [registerMutation, { loading: registering }] = useMutation(Register, {
    errorPolicy: 'none',
  })
  const loading = registering || preparing
  const captchaRequired = Boolean(turnstileSiteKey())

  function failRegistration(message: string) {
    setFormError(message)
    setCaptchaToken(undefined)
    setCaptchaKey(key => key + 1)
  }

  /**
   * A form token the API will accept now: renewed when it is missing or about to expire (the page
   * was open a long time, or the settings request failed), then held until it is old enough. A
   * token the API would refuse would otherwise get the normal "check your email" answer with no
   * account behind it. Null when no token can be had.
   */
  async function acceptableFormToken(): Promise<string | null | undefined> {
    let token = settings?.formToken
    let minSeconds = settings?.formMinSeconds ?? 0
    const maxAgeSeconds = settings?.formMaxAgeSeconds
    const age = () => (Date.now() - tokenReceivedAt.current) / 1000
    const expiring = maxAgeSeconds != null && age() > maxAgeSeconds - TOKEN_RENEWAL_MARGIN_SECONDS
    if (!token || expiring) {
      const { data } = await refetchSettings()
      token = data?.signupSettings?.formToken
      minSeconds = data?.signupSettings?.formMinSeconds ?? minSeconds
      tokenReceivedAt.current = Date.now()
      if (!token) return data?.signupSettings?.publicSignupEnabled === false ? undefined : null
    }
    const waitMs = Math.ceil((minSeconds - age()) * 1000)
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))
    return token
  }

  async function processRegister(input: RegisterFormInput) {
    setFormError(null)

    if (captchaRequired && !captchaToken) {
      setFormError('Please complete the verification challenge below.')
      return
    }

    setPreparing(true)
    try {
      let formToken: string | null | undefined
      try {
        formToken = await acceptableFormToken()
      } catch {
        formToken = null
      }
      if (formToken === null) {
        failRegistration('We could not reach the server. Please try again.')
        return
      }

      // Extract organization name from input
      const { organizationName, ...registerInput } = input

      const { data } = await registerMutation({
        variables: {
          input: {
            ...registerInput,
            organizationName, // Created when the account verifies its email
            captchaToken,
            formToken,
            leaveBlank: leaveBlank || undefined,
          },
        },
      })

      const result = data?.register
      // SIGNED_IN without a token is the API's answer to a submission its form checks silently
      // refused (the honeypot filled, or the form token missing or out of date) when verification
      // is not required. No account exists to sign in to, so it gets the same neutral "check your
      // email" screen a signup that needs verification gets, never an error.
      const silentlyRefused = result?.status === AuthStatus.SignedIn && !result.token
      if (result?.status === AuthStatus.VerificationRequired || silentlyRefused) {
        setVerificationSentTo(result.email ?? registerInput.email)
        return
      }
      if (result?.token) {
        // The new account is signed in: forget an organization stored for a previous user, so its
        // requests never carry another user's `x-organization-id`, and go to the dashboard in a new
        // document, so nothing cached for a previous user is left (see login.tsx `signedIn`).
        clearActiveOrganizationForSessionChange()
        globalThis.location.assign(DEFAULT_POST_LOGIN)
      } else {
        failRegistration('Unable to register. Please try again.')
      }
    } catch (error) {
      failRegistration((error as Error)?.message || 'Something went wrong')
    } finally {
      setPreparing(false)
    }
  }

  if (settings?.publicSignupEnabled === false) return <SignupClosed />
  if (verificationSentTo) return <CheckYourEmail email={verificationSentTo} />

  const fields = [
    FormFieldClass.text('firstName', { label: 'First Name', required: true }),
    FormFieldClass.text('lastName', { label: 'Last Name', required: true }),
    FormFieldClass.text('organizationName', {
      label: 'Organization Name',
      required: true,
      placeholder: 'Acme Inc.',
      helpText: 'You can invite team members after signing up',
    }),
    FormFieldClass.email('email', { label: 'Email', required: true }),
    FormFieldClass.password('password', {
      label: 'Password',
      required: true,
      helpText: 'Must be at least 8 characters',
    }),
    FormFieldClass.button('submit', {
      fullWidth: true,
      text: loading ? 'Creating Account...' : 'Create Account',
      type: 'submit',
      disabled: loading,
    }),
  ]

  return (
    <AuthLayout
      title="Create your account"
      subtitle="Get started with your organization in minutes"
    >
      <div className="space-y-6">
        <p className="text-center text-sm text-zinc-400">
          Already have an account?{' '}
          <Link to="/login" className="font-semibold text-emerald-400 hover:text-emerald-300">
            Log in
          </Link>
        </p>
        {formError && (
          <div className="text-center text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg p-3 text-sm">
            {formError}
          </div>
        )}
        <Form id="register-form" theme={formTheme} fields={fields} submit={processRegister} />
        <HoneypotField value={leaveBlank} onChange={setLeaveBlank} />
        <TurnstileWidget key={captchaKey} onToken={setCaptchaToken} />
        <p className="text-xs text-center text-zinc-500">
          By creating an account, you agree to our{' '}
          <Link to="/terms" className="text-emerald-400 hover:text-emerald-300">
            Terms of Service
          </Link>{' '}
          and{' '}
          <Link to="/privacy" className="text-emerald-400 hover:text-emerald-300">
            Privacy Policy
          </Link>
        </p>
      </div>
    </AuthLayout>
  )
}
