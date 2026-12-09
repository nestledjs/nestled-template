import { useCallback, useState } from 'react'
import { useLoaderData } from 'react-router'
import { KeyIcon, PlusIcon, TrashIcon } from '@heroicons/react/24/outline'
import { apolloLoader } from '@nestled-template/shared/apollo'
import {
  GenerateApiToken,
  ListApiTokens,
  RevokeApiToken,
  type AccountConfirmationInput,
  type GenerateApiTokenMutation,
  type GenerateApiTokenMutationVariables,
  type ListApiTokensQuery,
  type RevokeApiTokenMutation,
  type RevokeApiTokenMutationVariables,
} from '@nestled-template/shared/sdk'
import { useGlobalCtx } from '@nestled-template/web'
import { useMutation, useReadQuery } from '@apollo/client/react'
import { AdminDataTokenCard } from './_admin-data-token'
import {
  CreateTokenModal,
  McpSetupCards,
  NewTokenDisplay,
  TokenMeta,
  TokenStatusBadge,
} from './_mcp-shared'

const AVAILABLE_TOOLS = [
  { name: 'get_profile', description: 'Read the authenticated user profile' },
  { name: 'list_organizations', description: 'List organizations you belong to' },
]

export const loader = apolloLoader()(({ preloadQuery }) => {
  const tokensQueryRef = preloadQuery<ListApiTokensQuery>(ListApiTokens)
  return { tokensQueryRef }
})

export default function ApiTokensSettings() {
  const loaderData = useLoaderData<typeof loader>()
  const { user } = useGlobalCtx()
  const { data } = useReadQuery(loaderData.tokensQueryRef)
  const tokens = data?.listApiTokens || []

  const [isModalOpen, setIsModalOpen] = useState(false)
  const [newToken, setNewToken] = useState<{ token: string; name: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Throw on a GraphQL error so the catch below sees it (also the client default; kept explicit).
  const [generateApiToken, { loading: generating }] = useMutation<
    GenerateApiTokenMutation,
    GenerateApiTokenMutationVariables
  >(GenerateApiToken, { errorPolicy: 'none' })
  const [revokeApiToken] = useMutation<RevokeApiTokenMutation, RevokeApiTokenMutationVariables>(
    RevokeApiToken,
    { errorPolicy: 'none' },
  )

  const personalTokens = tokens.filter(token => !token.organizationId)
  // Unrevoked, so still revocable; a token the API would refuse carries a TokenStatusBadge.
  const liveTokens = personalTokens.filter(token => !token.revoked)
  const revokedTokens = personalTokens.filter(token => token.revoked)

  const handleGenerate = useCallback(
    async (name: string, confirmation: AccountConfirmationInput) => {
      setError(null)
      try {
        const result = await generateApiToken({
          variables: { input: { name }, confirmation },
          refetchQueries: [{ query: ListApiTokens }],
        })

        if (result.data?.generateApiToken.token) {
          setNewToken({ token: result.data.generateApiToken.token, name })
          setIsModalOpen(false)
        }
      } catch (err) {
        setError((err as Error)?.message ?? 'Failed to create token')
      }
    },
    [generateApiToken],
  )

  const handleRevoke = useCallback(
    async (tokenId: string, name: string) => {
      if (
        !globalThis.confirm(
          `Revoke "${name}"? Any clients using this token will immediately lose access.`,
        )
      ) {
        return
      }

      try {
        await revokeApiToken({
          variables: { tokenId },
          refetchQueries: [{ query: ListApiTokens }],
        })
      } catch (err) {
        alert((err as Error)?.message ?? 'Failed to revoke token')
      }
    },
    [revokeApiToken],
  )

  return (
    <section>
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-base/7 font-semibold text-zinc-950 dark:text-white">API Tokens</h2>
          <p className="mt-1 max-w-2xl text-sm/6 text-zinc-600 dark:text-zinc-400">
            Personal tokens authenticate as your user account for API and MCP access.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setError(null)
            setIsModalOpen(true)
          }}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-700"
        >
          <PlusIcon className="h-4 w-4" />
          Create Token
        </button>
      </div>

      {newToken && (
        <NewTokenDisplay
          token={newToken.token}
          name={newToken.name}
          onDismiss={() => setNewToken(null)}
          tokenLabel="Your API Token"
          verb="Created"
        />
      )}

      <div className="mb-6 rounded-xl border border-zinc-200 bg-white dark:border-white/10 dark:bg-white/5">
        <div className="border-b border-zinc-200 p-4 dark:border-white/10">
          <h3 className="text-base font-semibold text-zinc-900 dark:text-white">Tokens</h3>
        </div>
        <div className="divide-y divide-zinc-200 dark:divide-white/10">
          {liveTokens.length === 0 ? (
            <div className="p-8 text-center">
              <KeyIcon className="mx-auto mb-3 h-10 w-10 text-zinc-400" />
              <p className="text-sm text-zinc-600 dark:text-zinc-400">No personal API tokens.</p>
            </div>
          ) : (
            liveTokens.map(token => (
              <div key={token.id} className="flex items-center justify-between gap-4 p-4">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-zinc-900 dark:text-white">
                    {token.name}
                    {(token.scopes?.length ?? 0) > 0 && (
                      <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
                        {token.scopes?.includes('admin:data:write')
                          ? 'Admin data: write'
                          : 'Admin data: read'}
                      </span>
                    )}
                    <TokenStatusBadge status={token.status} />
                  </p>
                  <TokenMeta token={token} />
                </div>
                <button
                  type="button"
                  onClick={() => handleRevoke(token.id, token.name)}
                  className="rounded-lg p-2 text-rose-600 transition-colors hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-500/10"
                  title="Revoke token"
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {revokedTokens.length > 0 && (
        <details className="mb-6 border-t border-zinc-950/5 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200">
            Revoked Tokens ({revokedTokens.length})
          </summary>
          <div className="mt-3 space-y-2">
            {revokedTokens.map(token => (
              <div
                key={token.id}
                className="flex items-center justify-between gap-4 rounded-lg border border-zinc-200/70 bg-zinc-100/60 p-4 opacity-70 dark:border-white/10 dark:bg-white/5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-zinc-700 line-through dark:text-zinc-300">
                    {token.name}
                  </p>
                  <TokenMeta token={token} />
                </div>
                <span className="text-xs font-medium text-rose-600 dark:text-rose-400">
                  Revoked
                </span>
              </div>
            ))}
          </div>
        </details>
      )}

      {user?.isSuperAdmin && <AdminDataTokenCard hasPassword={user?.hasPassword} />}

      <McpSetupCards tools={AVAILABLE_TOOLS} />

      <CreateTokenModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onSubmit={handleGenerate}
        hasPassword={user?.hasPassword}
        generating={generating}
        error={error}
        title="Create API Token"
        description="This token authenticates as your personal user account."
        placeholder="MacBook Pro CLI"
        submitLabel="Create Token"
        loadingLabel="Creating..."
      />
    </section>
  )
}
