import React, { useId, useState } from 'react'
import { useMutation } from '@apollo/client/react'
import { VerifyEmailCode, VerifyMyEmailCode } from '@nestled-template/shared/sdk'

const CODE_LENGTH = 6

/** The digits of what was typed or pasted, at most six ("482 913" and "482-913" both work). */
export function codeDigits(value: string): string {
  return value.replaceAll(/\D/g, '').slice(0, CODE_LENGTH)
}

type EmailCodeFormProps = Readonly<{
  /**
   * `signed-in`: the account is the session's (`verifyMyEmailCode`). `signed-out`: the account is
   * the one whose address is `email` (`verifyEmailCode`); with no `email`, the form asks for it.
   */
  mode: 'signed-in' | 'signed-out'
  email?: string
  onVerified: () => void
}>

/**
 * Entry for the 6-digit code every verification email carries alongside its link. Entering it does
 * exactly what the link does. The API's refusals are generic on purpose (never whether an address
 * has an account), and shown as they come.
 */
export function EmailCodeForm({ mode, email, onVerified }: EmailCodeFormProps) {
  const id = useId()
  const [code, setCode] = useState('')
  const [address, setAddress] = useState(email ?? '')
  const [error, setError] = useState<string | null>(null)
  const [verifyByAddress, byAddress] = useMutation(VerifyEmailCode, { errorPolicy: 'none' })
  const [verifyMine, mine] = useMutation(VerifyMyEmailCode, { errorPolicy: 'none' })
  const loading = byAddress.loading || mine.loading
  const askEmail = mode === 'signed-out' && !email

  async function handleSubmit(event: React.SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault()
    setError(null)
    try {
      if (mode === 'signed-in') {
        await verifyMine({ variables: { code } })
      } else {
        await verifyByAddress({ variables: { input: { email: address.trim(), code } } })
      }
      onVerified()
    } catch (error_) {
      setError((error_ as Error)?.message || 'That code did not work. Please try again.')
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 text-left" aria-label="Verify with a code">
      {askEmail && (
        <div>
          <label
            htmlFor={`${id}-email`}
            className="mb-1 block text-sm font-medium text-zinc-700 dark:text-zinc-300"
          >
            Email
          </label>
          <input
            id={`${id}-email`}
            type="email"
            autoComplete="email"
            required
            value={address}
            onChange={event => setAddress(event.target.value)}
            className="w-full rounded-lg border border-zinc-300 bg-white px-4 py-2 text-zinc-900 focus:outline-none focus:ring-2 focus:ring-emerald-300"
          />
        </div>
      )}
      <div>
        <label
          htmlFor={`${id}-code`}
          className="mb-1 block text-sm font-medium text-zinc-700 dark:text-zinc-300"
        >
          Or enter the 6-digit code from the email
        </label>
        <input
          id={`${id}-code`}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000000"
          value={code}
          onChange={event => setCode(codeDigits(event.target.value))}
          className="w-full rounded-lg border border-zinc-300 bg-white px-4 py-3 text-center font-mono text-2xl tracking-widest text-zinc-900 focus:outline-none focus:ring-2 focus:ring-emerald-300"
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={loading || code.length !== CODE_LENGTH || (askEmail && !address.trim())}
        className="w-full rounded-lg bg-emerald-500 px-4 py-3 font-medium text-zinc-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-emerald-300"
      >
        {loading ? 'Checking…' : 'Verify'}
      </button>
    </form>
  )
}
