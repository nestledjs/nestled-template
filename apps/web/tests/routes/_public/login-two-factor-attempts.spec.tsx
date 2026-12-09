import React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CombinedGraphQLErrors } from '@apollo/client'
import { useMutation } from '@apollo/client/react'
import { Complete2FaLogin, Login } from '@nestled-template/shared/sdk'
import { createTestRouter } from '../../helpers/createTestRouter'
import { stubLocation } from '../../helpers/location'
import LoginPage, { TWO_FACTOR_ATTEMPTS_EXCEEDED_MESSAGE } from '../../../app/routes/_public/login'

// The API voids a pending two-factor sign-in after too many wrong codes
// (TWO_FACTOR_ATTEMPTS_EXCEEDED). The hand-off token the form holds is then useless, so the form
// goes back to the first step instead of leaving the user typing codes that can never work.

vi.mock('@apollo/client/react', () => ({
  useMutation: vi.fn(),
  useQuery: () => ({ data: { signupSettings: { publicSignupEnabled: true } }, loading: false }),
}))

vi.mock('@nestled-template/web', () => ({
  AuthLayout: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  ),
  turnstileSiteKey: () => undefined,
  useGlobalCtx: () => ({ user: null }),
  TurnstileWidget: () => null,
}))

vi.mock('@nestledjs/forms', () => ({
  Form: ({
    id,
    fields,
    submit,
  }: {
    id: string
    fields: Array<{ key: string; type: string; options?: { label?: string; text?: string } }>
    submit: (values: Record<string, unknown>) => void
  }) => (
    <form
      id={id}
      onSubmit={event => {
        event.preventDefault()
        submit(Object.fromEntries(new FormData(event.currentTarget)))
      }}
    >
      {fields.map(({ key, type, options }) =>
        type === 'button' ? (
          <button key={key} type="submit">
            {options?.text}
          </button>
        ) : (
          <label key={key}>
            {options?.label}
            <input name={key} />
          </label>
        ),
      )}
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

function refusal(code: string, message: string) {
  return new CombinedGraphQLErrors({ errors: [{ message, extensions: { code } }] })
}

describe('the two-factor step of the login form', () => {
  const complete = vi.fn()

  beforeEach(() => {
    stubLocation()
    vi.mocked(useMutation).mockImplementation(((document: unknown) => [
      document === Complete2FaLogin
        ? complete
        : vi.fn(async () => ({
            data: document === Login ? { login: { requires2FA: true, tempToken: 'temp' } } : {},
          })),
      { loading: false },
    ]) as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    complete.mockReset()
  })

  async function reachCodeStep() {
    const Stub = createTestRouter([{ path: '/login', Component: LoginPage, loader: () => ({}) }])
    render(<Stub initialEntries={['/login']} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Log In' }))
    await screen.findByRole('heading', { name: 'Two-Factor Authentication' })
    await userEvent.type(screen.getByLabelText('Authentication Code'), '123456')
  }

  it('goes back to the password step, with the reason, when the sign-in used up its attempts', async () => {
    complete.mockRejectedValue(
      refusal('TWO_FACTOR_ATTEMPTS_EXCEEDED', 'Too many incorrect codes. Please sign in again.'),
    )
    await reachCodeStep()

    await userEvent.click(screen.getByRole('button', { name: 'Verify and Login' }))

    expect(await screen.findByText(TWO_FACTOR_ATTEMPTS_EXCEEDED_MESSAGE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Log In' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Authentication Code')).not.toBeInTheDocument()
  })

  it('stays on the code step for an ordinary wrong code', async () => {
    complete.mockRejectedValue(refusal('BAD_REQUEST', 'Invalid 2FA code. Please try again.'))
    await reachCodeStep()

    await userEvent.click(screen.getByRole('button', { name: 'Verify and Login' }))

    expect(await screen.findByText('Invalid 2FA code. Please try again.')).toBeInTheDocument()
    expect(screen.getByLabelText('Authentication Code')).toBeInTheDocument()
    expect(complete).toHaveBeenCalledWith({ variables: { tempToken: 'temp', code: '123456' } })
  })
})
