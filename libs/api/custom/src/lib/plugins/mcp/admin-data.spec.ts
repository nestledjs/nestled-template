import { hkdfSync } from 'node:crypto'
import { DATABASE_MODELS } from '@nestled-template/shared/sdk'
import { buildAdminDataCatalog } from '@nestledjs/mcp'
import {
  adminDataConfirmSecret,
  TEMPLATE_ADMIN_DATA_POLICY,
  templateAdminDataTools,
  toAuditLogRow,
} from './admin-data'

describe('the template admin data tools', () => {
  it('maps a write to one AuditLog row, by the mcp-admin source', () => {
    expect(
      toAuditLogRow({
        operation: 'update_many',
        model: 'User',
        recordId: 'user-2',
        userId: 'admin-1',
        tokenId: 'token-1',
        fields: ['isActive'],
        before: { isActive: true },
        batchId: 'batch-1',
      }),
    ).toEqual({
      entityType: 'User',
      entityId: 'user-2',
      action: 'mcp-admin.update_many',
      userId: 'admin-1',
      organizationId: null,
      changes: {
        source: 'mcp-admin',
        tokenId: 'token-1',
        fields: ['isActive'],
        batchId: 'batch-1',
        before: { isActive: true },
      },
    })
    expect(
      toAuditLogRow({
        operation: 'create',
        model: 'Plan',
        recordId: 'plan-1',
        userId: 'admin-1',
        tokenId: 'token-1',
        fields: ['name'],
      }).changes,
    ).toEqual({ source: 'mcp-admin', tokenId: 'token-1', fields: ['name'] })
  })

  it('derives a 32-byte confirm key from JWT_SECRET with HKDF, never the secret itself', () => {
    const key = adminDataConfirmSecret('spec-jwt-secret')
    expect(key).toHaveLength(32)
    expect(
      key.equals(
        Buffer.from(hkdfSync('sha256', 'spec-jwt-secret', '', 'nestled-mcp-admin-confirm/v1', 32)),
      ),
    ).toBe(true)
    expect(key.toString('utf8')).not.toContain('spec-jwt-secret')
  })

  it('is off without a JWT_SECRET', () => {
    expect(templateAdminDataTools({} as never, undefined)).toBeNull()
  })

  it('over the real catalog: hides no-CRUD models and never reads or writes a credential field', () => {
    const catalog = buildAdminDataCatalog(DATABASE_MODELS, TEMPLATE_ADMIN_DATA_POLICY)
    for (const hidden of ['UserSession', 'PasswordHistory', 'McpOAuthClient', 'PlatformRole']) {
      expect(catalog.models.has(hidden)).toBe(false)
    }
    const user = catalog.models.get('User')!
    for (const secret of [
      'password',
      'passwordResetToken',
      'twoFactorSecret',
      'twoFactorRecoveryCodes',
      'authGeneration',
      'validateEmailToken',
    ]) {
      expect(user.fields.has(secret) && user.fields.get(secret)!.readable).toBe(false)
    }
    expect(user.fields.get('isSuperAdmin')).toMatchObject({
      readable: true,
      writableOnUpdate: false,
    })
    // ApiToken is @skipCrud: not in the catalog at all, nor reachable from User.
    expect(catalog.models.has('ApiToken')).toBe(false)
    expect(user.fields.has('apiTokens')).toBe(false)
    expect(catalog.models.get('AuditLog')!.access).toBe('read-only')
    expect(catalog.models.get('SecurityEvent')!.access).toBe('read-only')
    // Sign-in, reset and OAuth find a user by any Email row, and an invitation's resend mails
    // its link to Invite.email: neither may be written, or a token could take over an account.
    for (const identity of ['Email', 'Invite']) {
      const model = catalog.models.get(identity)!
      expect(model.access).toBe('read-only')
      expect([...model.fields.values()].some(f => f.writableOnCreate || f.writableOnUpdate)).toBe(
        false,
      )
    }
    expect(catalog.models.get('Email')!.fields.has('verifyToken')).toBe(false)
  })
})
