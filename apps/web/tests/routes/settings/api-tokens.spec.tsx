import React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createTestRouter } from '../../helpers/createTestRouter'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import ApiTokensSettings from '../../../app/routes/settings/api-tokens'

const mockUseReadQuery = vi.fn()
const mockUseMutation = vi.fn()
const mockUseGlobalCtx = vi.fn()

vi.mock('@nestled-template/web', async importOriginal => {
  const actual = await importOriginal<typeof import('@nestled-template/web')>()
  return { ...actual, useGlobalCtx: () => mockUseGlobalCtx() }
})

// The card has its own spec (tests/routes/admin-data-token-card.spec.tsx).
vi.mock('../../../app/routes/settings/_admin-data-token', () => ({
  AdminDataTokenCard: () => <div data-testid="admin-data-token-card" />,
}))

vi.mock('@apollo/client/react', () => ({
  useReadQuery: (...args: unknown[]) => mockUseReadQuery(...args),
  useMutation: (...args: unknown[]) => mockUseMutation(...args),
}))

vi.mock('react-router', async importOriginal => {
  const actual = await importOriginal<typeof import('react-router')>()
  return {
    ...actual,
    useLoaderData: () => ({ tokensQueryRef: {} }),
  }
})

vi.mock('@nestled-template/shared/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@nestled-template/shared/sdk')>()
  return {
    ...actual,
    GenerateApiToken: { kind: 'Document', definitions: [], name: 'GenerateApiToken' },
    RevokeApiToken: { kind: 'Document', definitions: [], name: 'RevokeApiToken' },
    RequestAccountConfirmationCode: {
      kind: 'Document',
      definitions: [],
      name: 'RequestAccountConfirmationCode',
    },
    ListApiTokens: { kind: 'Document', definitions: [] },
  }
})

vi.mock('../../../app/routes/settings/_mcp-shared', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../app/routes/settings/_mcp-shared')>()
  return {
    ...actual,
    MCP_SERVER_URL: 'http://localhost:3000/api/mcp',
    buildClaudeConfig: (token: string) =>
      JSON.stringify({
        mcpServers: { nestled: { headers: { Authorization: `Bearer ${token}` } } },
      }),
    TokenMeta: ({ token }: any) => <span data-testid="token-meta">{token.createdAt}</span>,
    NewTokenDisplay: ({ name, onDismiss }: any) => (
      <div data-testid="new-token-display">
        <span>Token Created: {name}</span>
        <button onClick={onDismiss}>Dismiss</button>
      </div>
    ),
  }
})

const mockGenerateToken = vi.fn()
const mockRevokeToken = vi.fn()
const mockRequestCode = vi.fn()

function renderPage() {
  const Router = createTestRouter([{ path: '/', Component: ApiTokensSettings }])
  return render(<Router initialEntries={['/']} />)
}

