import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubLocation } from '../../helpers/location'
import { createTestRouter } from '../../helpers/createTestRouter'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Register from '../../../app/routes/_public/register'
import { useMutation, useQuery } from '@apollo/client/react'

vi.mock('@apollo/client/react', () => ({
  useMutation: vi.fn(),
  useQuery: vi.fn(),
}))

// Mock the SDK mutation

// Mock form theme
vi.mock('@nestled-template/shared/styles', () => ({
  formTheme: {},
}))

// Mock the AuthLayout component
const mockTurnstileSiteKey = vi.fn<() => string | undefined>(() => undefined)

vi.mock('@nestled-template/web', () => ({
  AuthLayout: ({ children, title, subtitle }: any) => (
    <div data-testid="auth-layout">
      <h1>{title}</h1>
      {subtitle && <p>{subtitle}</p>}
      {children}
    </div>
  ),
  // Turnstile is off by default here, matching a deployment with no VITE_TURNSTILE_SITE_KEY.
  // The captcha-enabled path is exercised in its own describe block below.
  turnstileSiteKey: () => mockTurnstileSiteKey(),
  TurnstileWidget: ({ onToken }: any) => (
    <button type="button" data-testid="turnstile-solve" onClick={() => onToken('test-token')}>
      solve captcha
    </button>
  ),
}))

// Mock the Form component from @nestledjs/forms
vi.mock('@nestledjs/forms', () => ({
  Form: ({ id, fields, submit }: any) => {
    const handleSubmit = (e: React.SyntheticEvent<HTMLFormElement, SubmitEvent>) => {
      e.preventDefault()
      const formData = new FormData(e.currentTarget)
      const values: Record<string, any> = {}
      formData.forEach((value, key) => {
        values[key] = value
      })
      submit(values)
    }

    return (
      <form id={id} onSubmit={handleSubmit}>
        {fields?.map((field: any) => {
          if (!field) return null

          const { key, type, options } = field
          const { label, required, minLength, placeholder, helpText, text, disabled, fullWidth } =
            options || {}

          if (type === 'button') {
            return (
              <button
                key={key}
                type={options?.type || 'button'}
                disabled={disabled}
                style={{ width: fullWidth ? '100%' : 'auto' }}
              >
                {text}
              </button>
            )
          }

          return (
            <div key={key}>
              <label htmlFor={key}>{label}</label>
              <input
                id={key}
                name={key}
                type={type === 'email' ? 'email' : type === 'password' ? 'password' : 'text'}
                required={required}
                minLength={minLength}
                placeholder={placeholder}
              />
              {helpText && <span>{helpText}</span>}
            </div>
          )
        })}
      </form>
    )
  },
}))

// Mock FormFieldClass from @nestledjs/forms-core
vi.mock('@nestledjs/forms-core', () => ({
  FormFieldClass: {
    text: (key: string, options: any) => ({ key, type: 'text', options }),
    email: (key: string, options: any) => ({ key, type: 'email', options }),
    password: (key: string, options: any) => ({ key, type: 'password', options }),
    button: (key: string, options: any) => ({ key, type: 'button', options }),
  },
}))

