import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMutation } from '@apollo/client/react'
import { useGlobalCtx } from '@nestled-template/web'
import { __resetActiveOrganizationSessionChange } from '@nestled-template/shared/apollo'
import { AuthStatus, RegisterWithInvitation, VerifyEmailCode } from '@nestled-template/shared/sdk'
import { createTestRouter } from '../helpers/createTestRouter'
import { stubLocation } from '../helpers/location'
import AcceptInvitationPage from '../../app/routes/accept-invitation'

// Signing up from an invitation while REQUIRE_EMAIL_VERIFICATION is on: the account is created
// unverified, so the page asks for the emailed link or code, then sends the invitee to sign in.

vi.mock('@apollo/client/react', () => {
  // One object, as the cache gives: a new one on every render re-runs the page's effect.
  const answer = {
    data: {
      getInvitationDetails: {
        id: 'inv-1',
        email: 'invitee@example.com',
        organizationName: 'Invited Org',
        inviterName: 'Inviter',
        roleName: 'Member',
      },
    },
    loading: false,
  }
  return { useMutation: vi.fn(), useQuery: () => answer }
})

vi.mock('@nestled-template/web', () => ({
  AuthLayout: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  ),
  useGlobalCtx: vi.fn(),
}))

vi.mock('@nestledjs/forms', () => ({
  Form: ({
    fields,
    submit,
  }: {
    fields: Array<{ key: string; type: string; options?: { text?: string } }>
    submit: (values: Record<string, unknown>) => void
  }) => (
    <form
      onSubmit={event => {
        event.preventDefault()
        submit({ firstName: 'Ada', lastName: 'Lovelace', password: 'correct-password' })
      }}
    >
      {fields
        .filter(({ type }) => type === 'button')
        .map(({ key, options }) => (
          <button key={key} type="submit">
            {options?.text}
          </button>
        ))}
    </form>
  ),
}))

vi.mock('@nestled-template/shared/styles', () => ({ formTheme: {} }))

vi.mock('@nestledjs/forms-core', () => ({
  FormFieldClass: Object.fromEntries(
    ['text', 'email', 'password', 'checkbox', 'button'].map(type => [
      type,
      (key: string, options: unknown) => ({ key, type, options }),
    ]),
  ),
}))

describe('an invitation signup that must verify its email first', () => {
  let register: ReturnType<typeof vi.fn>
  let verifyCode: ReturnType<typeof vi.fn>

  beforeEach(() => {
    localStorage.clear()
    stubLocation()
    vi.mocked(useGlobalCtx).mockReturnValue({ user: null } as never)
    register = vi.fn().mockResolvedValue({
      data: {
        registerWithInvitation: {
          status: AuthStatus.VerificationRequired,
          email: 'invitee@example.com',
          token: null,
          user: null,
        },
      },
    })
    verifyCode = vi.fn().mockResolvedValue({ data: { verifyEmailCode: true } })
    vi.mocked(useMutation).mockImplementation(((document: unknown) => [
      document === RegisterWithInvitation
        ? register
        : document === VerifyEmailCode
          ? verifyCode
          : vi.fn(),
      { loading: false },
    ]) as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    __resetActiveOrganizationSessionChange()
    localStorage.clear()
  })

  it('asks for the code, verifies with it, then offers sign-in', async () => {
    const Stub = createTestRouter([{ path: '/accept-invitation', Component: AcceptInvitationPage }])
    render(<Stub initialEntries={['/accept-invitation?token=invite-token']} />)

    await userEvent.click(
      await screen.findByRole('button', { name: 'Sign Up & Accept Invitation' }),
    )

    await screen.findByRole('heading', { name: 'Check your email' })
    expect(screen.getByText('invitee@example.com')).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText(/6-digit code/), '482913')
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }))

    await waitFor(() =>
      expect(verifyCode).toHaveBeenCalledWith({
        variables: { input: { email: 'invitee@example.com', code: '482913' } },
      }),
    )
    await screen.findByRole('heading', { name: 'Email verified' })
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login')
  })
})