describe('ApiTokensSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseGlobalCtx.mockReturnValue({
      user: { id: 'user-1', isSuperAdmin: false, hasPassword: true },
    })
    mockUseReadQuery.mockReturnValue({ data: { listApiTokens: [] } })

    // By document: generate and revoke on the page, the confirmation code in the create modal.
    mockUseMutation.mockImplementation((document: { name?: string }) => {
      if (document?.name === 'GenerateApiToken') return [mockGenerateToken, { loading: false }]
      if (document?.name === 'RequestAccountConfirmationCode') {
        return [mockRequestCode, { loading: false }]
      }
      return [mockRevokeToken]
    })
  })

  const submitButton = () =>
    screen
      .getAllByRole('button', { name: /^create token$/i })
      .find(el => el.getAttribute('type') === 'submit')!

  it('offers the admin data token to a superadmin only', () => {
    const { unmount } = renderPage()
    expect(screen.queryByTestId('admin-data-token-card')).not.toBeInTheDocument()
    unmount()

    mockUseGlobalCtx.mockReturnValue({ user: { id: 'admin-1', isSuperAdmin: true } })
    renderPage()
    expect(screen.getByTestId('admin-data-token-card')).toBeInTheDocument()
  })

  it('labels a token minted for the admin data tools', () => {
    mockUseReadQuery.mockReturnValue({
      data: {
        listApiTokens: [
          {
            id: 'tok-admin',
            name: 'Claude admin',
            organizationId: null,
            revoked: false,
            scopes: ['admin:data', 'admin:data:write'],
          },
        ],
      },
    })
    renderPage()
    expect(screen.getByText('Admin data: write')).toBeInTheDocument()
  })

  it('renders the page header and create button', () => {
    renderPage()
    expect(screen.getByText('API Tokens')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /create token/i })).toBeInTheDocument()
  })

  it('renders Claude Desktop template section', () => {
    renderPage()
    expect(screen.getByText('Claude Desktop Template')).toBeInTheDocument()
    expect(screen.getByText('MCP server URL:')).toBeInTheDocument()
  })

  it('renders available tools section', () => {
    renderPage()
    expect(screen.getByText('Available Tools')).toBeInTheDocument()
    expect(screen.getByText('get_profile')).toBeInTheDocument()
    expect(screen.getByText('list_organizations')).toBeInTheDocument()
  })

  it('shows empty state when no active tokens', () => {
    renderPage()
    expect(screen.getByText('No personal API tokens.')).toBeInTheDocument()
  })

  it('renders active tokens', () => {
    mockUseReadQuery.mockReturnValue({
      data: {
        listApiTokens: [
          {
            id: 'tok-1',
            name: 'My Token',
            organizationId: null,
            revoked: false,
            createdAt: null,
            lastUsedAt: null,
            expiresAt: null,
          },
        ],
      },
    })
    renderPage()
    expect(screen.getByText('My Token')).toBeInTheDocument()
  })

  it('opens create modal on button click', async () => {
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: /create token/i }))
    expect(screen.getByPlaceholderText('MacBook Pro CLI')).toBeInTheDocument()
    expect(
      screen.getByText('This token authenticates as your personal user account.'),
    ).toBeInTheDocument()
  })

  it('shows inline token display after successful creation', async () => {
    mockGenerateToken.mockResolvedValue({
      data: { generateApiToken: { token: 'tok_abc123' } },
    })
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: /create token/i }))
    const nameInput = screen.getByPlaceholderText('MacBook Pro CLI')
    await userEvent.type(nameInput, 'My Key')
    await userEvent.type(screen.getByLabelText(/current password/i), 'MyPassword123!')
    await userEvent.click(submitButton())
    expect(await screen.findByTestId('new-token-display')).toBeInTheDocument()
    expect(screen.getByText(/Token Created: My Key/)).toBeInTheDocument()
    // The password goes with the request: the API issues no token without it.
    expect(mockGenerateToken).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: {
          input: { name: 'My Key' },
          confirmation: { currentPassword: 'MyPassword123!' },
        },
      }),
    )
  })

  it('does not send the request until the current password is typed', async () => {
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: /create token/i }))
    await userEvent.type(screen.getByPlaceholderText('MacBook Pro CLI'), 'My Key')

    expect(submitButton()).toBeDisabled()
    expect(mockGenerateToken).not.toHaveBeenCalled()
  })

  it('asks an account with no password for a code mailed to it instead', async () => {
    mockUseGlobalCtx.mockReturnValue({
      user: { id: 'user-1', isSuperAdmin: false, hasPassword: false },
    })
    mockRequestCode.mockResolvedValue({ data: { requestAccountConfirmationCode: true } })
    mockGenerateToken.mockResolvedValue({
      data: { generateApiToken: { token: 'tok_abc123' } },
    })
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: /create token/i }))
    await userEvent.type(screen.getByPlaceholderText('MacBook Pro CLI'), 'My Key')

    expect(screen.queryByLabelText(/current password/i)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /email me a code/i }))
    expect(mockRequestCode).toHaveBeenCalled()
    await userEvent.type(screen.getByLabelText(/confirmation code/i), '482913')
    await userEvent.click(submitButton())

    expect(mockGenerateToken).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: { input: { name: 'My Key' }, confirmation: { emailCode: '482913' } },
      }),
    )
  })

  it('shows revoked tokens in collapsible section', () => {
    mockUseReadQuery.mockReturnValue({
      data: {
        listApiTokens: [
          {
            id: 'tok-2',
            name: 'Old Token',
            organizationId: null,
            revoked: true,
            createdAt: null,
            lastUsedAt: null,
            expiresAt: null,
          },
        ],
      },
    })
    renderPage()
    expect(screen.getByText(/Revoked Tokens \(1\)/)).toBeInTheDocument()
  })
})