describe('Register Component', () => {
  let mockRegisterMutation: ReturnType<typeof vi.fn>
  let signupSettings: Record<string, unknown>
  let refetchSettings: ReturnType<typeof vi.fn>
  const renewedSettings = {
    publicSignupEnabled: true,
    requireEmailVerification: true,
    formToken: 'renewed-form-token',
    formMinSeconds: 0,
    formMaxAgeSeconds: 3600,
  }

  beforeEach(() => {
    mockRegisterMutation = vi.fn()

    vi.mocked(useMutation).mockReturnValue([mockRegisterMutation, { loading: false }] as any)
    signupSettings = {
      publicSignupEnabled: true,
      requireEmailVerification: true,
      formToken: 'signed-form-token',
    }
    refetchSettings = vi.fn(async () => ({ data: { signupSettings: renewedSettings } }))
    vi.mocked(useQuery).mockImplementation(
      () => ({ data: { signupSettings }, refetch: refetchSettings }) as any,
    )
  })

  const renderRegister = async () => {
    const ReactRouterStub = createTestRouter([
      {
        path: '/register',
        Component: Register,
      },
    ])

    const result = render(<ReactRouterStub initialEntries={['/register']} />)

    // Wait for async rendering to complete
    await waitFor(() => {
      expect(screen.getByTestId('auth-layout')).toBeInTheDocument()
    })

    return result
  }

  describe('Form Rendering', () => {
    it('should render registration form with all required fields', async () => {
      await renderRegister()

      expect(screen.getByLabelText('First Name')).toBeInTheDocument()
      expect(screen.getByLabelText('Last Name')).toBeInTheDocument()
      expect(screen.getByLabelText('Organization Name')).toBeInTheDocument()
      expect(screen.getByLabelText('Email')).toBeInTheDocument()
      expect(screen.getByLabelText('Password')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /create account/i })).toBeInTheDocument()
    })

    it('should render page title and subtitle', async () => {
      await renderRegister()

      expect(screen.getByText('Create your account')).toBeInTheDocument()
      expect(screen.getByText(/get started with your organization/i)).toBeInTheDocument()
    })

    it('should render login link for existing users', async () => {
      await renderRegister()

      const loginLink = screen.getByText('Log in')
      expect(loginLink).toBeInTheDocument()
      expect(loginLink.closest('a')).toHaveAttribute('href', '/login')
      expect(screen.getByText(/already have an account/i)).toBeInTheDocument()
    })

    it('should render terms and privacy policy links', async () => {
      await renderRegister()

      const termsLink = screen.getByText('Terms of Service')
      const privacyLink = screen.getByText('Privacy Policy')

      expect(termsLink).toBeInTheDocument()
      expect(termsLink.closest('a')).toHaveAttribute('href', '/terms')
      expect(privacyLink).toBeInTheDocument()
      expect(privacyLink.closest('a')).toHaveAttribute('href', '/privacy')
    })

    it('should show password requirements helper text', async () => {
      await renderRegister()

      expect(screen.getByText(/must be at least 8 characters/i)).toBeInTheDocument()
    })

    it('should show organization name helper text', async () => {
      await renderRegister()

      expect(screen.getByText(/you can invite team members after signing up/i)).toBeInTheDocument()
    })

    it('should show organization name placeholder', async () => {
      await renderRegister()

      const orgInput = screen.getByLabelText('Organization Name') as HTMLInputElement
      expect(orgInput.placeholder).toBe('Acme Inc.')
    })
  })

  describe('Form Input Validation', () => {
    it('should accept text input in all fields', async () => {
      const user = userEvent.setup()
      await renderRegister()

      const firstNameInput = screen.getByLabelText('First Name') as HTMLInputElement
      const lastNameInput = screen.getByLabelText('Last Name') as HTMLInputElement
      const orgNameInput = screen.getByLabelText('Organization Name') as HTMLInputElement
      const emailInput = screen.getByLabelText('Email') as HTMLInputElement
      const passwordInput = screen.getByLabelText('Password') as HTMLInputElement

      await user.type(firstNameInput, 'John')
      await user.type(lastNameInput, 'Doe')
      await user.type(orgNameInput, 'Acme Corp')
      await user.type(emailInput, 'john@example.com')
      await user.type(passwordInput, 'password123')

      expect(firstNameInput.value).toBe('John')
      expect(lastNameInput.value).toBe('Doe')
      expect(orgNameInput.value).toBe('Acme Corp')
      expect(emailInput.value).toBe('john@example.com')
      expect(passwordInput.value).toBe('password123')
    })

    it('should mark all fields as required', async () => {
      await renderRegister()

      expect(screen.getByLabelText('First Name')).toHaveAttribute('required')
      expect(screen.getByLabelText('Last Name')).toHaveAttribute('required')
      expect(screen.getByLabelText('Organization Name')).toHaveAttribute('required')
      expect(screen.getByLabelText('Email')).toHaveAttribute('required')
      expect(screen.getByLabelText('Password')).toHaveAttribute('required')
    })
  })

  describe('Form Submission', () => {
    it('should call register mutation with correct data on submission', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockResolvedValue({
        data: {
          register: {
            token: 'auth-token-123',
          },
        },
      })

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), 'securePassword123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(mockRegisterMutation).toHaveBeenCalledWith({
          variables: {
            input: {
              firstName: 'John',
              lastName: 'Doe',
              organizationName: 'Acme Corp',
              email: 'john@example.com',
              password: 'securePassword123',
              // The signed form timestamp from signupSettings; the honeypot is empty.
              formToken: 'signed-form-token',
            },
          },
        })
      })
    })

    it('should display error on registration failure', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockRejectedValue(new Error('Email already exists'))

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'existing@example.com')
      await user.type(screen.getByLabelText('Password'), 'password123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText('Email already exists')).toBeInTheDocument()
      })
    })

    it('should display error when registration returns no token', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockResolvedValue({
        data: {
          register: {
            token: null,
          },
        },
      })

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), 'password123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText('Unable to register. Please try again.')).toBeInTheDocument()
      })
    })

    it('shows "check your email", with no error and no sign-in, for SIGNED_IN without a token (a silently refused submission)', async () => {
      const user = userEvent.setup()
      const location = stubLocation()
      try {
        // The API's answer to a trapped submission when verification is not required.
        mockRegisterMutation.mockResolvedValue({
          data: {
            register: { status: 'SIGNED_IN', email: 'john@example.com', token: null, user: null },
          },
        })

        await renderRegister()

        await user.type(screen.getByLabelText('First Name'), 'John')
        await user.type(screen.getByLabelText('Last Name'), 'Doe')
        await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
        await user.type(screen.getByLabelText('Email'), 'john@example.com')
        await user.type(screen.getByLabelText('Password'), 'password123')
        await user.click(screen.getByRole('button', { name: /create account/i }))

        expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument()
        expect(screen.getByText('john@example.com')).toBeInTheDocument()
        expect(screen.queryByText('Unable to register. Please try again.')).not.toBeInTheDocument()
        expect(location.assign).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('signs in, and goes to the dashboard, when SIGNED_IN carries a token', async () => {
      const user = userEvent.setup()
      const location = stubLocation()
      try {
        mockRegisterMutation.mockResolvedValue({
          data: {
            register: {
              status: 'SIGNED_IN',
              email: 'john@example.com',
              token: 'auth-token-123',
              user: { id: 'user-1' },
            },
          },
        })

        await renderRegister()

        await user.type(screen.getByLabelText('First Name'), 'John')
        await user.type(screen.getByLabelText('Last Name'), 'Doe')
        await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
        await user.type(screen.getByLabelText('Email'), 'john@example.com')
        await user.type(screen.getByLabelText('Password'), 'password123')
        await user.click(screen.getByRole('button', { name: /create account/i }))

        await waitFor(() => expect(location.assign).toHaveBeenCalledTimes(1))
        expect(screen.queryByRole('heading', { name: 'Check your email' })).not.toBeInTheDocument()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('should display generic error when error has no message', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockRejectedValue({})

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), 'password123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText('Something went wrong')).toBeInTheDocument()
      })
    })

    it('should clear error message on new submission', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockRejectedValueOnce(new Error('First error')).mockResolvedValueOnce({
        data: { register: { token: 'token-123' } },
      })

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), 'weak')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText('First error')).toBeInTheDocument()
      })

      // Submit again with different data
      await user.clear(screen.getByLabelText('Password'))
      await user.type(screen.getByLabelText('Password'), 'strongPassword123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.queryByText('First error')).not.toBeInTheDocument()
      })
    })
  })

  describe('Loading State', () => {
    it('should disable submit button during registration', async () => {
      vi.mocked(useMutation).mockReturnValue([mockRegisterMutation, { loading: true }] as any)

      await renderRegister()

      const submitButton = screen.getByRole('button', { name: /creating account/i })
      expect(submitButton).toBeDisabled()
      expect(submitButton.textContent).toBe('Creating Account...')
    })

    it('should show normal button text when not loading', async () => {
      vi.mocked(useMutation).mockReturnValue([mockRegisterMutation, { loading: false }] as any)

      await renderRegister()

      const submitButton = screen.getByRole('button', { name: /create account/i })
      expect(submitButton).not.toBeDisabled()
      expect(submitButton.textContent).toBe('Create Account')
    })
  })

  describe('Common Registration Scenarios', () => {
    it('should handle weak password error', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockRejectedValue(new Error('Password must be at least 8 characters'))

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), '123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText(/password must be at least 8 characters/i)).toBeInTheDocument()
      })
    })

    it('should handle duplicate email error', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockRejectedValue(new Error('User with this email already exists'))

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'existing@example.com')
      await user.type(screen.getByLabelText('Password'), 'password123')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(screen.getByText(/user with this email already exists/i)).toBeInTheDocument()
      })
    })

    it('should handle all fields filled correctly and successful registration', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockResolvedValue({
        data: {
          register: {
            token: 'valid-auth-token',
          },
        },
      })

      await renderRegister()

      await user.type(screen.getByLabelText('First Name'), 'Jane')
      await user.type(screen.getByLabelText('Last Name'), 'Smith')
      await user.type(screen.getByLabelText('Organization Name'), 'Tech Startup Inc')
      await user.type(screen.getByLabelText('Email'), 'jane@techstartup.com')
      await user.type(screen.getByLabelText('Password'), 'VerySecurePass123!')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => {
        expect(mockRegisterMutation).toHaveBeenCalledWith({
          variables: {
            input: {
              firstName: 'Jane',
              lastName: 'Smith',
              organizationName: 'Tech Startup Inc',
              email: 'jane@techstartup.com',
              password: 'VerySecurePass123!',
              formToken: 'signed-form-token',
            },
          },
        })
      })

      // Error should not be visible on success
      expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument()
    })
  })

  describe('Captcha', () => {
    const fillForm = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.type(screen.getByLabelText('First Name'), 'Jane')
      await user.type(screen.getByLabelText('Last Name'), 'Smith')
      await user.type(screen.getByLabelText('Organization Name'), 'Tech Startup Inc')
      await user.type(screen.getByLabelText('Email'), 'jane@techstartup.com')
      await user.type(screen.getByLabelText('Password'), 'VerySecurePass123!')
    }

    describe('when Turnstile is not configured', () => {
      it('registers without a captcha token', async () => {
        const user = userEvent.setup()
        mockRegisterMutation.mockResolvedValue({ data: { register: { token: 'tok' } } })

        await renderRegister()
        await fillForm(user)
        await user.click(screen.getByRole('button', { name: /create account/i }))

        await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled())
        expect(mockRegisterMutation.mock.calls[0][0].variables.input.captchaToken).toBeUndefined()
      })
    })

    describe('when Turnstile is configured', () => {
      beforeEach(() => {
        mockTurnstileSiteKey.mockReturnValue('0x4AAA-test-site-key')
      })

      afterEach(() => {
        mockTurnstileSiteKey.mockReturnValue(undefined)
      })

      it('refuses to submit until the challenge is solved', async () => {
        const user = userEvent.setup()

        await renderRegister()
        await fillForm(user)
        await user.click(screen.getByRole('button', { name: /create account/i }))

        expect(await screen.findByText(/complete the verification challenge/i)).toBeInTheDocument()
        expect(mockRegisterMutation).not.toHaveBeenCalled()
      })

      it('sends the token once the challenge is solved', async () => {
        const user = userEvent.setup()
        mockRegisterMutation.mockResolvedValue({ data: { register: { token: 'tok' } } })

        await renderRegister()
        await fillForm(user)
        await user.click(screen.getByTestId('turnstile-solve'))
        await user.click(screen.getByRole('button', { name: /create account/i }))

        await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled())
        expect(mockRegisterMutation.mock.calls[0][0].variables.input.captchaToken).toBe(
          'test-token',
        )
      })

      it('resets the challenge after a failed attempt so the retry is not blocked', async () => {
        // A Turnstile token is single-use, so a rejected registration must not leave the burnt
        // token in state — otherwise the retry fails the captcha instead of surfacing the real
        // error. The widget is remounted via its key, which drops the stale token.
        const user = userEvent.setup()
        mockRegisterMutation.mockRejectedValue(new Error('This email is already in use'))

        await renderRegister()
        await fillForm(user)
        await user.click(screen.getByTestId('turnstile-solve'))
        await user.click(screen.getByRole('button', { name: /create account/i }))

        expect(await screen.findByText(/this email is already in use/i)).toBeInTheDocument()

        // Retrying without re-solving is refused rather than sent with the spent token.
        await user.click(screen.getByRole('button', { name: /create account/i }))

        expect(await screen.findByText(/complete the verification challenge/i)).toBeInTheDocument()
        expect(mockRegisterMutation).toHaveBeenCalledTimes(1)
      })
    })
  })
  describe('signup hardening', () => {
    const fill = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.type(screen.getByLabelText('First Name'), 'John')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Organization Name'), 'Acme Corp')
      await user.type(screen.getByLabelText('Email'), 'john@example.com')
      await user.type(screen.getByLabelText('Password'), 'securePassword123')
    }

    it('shows "check your email", and signs nothing in, when verification is required', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockResolvedValue({
        data: {
          register: {
            token: null,
            user: null,
            status: 'VERIFICATION_REQUIRED',
            email: 'john@example.com',
          },
        },
      })

      await renderRegister()
      await fill(user)
      await user.click(screen.getByRole('button', { name: /create account/i }))

      expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument()
      expect(screen.getByText('john@example.com')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Send it again' })).toHaveAttribute(
        'href',
        '/resend-verification',
      )
    })

    it('shows the invitation-only page, and no form, when public signup is off', async () => {
      signupSettings = {
        publicSignupEnabled: false,
        requireEmailVerification: true,
        formToken: null,
      }

      await renderRegister()

      expect(screen.getByRole('heading', { name: 'Signup is by invitation' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /create account/i })).not.toBeInTheDocument()
    })

    const verificationRequired = {
      data: {
        register: { token: null, status: 'VERIFICATION_REQUIRED', email: 'john@example.com' },
      },
    }
    const submit = async (user: ReturnType<typeof userEvent.setup>) => {
      await fill(user)
      await user.click(screen.getByRole('button', { name: /create account/i }))
    }

    it('fetches a form token when the page has none, and sends that one', async () => {
      const user = userEvent.setup()
      signupSettings = { ...signupSettings, formToken: null }
      mockRegisterMutation.mockResolvedValue(verificationRequired)

      await renderRegister()
      await submit(user)

      await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled())
      expect(refetchSettings).toHaveBeenCalledTimes(1)
      expect(mockRegisterMutation.mock.calls[0][0].variables.input.formToken).toBe(
        'renewed-form-token',
      )
    })

    it('renews a form token about to expire before submitting', async () => {
      const user = userEvent.setup()
      signupSettings = { ...signupSettings, formMaxAgeSeconds: 30 }
      mockRegisterMutation.mockResolvedValue(verificationRequired)

      await renderRegister()
      await submit(user)

      await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled())
      expect(mockRegisterMutation.mock.calls[0][0].variables.input.formToken).toBe(
        'renewed-form-token',
      )
    })

    it('says so, and sends nothing, when no form token can be had', async () => {
      const user = userEvent.setup()
      signupSettings = { ...signupSettings, formToken: null }
      refetchSettings.mockRejectedValue(new Error('network down'))

      await renderRegister()
      await submit(user)

      expect(await screen.findByText(/could not reach the server/i)).toBeInTheDocument()
      expect(mockRegisterMutation).not.toHaveBeenCalled()
    })

    it('holds the submission until the form token is old enough', async () => {
      const user = userEvent.setup()
      signupSettings = { ...signupSettings, formMinSeconds: 2 }
      mockRegisterMutation.mockResolvedValue(verificationRequired)

      await renderRegister()
      const startedAt = Date.now()
      await submit(user)

      await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled(), { timeout: 4000 })
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1900)
      expect(refetchSettings).not.toHaveBeenCalled()
    })

    it('has a honeypot people never see, and sends what a bot puts in it', async () => {
      const user = userEvent.setup()
      mockRegisterMutation.mockResolvedValue({
        data: {
          register: { token: null, status: 'VERIFICATION_REQUIRED', email: 'john@example.com' },
        },
      })

      await renderRegister()
      const honeypot = document.querySelector<HTMLInputElement>('input[name="leaveBlank"]')!
      expect(honeypot).toHaveAttribute('tabindex', '-1')
      // Nothing autofill keys on: not `website`/`url`, and autocomplete off.
      expect(honeypot).toHaveAttribute('autocomplete', 'off')
      expect(honeypot).toHaveAttribute('aria-hidden', 'true')
      expect(honeypot.closest('[aria-hidden="true"]')).not.toBeNull()

      await fill(user)
      await user.type(honeypot, 'https://spam.example')
      await user.click(screen.getByRole('button', { name: /create account/i }))

      await waitFor(() => expect(mockRegisterMutation).toHaveBeenCalled())
      expect(mockRegisterMutation.mock.calls[0][0].variables.input.leaveBlank).toBe(
        'https://spam.example',
      )
    })
  })
})
