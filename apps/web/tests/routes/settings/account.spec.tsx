import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { createTestRouter } from '../../helpers/createTestRouter'
import AccountSettings from '../../../app/routes/settings/account'

import { useLoaderData } from 'react-router'

// Mock Apollo Client
const mockUseReadQuery = vi.fn()
const mockUseMutation = vi.fn()
const mockUseLazyQuery = vi.fn()
const mockUseQuery = vi.fn()
vi.mock('@apollo/client/react', () => ({
  useReadQuery: (...args: unknown[]) => mockUseReadQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
  useLazyQuery: (...args: unknown[]) => mockUseLazyQuery(...args),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}))

// Mock React Router
vi.mock('react-router', async () => {
  const actual = await vi.importActual('react-router')
  return {
    ...actual,
    useLoaderData: vi.fn(),
  }
})

// Mock SDK (for DocumentNode exports)
vi.mock('@nestled-template/shared/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@nestled-template/shared/sdk')>()
  return {
    ...actual,
    Me: { kind: 'Document', definitions: [] },
    DeleteUserAccount: { kind: 'Document', definitions: [], name: 'DeleteUserAccount' },
    RequestAccountConfirmationCode: {
      kind: 'Document',
      definitions: [],
      name: 'RequestAccountConfirmationCode',
    },
    ExportUserData: { kind: 'Document', definitions: [] },
    ResendVerificationEmail: { kind: 'Document', definitions: [] },
    MyOrganizationsWithMembers: { kind: 'Document', definitions: [] },
    TransferOrganizationOwnership: { kind: 'Document', definitions: [] },
  }
})

// Mock @nestled-template/web (for TransferOwnershipModal)
vi.mock('@nestled-template/web', async () => {
  const actual = await vi.importActual('@nestled-template/web')
  return {
    ...actual,
    TransferOwnershipModal: ({ isOpen, onClose, confirmation }: any) =>
      isOpen ? (
        <div
          data-testid="transfer-modal"
          data-confirmed={String(confirmation?.complete)}
          data-confirmation={JSON.stringify(confirmation?.input)}
        >
          <h3>Transfer Ownership Modal</h3>
          {confirmation?.fields}
          <button onClick={onClose}>Close Modal</button>
        </div>
      ) : null,
  }
})

