import { useState } from 'react'
import { useMutation, useQuery } from '@apollo/client/react'
import {
  AdminApiTokens,
  AdminRevokeApiToken,
  ApiTokenStatus,
  type AdminApiTokensQuery,
  type AdminApiTokensQueryVariables,
  type AdminRevokeApiTokenMutation,
  type AdminRevokeApiTokenMutationVariables,
} from '@nestled-template/shared/sdk'
import { TokenStatusBadge } from '../../settings/_mcp-shared'

function formatDate(value?: string | null): string {
  return value ? new Date(value).toLocaleDateString() : 'never'
}

/**
 * A user's API tokens for a superadmin, with revocation (ApiToken has no generated CRUD, so the
 * data browser does not list or change tokens). Revoking is one way.
 */
export function AdminUserApiTokens({ userId }: Readonly<{ userId: string }>) {
  const [error, setError] = useState<string | null>(null)
  const {
    data,
    loading,
    error: loadError,
  } = useQuery<AdminApiTokensQuery, AdminApiTokensQueryVariables>(AdminApiTokens, {
    variables: { userId },
    fetchPolicy: 'network-only',
  })
  const [revoke, { loading: revoking }] = useMutation<
    AdminRevokeApiTokenMutation,
    AdminRevokeApiTokenMutationVariables
  >(AdminRevokeApiToken, { errorPolicy: 'none' })

  const tokens = data?.adminApiTokens ?? []

  async function handleRevoke(tokenId: string, name: string) {
    if (
      !globalThis.confirm(`Revoke "${name}"? It stops working immediately and cannot be restored.`)
    ) {
      return
    }
    setError(null)
    try {
      await revoke({
        variables: { tokenId },
        refetchQueries: [{ query: AdminApiTokens, variables: { userId } }],
      })
    } catch (err) {
      setError((err as Error)?.message ?? 'Failed to revoke the token')
    }
  }

  if (loading) return null
  // A failed load is not "no tokens": say so, rather than an empty list that reads as safe.
  if (loadError) {
    return (
      <div>
        <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400">API Tokens</p>
        <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">
          Could not load this user's API tokens: {loadError.message}
        </p>
      </div>
    )
  }
  return (
    <div>
      <p className="text-sm font-medium text-zinc-500 dark:text-zinc-400">
        API Tokens ({tokens.filter(token => token.status === ApiTokenStatus.Active).length} active)
      </p>
      {tokens.length === 0 ? (
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">No API tokens.</p>
      ) : (
        <div className="mt-2 space-y-2">
          {tokens.map(token => (
            <div
              key={token.id}
              className="flex items-center justify-between gap-4 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-2 text-sm dark:border-white/10 dark:bg-white/5"
            >
              <div className="min-w-0">
                <p className="truncate font-medium text-zinc-900 dark:text-white">
                  {token.name}
                  {(token.scopes?.length ?? 0) > 0 && (
                    <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
                      {token.scopes?.join(', ')}
                    </span>
                  )}
                </p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Last used {formatDate(token.lastUsedAt)} · expires {formatDate(token.expiresAt)}
                  <TokenStatusBadge status={token.status} />
                </p>
              </div>
              {token.revoked ? (
                <span className="text-xs font-medium text-rose-600 dark:text-rose-400">
                  Revoked
                </span>
              ) : (
                <button
                  type="button"
                  disabled={revoking}
                  onClick={() => handleRevoke(token.id, token.name)}
                  className="rounded-lg px-3 py-1 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 disabled:opacity-60 dark:text-rose-400 dark:hover:bg-rose-500/10"
                >
                  Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </div>
  )
}
