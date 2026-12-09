import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AdminDataTokenCard } from '../../app/routes/settings/_admin-data-token'

const mockMint = vi.fn()
vi.mock('@apollo/client/react', () => ({
  useMutation: () => [mockMint, { loading: false }],
}))

vi.mock('@nestled-template/shared/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@nestled-template/shared/sdk')>()
  return {
    ...actual,
    ListApiTokens: { kind: 'Document', definitions: [] },
    MintAdminDataToken: { kind: 'Document', definitions: [] },
  }
})

describe('AdminDataTokenCard', () => {
  beforeEach(() => {
    mockMint.mockReset()
  })

  it('mints a read-only 30-day token by default and shows it once, with the MCP config', async () => {
    mockMint.mockResolvedValue({ data: { mintAdminDataToken: { token: 'ab'.repeat(32) } } })
    render(<AdminDataTokenCard />)

    await userEvent.type(screen.getByLabelText('Name'), 'Claude admin')
    await userEvent.type(screen.getByLabelText(/Current password/), 'my-password')
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))

    expect(mockMint).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: {
          input: { name: 'Claude admin', write: false, expiresInDays: 30 },
          confirmation: { currentPassword: 'my-password' },
        },
      }),
    )
    await waitFor(() => expect(screen.getByText(/Token Created: Claude admin/)).toBeTruthy())
    expect(document.body.textContent).toContain('Bearer ' + 'ab'.repeat(32))
  })

  it('asks for write access explicitly and clamps the lifetime to 90 days', async () => {
    mockMint.mockResolvedValue({ data: { mintAdminDataToken: { token: 'cd'.repeat(32) } } })
    render(<AdminDataTokenCard />)

    await userEvent.type(screen.getByLabelText('Name'), 'writer')
    await userEvent.type(screen.getByLabelText(/Current password/), 'my-password')
    await userEvent.selectOptions(screen.getByLabelText('Access'), 'write')
    const days = screen.getByLabelText('Days')
    await userEvent.clear(days)
    await userEvent.type(days, '365')
    // The browser refuses the submit (max=90); a submit that gets past it is still clamped.
    fireEvent.submit(screen.getByRole('button', { name: 'Create admin token' }).closest('form')!)

    expect(mockMint).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: {
          input: { name: 'writer', write: true, expiresInDays: 90 },
          confirmation: { currentPassword: 'my-password' },
        },
      }),
    )
  })

  it('shows the API refusal and no token', async () => {
    mockMint.mockRejectedValue(
      new Error('Only an active platform superadmin can mint an admin data token'),
    )
    render(<AdminDataTokenCard />)

    await userEvent.type(screen.getByLabelText('Name'), 'x')
    await userEvent.type(screen.getByLabelText(/Current password/), 'my-password')
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/superadmin/))
    expect(document.body.textContent).not.toContain('Bearer')
  })

  it('asks for the current password before calling the API', async () => {
    render(<AdminDataTokenCard />)

    await userEvent.type(screen.getByLabelText('Name'), 'Claude admin')
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))

    expect(mockMint).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/current password/)
  })

  it('confirms an account with no password with the mailed code', async () => {
    mockMint.mockResolvedValue({ data: { mintAdminDataToken: { token: 'ef'.repeat(32) } } })
    render(<AdminDataTokenCard hasPassword={false} />)

    await userEvent.type(screen.getByLabelText('Name'), 'Claude admin')
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))
    expect(mockMint).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/confirmation code/)

    await userEvent.type(screen.getByLabelText(/Confirmation code/), '482913')
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))

    expect(mockMint.mock.calls[0][0].variables.confirmation).toEqual({ emailCode: '482913' })
  })

  it('refuses a blank name without calling the API', async () => {
    render(<AdminDataTokenCard />)
    await userEvent.click(screen.getByRole('button', { name: 'Create admin token' }))
    expect(mockMint).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/name/)
  })
})