describe('AccountSettings', () => {
  const mockDeleteAccount = vi.fn()
  const mockExportUserData = vi.fn()
  const mockResendVerificationEmail = vi.fn()
  const mockRequestCode = vi.fn()

  const mockUser = {
    id: 'user-1',
    firstName: 'John',
    lastName: 'Doe',
    emails: [{ email: 'john@example.com', primary: true }],
    emailValidated: true,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-15T00:00:00Z',
    isSuperAdmin: false,
    hasPassword: true as boolean,
  }

  beforeEach(() => {
    // Mock useLoaderData to return the QueryRef
    vi.mocked(useLoaderData).mockReturnValue({
      meQueryRef: {} as any,
    })

    // Clear and set up mocks
    mockUseReadQuery.mockReset()
    mockUseMutation.mockReset()
    mockUseLazyQuery.mockReset()
    mockUseQuery.mockReset()

    // Mock useReadQuery for Me query (used by AccountSettings)
    mockUseReadQuery.mockImplementation(() => ({
      data: { me: mockUser },
    }))

    // Mock useQuery for TransferOwnershipModal (Me + MyOrganizationsWithMembers)
    let queryCallCount = 0
    mockUseQuery.mockImplementation(() => {
      queryCallCount++
      if (queryCallCount % 2 === 1) {
        // Odd calls: Me query
        return {
          data: { me: mockUser },
          loading: false,
          error: null,
        }
      }
      // Even calls: MyOrganizationsWithMembers query
      return {
        data: { myOrganizations: [] },
        loading: false,
        error: null,
      }
    })

    // By document: DeleteUserAccount, the confirmation code of the delete form, and the
    // verification email resend.
    mockUseMutation.mockImplementation((document: { name?: string }) => {
      if (document?.name === 'DeleteUserAccount') return [mockDeleteAccount, { loading: false }]
      if (document?.name === 'RequestAccountConfirmationCode') {
        return [mockRequestCode, { loading: false }]
      }
      return [mockResendVerificationEmail, { loading: false }]
    })
    mockUser.hasPassword = true

    // Mock useLazyQuery for ExportUserData
    mockUseLazyQuery.mockReturnValue([mockExportUserData, { loading: false }])

    global.alert = vi.fn()
    Object.assign(window, {
      location: { href: '' },
    })
    URL.createObjectURL = vi.fn(() => 'mock-url')
    URL.revokeObjectURL = vi.fn()
  })

  const renderWithRouter = () => {
    const ReactRouterStub = createTestRouter([
      {
        path: '/settings/account',
        Component: AccountSettings,
      },
    ])

    return render(<ReactRouterStub initialEntries={['/settings/account']} />)
  }

  describe('Basic Rendering', () => {
    it('should render page header', () => {
      renderWithRouter()

      expect(screen.getByText('Account Settings')).toBeInTheDocument()
      expect(
        screen.getByText('Manage your personal account information and preferences'),
      ).toBeInTheDocument()
    })

    it('should render user information', () => {
      renderWithRouter()

      expect(screen.getByText('John Doe')).toBeInTheDocument()
      expect(screen.getByText('john@example.com')).toBeInTheDocument()
    })

    it('should render all main sections', () => {
      renderWithRouter()

      expect(screen.getByText('Personal Information')).toBeInTheDocument()
      expect(screen.getByText('Account Information')).toBeInTheDocument()
      expect(screen.getByText('Export Your Data')).toBeInTheDocument()
      expect(screen.getByText('Transfer Organization Ownership')).toBeInTheDocument()
      expect(screen.getByText('Danger Zone')).toBeInTheDocument()
    })
  })

  describe('Email Verification', () => {
    it('should show verify button for unverified email', () => {
      mockUseReadQuery.mockReset()
      mockUseReadQuery.mockImplementation(() => ({
        data: {
          me: {
            ...mockUser,
            emailValidated: false,
          },
        },
      }))

      renderWithRouter()

      expect(screen.getByRole('button', { name: /verify email/i })).toBeInTheDocument()
    })

    it('should not show verify button for verified email', () => {
      renderWithRouter()

      expect(screen.queryByRole('button', { name: /verify email/i })).not.toBeInTheDocument()
    })
  })

  describe('Data Export', () => {
    it('should have export button', () => {
      renderWithRouter()

      expect(screen.getByRole('button', { name: /export personal data/i })).toBeInTheDocument()
    })

    it('should call export when button clicked', async () => {
      const user = userEvent.setup()
      mockExportUserData.mockResolvedValue({
        data: { exportUserData: { userData: {} } },
      })

      renderWithRouter()

      const exportButton = screen.getByRole('button', { name: /export personal data/i })
      await user.click(exportButton)

      expect(mockExportUserData).toHaveBeenCalled()
    })

    it('should show an error when export fails with an Apollo error', async () => {
      const user = userEvent.setup()
      // Under errorPolicy 'none' (the default for queries run through useLazyQuery) Apollo rejects
      // the execute promise; it never resolves with `error` set.
      mockExportUserData.mockRejectedValue(new Error('Export unavailable'))

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /export personal data/i }))

      expect(
        await screen.findByText(/failed to export data: export unavailable/i),
      ).toBeInTheDocument()
    })

    it('should show an error when export data is missing', async () => {
      const user = userEvent.setup()
      mockExportUserData.mockResolvedValue({
        data: { exportUserData: null },
      })

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /export personal data/i }))

      expect(
        await screen.findByText(/failed to export data: no export data returned/i),
      ).toBeInTheDocument()
    })
  })

  describe('Transfer Ownership', () => {
    it('should have transfer ownership button', () => {
      renderWithRouter()

      expect(screen.getByRole('button', { name: /transfer ownership/i })).toBeInTheDocument()
    })

    it('should open modal when clicked', async () => {
      const user = userEvent.setup()

      renderWithRouter()

      const button = screen.getByRole('button', { name: /transfer ownership/i })
      await user.click(button)

      await waitFor(() => {
        expect(screen.getByTestId('transfer-modal')).toBeInTheDocument()
      })
    })
  })

  describe('Transfer Ownership confirmation', () => {
    it('hands the modal the password step, and what was typed', async () => {
      const user = userEvent.setup()
      renderWithRouter()
      await user.click(screen.getByRole('button', { name: /transfer ownership/i }))
      const modal = screen.getByTestId('transfer-modal')
      expect(modal).toHaveAttribute('data-confirmed', 'false')

      await user.type(screen.getByLabelText(/current password/i), 'MyPassword123!')

      expect(modal).toHaveAttribute('data-confirmed', 'true')
      expect(modal).toHaveAttribute(
        'data-confirmation',
        JSON.stringify({ currentPassword: 'MyPassword123!' }),
      )
    })

    it('forgets what was typed when the modal is closed', async () => {
      const user = userEvent.setup()
      renderWithRouter()
      await user.click(screen.getByRole('button', { name: /transfer ownership/i }))
      await user.type(screen.getByLabelText(/current password/i), 'MyPassword123!')
      await user.click(screen.getByRole('button', { name: /close modal/i }))

      await user.click(screen.getByRole('button', { name: /transfer ownership/i }))

      expect(screen.getByLabelText(/current password/i)).toHaveValue('')
    })

    it('hands an account with no password the mailed-code step', async () => {
      const user = userEvent.setup()
      mockUser.hasPassword = false
      renderWithRouter()
      await user.click(screen.getByRole('button', { name: /transfer ownership/i }))

      expect(screen.queryByLabelText(/current password/i)).not.toBeInTheDocument()
      await user.type(screen.getByLabelText(/confirmation code/i), '482913')

      expect(screen.getByTestId('transfer-modal')).toHaveAttribute(
        'data-confirmation',
        JSON.stringify({ emailCode: '482913' }),
      )
    })
  })

  describe('Delete Account', () => {
    it('should have delete account button', () => {
      renderWithRouter()

      expect(screen.getByRole('button', { name: /delete my account/i })).toBeInTheDocument()
    })

    it('should show confirmation when clicked', async () => {
      const user = userEvent.setup()

      renderWithRouter()

      const deleteButton = screen.getByRole('button', { name: /delete my account/i })
      await user.click(deleteButton)

      expect(screen.getByText(/are you absolutely sure/i)).toBeInTheDocument()
      expect(screen.getByPlaceholderText(/type delete to confirm/i)).toBeInTheDocument()
    })

    it('should require DELETE text and the current password to enable confirm button', async () => {
      const user = userEvent.setup()

      renderWithRouter()

      const deleteButton = screen.getByRole('button', { name: /delete my account/i })
      await user.click(deleteButton)

      const confirmButton = screen.getByRole('button', { name: /i understand, delete my account/i })
      expect(confirmButton).toBeDisabled()

      const input = screen.getByPlaceholderText(/type delete to confirm/i)
      await user.type(input, 'DELETE')
      // DELETE alone is not enough: the API asks who is deleting the account.
      expect(confirmButton).toBeDisabled()

      await user.type(screen.getByLabelText(/current password/i), 'MyPassword123!')

      expect(confirmButton).not.toBeDisabled()
    })

    it('should ask an account with no password for a code mailed to it', async () => {
      const user = userEvent.setup()
      mockUser.hasPassword = false
      mockRequestCode.mockResolvedValue({ data: { requestAccountConfirmationCode: true } })
      mockDeleteAccount.mockResolvedValue({ data: { deleteUserAccount: true } })

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      await user.type(screen.getByPlaceholderText(/type delete to confirm/i), 'DELETE')
      expect(screen.queryByLabelText(/current password/i)).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /email me a code/i }))
      expect(mockRequestCode).toHaveBeenCalled()
      await user.type(screen.getByLabelText(/confirmation code/i), '482913')
      await user.click(screen.getByRole('button', { name: /i understand, delete my account/i }))

      expect(mockDeleteAccount).toHaveBeenCalledWith({
        variables: { confirmation: { emailCode: '482913' } },
      })
    })

    it('should cancel delete confirmation and clear the typed value', async () => {
      const user = userEvent.setup()

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      await user.type(screen.getByPlaceholderText(/type delete to confirm/i), 'DELETE')
      await user.click(screen.getByRole('button', { name: /cancel/i }))

      expect(screen.queryByPlaceholderText(/type delete to confirm/i)).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      expect(screen.getByPlaceholderText(/type delete to confirm/i)).toHaveValue('')
    })

    it('should delete the account and redirect to login', async () => {
      const user = userEvent.setup()
      mockDeleteAccount.mockResolvedValue({ data: { deleteUserAccount: true } })

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      await user.type(screen.getByPlaceholderText(/type delete to confirm/i), 'DELETE')
      await user.type(screen.getByLabelText(/current password/i), 'MyPassword123!')
      await user.click(screen.getByRole('button', { name: /i understand, delete my account/i }))

      expect(mockDeleteAccount).toHaveBeenCalledWith({
        variables: { confirmation: { currentPassword: 'MyPassword123!' } },
      })
      expect(global.alert).toHaveBeenCalledWith(
        'Your account has been deleted. You will be logged out now.',
      )
      expect(window.location.href).toBe('/login')
    })

    it('should reset the confirmation state when deleting fails', async () => {
      const user = userEvent.setup()
      mockDeleteAccount.mockRejectedValue(new Error('Delete failed'))

      renderWithRouter()

      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      await user.type(screen.getByPlaceholderText(/type delete to confirm/i), 'DELETE')
      await user.type(screen.getByLabelText(/current password/i), 'MyPassword123!')
      await user.click(screen.getByRole('button', { name: /i understand, delete my account/i }))

      expect(global.alert).toHaveBeenCalledWith('Failed to delete account: Delete failed')
      expect(screen.queryByPlaceholderText(/type delete to confirm/i)).not.toBeInTheDocument()
      // The typed password does not outlive the failed attempt.
      await user.click(screen.getByRole('button', { name: /delete my account/i }))
      expect(screen.getByLabelText(/current password/i)).toHaveValue('')
    })
  })
})
