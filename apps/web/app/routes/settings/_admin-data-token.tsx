import { useState } from 'react'
import type { SyntheticEvent } from 'react'
import { ShieldExclamationIcon } from '@heroicons/react/24/outline'
import {
  ListApiTokens,
  MintAdminDataToken,
  type MintAdminDataTokenMutation,
  type MintAdminDataTokenMutationVariables,
} from '@nestled-template/shared/sdk'
import { useMutation } from '@apollo/client/react'
import {
  AccountConfirmationFields,
  type AccountConfirmationValue,
  EMPTY_ACCOUNT_CONFIRMATION,
  accountConfirmationInput,
  isAccountConfirmationComplete,
} from '../../components/account-confirmation'
import { NewTokenDisplay } from './_mcp-shared'

export const ADMIN_DATA_TOKEN_MAX_DAYS = 90
export const ADMIN_DATA_TOKEN_DEFAULT_DAYS = 30

/**
 * Superadmin only (the API refuses anyone else): mint a token for the MCP admin data tools, which
 * read and, with write access, change any row of any model the generated CRUD exposes. The token
 * works only at the MCP endpoint and is shown once. The API asks the superadmin to confirm it is
 * them first: their password, or for an account with no password a mailed code.
 */
export function AdminDataTokenCard({
  hasPassword,
}: Readonly<{ hasPassword?: boolean | null }> = {}) {
  const [name, setName] = useState('')
  const [write, setWrite] = useState(false)
  const [days, setDays] = useState(ADMIN_DATA_TOKEN_DEFAULT_DAYS)
  const [confirmation, setConfirmation] = useState<AccountConfirmationValue>(
    EMPTY_ACCOUNT_CONFIRMATION,
  )
  const [error, setError] = useState<string | null>(null)
  const [minted, setMinted] = useState<{ token: string; name: string } | null>(null)

  const [mintAdminDataToken, { loading }] = useMutation<
    MintAdminDataTokenMutation,
    MintAdminDataTokenMutationVariables
  >(MintAdminDataToken, { errorPolicy: 'none' })

  async function handleSubmit(event: SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault()
    setError(null)
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Give the token a name.')
      return
    }
    if (!isAccountConfirmationComplete(hasPassword, confirmation)) {
      setError(
        hasPassword === false
          ? 'Enter the confirmation code we emailed you.'
          : 'Enter your current password to create this token.',
      )
      return
    }
    const expiresInDays = Math.min(Math.max(Math.round(days) || 1, 1), ADMIN_DATA_TOKEN_MAX_DAYS)
    try {
      const result = await mintAdminDataToken({
        variables: {
          input: { name: trimmed, write, expiresInDays },
          confirmation: accountConfirmationInput(hasPassword, confirmation),
        },
        refetchQueries: [{ query: ListApiTokens }],
      })
      const token = result.data?.mintAdminDataToken.token
      if (token) {
        setMinted({ token, name: trimmed })
        setName('')
        setWrite(false)
        setDays(ADMIN_DATA_TOKEN_DEFAULT_DAYS)
        setConfirmation(EMPTY_ACCOUNT_CONFIRMATION)
      }
    } catch (err) {
      setError((err as Error)?.message ?? 'Failed to create the admin data token')
    }
  }

  return (
    <div className="mb-6 rounded-xl border border-amber-300 bg-white p-6 dark:border-amber-500/40 dark:bg-white/5">
      <div className="mb-4 flex items-start gap-3">
        <ShieldExclamationIcon className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div>
          <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
            Admin data token (superadmin)
          </h3>
          <p className="mt-1 max-w-2xl text-sm/6 text-zinc-600 dark:text-zinc-400">
            Lets an MCP client read every model the admin data browser shows, across all
            organizations, and with write access create, update and delete rows. Every write is
            recorded in the audit log. It works only at the MCP endpoint, expires after at most{' '}
            {ADMIN_DATA_TOKEN_MAX_DAYS} days, and stops working if you lose superadmin.
          </p>
        </div>
      </div>

      {minted && (
        <NewTokenDisplay
          token={minted.token}
          name={minted.name}
          onDismiss={() => setMinted(null)}
          tokenLabel="Your admin data token"
          verb="Created"
        />
      )}

      <form
        onSubmit={handleSubmit}
        className="grid gap-4 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end"
      >
        <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
          <span>Name</span>
          <input
            type="text"
            value={name}
            onChange={event => setName(event.target.value)}
            maxLength={100}
            placeholder="Claude Code (admin)"
            className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-white/10 dark:bg-zinc-900 dark:text-white"
          />
        </label>
        <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
          <span>Access</span>
          <select
            value={write ? 'write' : 'read'}
            onChange={event => setWrite(event.target.value === 'write')}
            className="mt-1 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-white/10 dark:bg-zinc-900 dark:text-white"
          >
            <option value="read">Read only</option>
            <option value="write">Read and write</option>
          </select>
        </label>
        <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
          <span>Days</span>
          <input
            type="number"
            min={1}
            max={ADMIN_DATA_TOKEN_MAX_DAYS}
            value={days}
            onChange={event => setDays(Number(event.target.value))}
            className="mt-1 block w-24 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-white/10 dark:bg-zinc-900 dark:text-white"
          />
        </label>
        <div className="sm:col-span-full">
          <AccountConfirmationFields
            hasPassword={hasPassword}
            value={confirmation}
            onChange={setConfirmation}
            purpose="to create this token"
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          className="inline-flex items-center justify-center rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-700 disabled:opacity-60"
        >
          {loading ? 'Creating...' : 'Create admin token'}
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-3 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </div>
  )
}
