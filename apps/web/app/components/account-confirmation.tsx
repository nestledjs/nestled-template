import React, { useId, useState } from 'react'
import { useMutation } from '@apollo/client/react'
import { RequestAccountConfirmationCode } from '@nestled-template/shared/sdk'
import { codeDigits } from './email-code-form'

/** What the user typed to confirm a sensitive account change. */
export type AccountConfirmationValue = { currentPassword: string; emailCode: string }

export const EMPTY_ACCOUNT_CONFIRMATION: AccountConfirmationValue = {
  currentPassword: '',
  emailCode: '',
}

/**
 * Whether the account confirms with a mailed code instead of a password: only when the API says
 * it has no password (it signs in through a provider). Unknown counts as "has a password".
 */
export function confirmsByEmailCode(hasPassword: boolean | null | undefined): boolean {
  return hasPassword === false
}

/** Whether enough was typed to send the change. */
export function isAccountConfirmationComplete(
  hasPassword: boolean | null | undefined,
  value: AccountConfirmationValue,
): boolean {
  return confirmsByEmailCode(hasPassword)
    ? value.emailCode.length === 6
    : value.currentPassword.length > 0
}

/** The confirmation fields of changeEmail's and enable2FA's input. */
export function accountConfirmationInput(
  hasPassword: boolean | null | undefined,
  value: AccountConfirmationValue,
): { currentPassword?: string; emailCode?: string } {
  return confirmsByEmailCode(hasPassword)
    ? { emailCode: value.emailCode }
    : { currentPassword: value.currentPassword }
}

type AccountConfirmationFieldsProps = Readonly<{
  hasPassword: boolean | null | undefined
  value: AccountConfirmationValue
  onChange: (value: AccountConfirmationValue) => void
  /** What the password confirms, e.g. "to change your email address". */
  purpose: string
}>

const INPUT_CLASS =
  'w-full px-4 py-2 rounded-lg border border-zinc-300 dark:border-white/10 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:border-transparent'

/**
 * The "confirm it's you" step of a sensitive account change. An account with a password types it;
 * an account without one asks for a 6-digit code, mailed to its current address, and types that.
 */
export function AccountConfirmationFields({
  hasPassword,
  value,
  onChange,
  purpose,
}: AccountConfirmationFieldsProps) {
  const id = useId()
  const [requestCode, { loading }] = useMutation(RequestAccountConfirmationCode, {
    errorPolicy: 'none',
  })
  const [notice, setNotice] = useState<{ type: 'sent' | 'error'; text: string } | null>(null)

  if (!confirmsByEmailCode(hasPassword)) {
    return (
      <div>
        <label
          htmlFor={`${id}-password`}
          className="block text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-2"
        >
          Current password, {purpose}
        </label>
        <input
          id={`${id}-password`}
          type="password"
          autoComplete="current-password"
          value={value.currentPassword}
          onChange={event => onChange({ ...value, currentPassword: event.target.value })}
          placeholder="Your password"
          className={INPUT_CLASS}
        />
      </div>
    )
  }

  async function handleRequestCode() {
    setNotice(null)
    try {
      await requestCode()
      setNotice({ type: 'sent', text: 'We emailed a 6-digit code to your current address.' })
    } catch (error) {
      setNotice({
        type: 'error',
        text: (error as Error)?.message || 'The code could not be sent. Please try again.',
      })
    }
  }

  return (
    <div className="space-y-2">
      <label
        htmlFor={`${id}-code`}
        className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
      >
        Confirmation code, {purpose}
      </label>
      <p className="text-xs text-zinc-600 dark:text-zinc-400">
        This account has no password, so we confirm it is you with a code sent to your current email
        address.
      </p>
      <div className="flex gap-3">
        <input
          id={`${id}-code`}
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000000"
          value={value.emailCode}
          onChange={event => onChange({ ...value, emailCode: codeDigits(event.target.value) })}
          className={`${INPUT_CLASS} text-center font-mono tracking-widest`}
        />
        <button
          type="button"
          onClick={handleRequestCode}
          disabled={loading}
          className="shrink-0 px-4 py-2 bg-zinc-200 dark:bg-zinc-700 hover:bg-zinc-300 dark:hover:bg-zinc-600 disabled:opacity-50 text-zinc-900 dark:text-white rounded-lg text-sm font-medium transition-colors"
        >
          {loading ? 'Sending…' : 'Email me a code'}
        </button>
      </div>
      {notice && (
        <p
          role={notice.type === 'error' ? 'alert' : 'status'}
          className={
            notice.type === 'error'
              ? 'text-sm text-rose-600 dark:text-rose-400'
              : 'text-sm text-emerald-600 dark:text-emerald-400'
          }
        >
          {notice.text}
        </p>
      )}
    </div>
  )
}
