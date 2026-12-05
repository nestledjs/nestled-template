import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AdminUserApiTokens } from '../../../../app/routes/admin/users/_admin-user-api-tokens'

const mockUseQuery = vi.fn()
const mockRevoke = vi.fn()
vi.mock('@apollo/client/react', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => [mockRevoke, { loading: false }],
}))

vi.mock('@nestled-template/shared/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@nestled-template/shared/sdk')>()
  return {
    ...actual,
    AdminApiTokens: { kind: 'Document', definitions: [] },
    AdminRevokeApiToken: { kind: 'Document', definitions: [] },
  }
})

const tokens = [
  {
    id: 'tok-1',
    name: 'CI',
    revoked: false,
    status: 'ACTIVE',
    scopes: [],
    lastUsedAt: null,
    expiresAt: null,
  },
  {
    id: 'tok-2',
    name: 'Admin',
    revoked: false,
    status: 'ACTIVE',
    scopes: ['admin:data'],
    lastUsedAt: null,
    expiresAt: null,
  },
  {
    id: 'tok-3',
    name: 'Old',
    revoked: true,
    status: 'REVOKED',
    scopes: [],
    lastUsedAt: null,
    expiresAt: null,
  },
]

describe('AdminUserApiTokens', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseQuery.mockReturnValue({ data: { adminApiTokens: tokens }, loading: false })
    vi.spyOn(globalThis, 'confirm').mockReturnValue(true)
  })

  it("lists the user's tokens, their scopes, and offers revoke only on live ones", () => {
    render(<AdminUserApiTokens userId="user-2" />)
    expect(mockUseQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ variables: { userId: 'user-2' } }),
    )
    expect(screen.getByText('API Tokens (2 active)')).toBeTruthy()
    expect(screen.getByText('admin:data')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(2)
    expect(screen.getByText('Revoked')).toBeTruthy()
  })

  it('counts only tokens the API calls ACTIVE, and says why an unrevoked one no longer works', () => {
    mockUseQuery.mockReturnValue({
      data: {
        adminApiTokens: [
          ...tokens,
          {
            id: 'tok-4',
            name: 'Lapsed',
            revoked: false,
            status: 'EXPIRED',
            scopes: ['admin:data'],
            lastUsedAt: null,
            expiresAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'tok-5',
            name: 'Before reset',
            revoked: false,
            status: 'SUPERSEDED',
            scopes: [],
            lastUsedAt: null,
            expiresAt: null,
          },
        ],
      },
      loading: false,
    })
    render(<AdminUserApiTokens userId="user-2" />)
    expect(screen.getByText('API Tokens (2 active)')).toBeTruthy()
    expect(screen.getByText('Expired')).toBeTruthy()
    expect(screen.getByText('Credentials reset')).toBeTruthy()
    // Not working, but not revoked either: revoking it still tidies it away.
    expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(4)
  })

  it('revokes after confirmation and refetches the list', async () => {
    mockRevoke.mockResolvedValue({})
    render(<AdminUserApiTokens userId="user-2" />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0])
    expect(mockRevoke).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: { tokenId: 'tok-1' },
        refetchQueries: [expect.objectContaining({ variables: { userId: 'user-2' } })],
      }),
    )
  })

  it('does nothing when the confirmation is declined, and shows an API refusal', async () => {
    vi.mocked(globalThis.confirm).mockReturnValueOnce(false)
    render(<AdminUserApiTokens userId="user-2" />)
    await userEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0])
    expect(mockRevoke).not.toHaveBeenCalled()

    mockRevoke.mockRejectedValue(new Error('API token is already revoked'))
    await userEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/already revoked/))
  })
  it('shows a failed load as an error, never as "No API tokens."', () => {
    mockUseQuery.mockReturnValue({ data: undefined, loading: false, error: new Error('Forbidden') })
    render(<AdminUserApiTokens userId="user-2" />)
    expect(screen.getByRole('alert').textContent).toMatch(/Could not load .*Forbidden/)
    expect(screen.queryByText('No API tokens.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Revoke' })).toBeNull()
  })
})
