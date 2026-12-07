import { useState } from 'react'
import { useMutation } from '@apollo/client/react'
import { useRevalidator } from 'react-router'
import { ResendMyVerificationEmail } from '@nestled-template/shared/sdk'
import { EmailCodeForm } from './components/email-code-form'

/**
 * Shown over the page when the API refused an operation with
 * `EMAIL_VERIFICATION_REQUIRED_FOR_ACTION` (VERIFY_BEFORE_SENSITIVE_ACTIONS, or an app's own
 * `@RequireVerifiedEmail()`): the account works, but this action needs a verified email first.
 * Offers a new email and the code entry; once verified, the page's data loads again and the action
 * can simply be retried.
 */
export function VerifyEmailForAction({
  email,
  onClose,
}: Readonly<{ email?: string; onClose: () => void }>) {
  const revalidator = useRevalidator()
  const [message, setMessage] = useState<string | null>(null)
  const [resend, { loading }] = useMutation(ResendMyVerificationEmail, { errorPolicy: 'none' })

  async function handleResend() {
    setMessage(null)
    try {
      await resend()
      setMessage('A new email is on its way, with a link and a code.')
    } catch (error) {
      setMessage((error as Error)?.message || 'Unable to send the email. Please try again.')
    }
  }

  function handleVerified() {
    void revalidator.revalidate()
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/60 px-6">
      <dialog
        open
        aria-modal="true"
        aria-labelledby="verify-email-for-action-title"
        className="relative m-0 w-full max-w-md space-y-5 rounded-2xl border border-zinc-200 bg-white p-6 text-zinc-900 shadow-xl dark:border-white/10 dark:bg-zinc-900 dark:text-white"
      >
        <h2 id="verify-email-for-action-title" className="text-xl font-bold">
          Verify your email to do this
        </h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          Open the link we sent
          {email ? (
            <>
              {' '}
              to <span className="font-semibold">{email}</span>
            </>
          ) : null}
          , or enter the code from that email. Then try again.
        </p>
        <EmailCodeForm mode="signed-in" onVerified={handleVerified} />
        {message && <output className="block text-sm">{message}</output>}
        <div className="flex items-center justify-between text-sm">
          <button
            type="button"
            onClick={handleResend}
            disabled={loading}
            className="font-semibold text-emerald-600 hover:text-emerald-500 disabled:opacity-60 dark:text-emerald-400"
          >
            {loading ? 'Sending…' : 'Send a new email'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
          >
            Not now
          </button>
        </div>
      </dialog>
    </div>
  )
}
