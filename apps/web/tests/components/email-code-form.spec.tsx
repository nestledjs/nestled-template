import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { VerifyEmailCode, VerifyMyEmailCode } from '@nestled-template/shared/sdk'
import { codeDigits, EmailCodeForm } from '../../app/components/email-code-form'

const mockUseMutation = vi.fn()
vi.mock('@apollo/client/react', () => ({
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}))

const byAddress = vi.fn()
const mine = vi.fn()

beforeEach(() => {
  byAddress.mockReset().mockResolvedValue({ data: { verifyEmailCode: true } })
  mine.mockReset().mockResolvedValue({ data: { verifyMyEmailCode: { id: 'u' } } })
  mockUseMutation.mockImplementation((document: unknown) => [
    document === VerifyEmailCode ? byAddress : document === VerifyMyEmailCode ? mine : vi.fn(),
    { loading: false },
  ])
})

describe('codeDigits', () => {
  it('keeps at most six digits of what was typed or pasted', () => {
    expect(codeDigits('482 913')).toBe('482913')
    expect(codeDigits('482-9131234')).toBe('482913')
    expect(codeDigits('abc')).toBe('')
  })
})

describe('EmailCodeForm', () => {
  it('signed out, for a known address: sends the address and the code', async () => {
    const onVerified = vi.fn()
    const user = userEvent.setup()
    render(<EmailCodeForm mode="signed-out" email="a@example.com" onVerified={onVerified} />)

    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()
    const verify = screen.getByRole('button', { name: 'Verify' })
    expect(verify).toBeDisabled()
    await user.type(screen.getByLabelText(/6-digit code/i), '123456')
    await user.click(verify)

    await waitFor(() => expect(onVerified).toHaveBeenCalled())
    expect(byAddress).toHaveBeenCalledWith({
      variables: { input: { email: 'a@example.com', code: '123456' } },
    })
    expect(mine).not.toHaveBeenCalled()
  })

  it('signed in: sends only the code, for the session’s account', async () => {
    const onVerified = vi.fn()
    const user = userEvent.setup()
    render(<EmailCodeForm mode="signed-in" onVerified={onVerified} />)

    await user.type(screen.getByLabelText(/6-digit code/i), '654321')
    await user.click(screen.getByRole('button', { name: 'Verify' }))

    await waitFor(() => expect(onVerified).toHaveBeenCalled())
    expect(mine).toHaveBeenCalledWith({ variables: { code: '654321' } })
  })

  it('shows the API’s generic refusal and stays put', async () => {
    byAddress.mockRejectedValue(
      new Error('That code is not valid or has expired. Request a new one.'),
    )
    const onVerified = vi.fn()
    const user = userEvent.setup()
    render(<EmailCodeForm mode="signed-out" onVerified={onVerified} />)

    await user.type(screen.getByLabelText('Email'), 'a@example.com')
    await user.type(screen.getByLabelText(/6-digit code/i), '000000')
    await user.click(screen.getByRole('button', { name: 'Verify' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/not valid or has expired/)
    expect(onVerified).not.toHaveBeenCalled()
  })
})
