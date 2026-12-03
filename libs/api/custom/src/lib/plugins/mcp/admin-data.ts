import { hkdfSync } from 'node:crypto'
import {
  createMcpAdminDataTools,
  type McpAdminAuditRecord,
  type McpAdminDataPolicy,
  type McpToolRegistrar,
} from '@nestledjs/mcp'
import { Logger } from '@nestjs/common'
import type { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import type { Prisma } from '@nestled-template/api/prisma'
import { DATABASE_MODELS } from '@nestled-template/shared/sdk'

/** The HKDF `info` the confirm-token key is derived under; change it to void every open token. */
const CONFIRM_KEY_INFO = 'nestled-mcp-admin-confirm/v1'

/**
 * What this app adds to the package's non-removable defaults (credential models hidden; auth
 * history and the identity tables Email and Invite read-only; secret-looking field names
 * redacted). Add to `readOnlyModels` every table a sign-in, reset, invitation or verification
 * flow looks a person up by, and to `redactFields` any credential the default name pattern
 * misses: writing an identity row is an account takeover whatever its fields are called.
 */
export const TEMPLATE_ADMIN_DATA_POLICY: McpAdminDataPolicy = {
  hiddenModels: [],
  readOnlyModels: [],
  redactFields: [],
  unredactFields: [],
}

/** The confirm-token key: 32 bytes derived from JWT_SECRET, never the secret itself. */
export function adminDataConfirmSecret(jwtSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', jwtSecret, '', CONFIRM_KEY_INFO, 32))
}

/** One AuditLog row for one write the data tools made. */
export function toAuditLogRow(record: McpAdminAuditRecord): Prisma.AuditLogCreateManyInput {
  const changes: Record<string, unknown> = {
    source: 'mcp-admin',
    tokenId: record.tokenId,
    fields: record.fields,
  }
  if (record.batchId) changes['batchId'] = record.batchId
  if (record.before) changes['before'] = record.before
  return {
    entityType: record.model,
    entityId: record.recordId,
    action: `mcp-admin.${record.operation}`,
    userId: record.userId,
    organizationId: null,
    changes: changes as Prisma.InputJsonValue,
  }
}

/**
 * The superadmin data tools from @nestledjs/mcp, over this API's database: the generator's
 * DATABASE_MODELS as the catalog (no `@skipCrud` model, no `@graphqlOmit` field), writes audited
 * to AuditLog in the write's own transaction, and the superadmin check read fresh on every call.
 *
 * Registered only for a platform superadmin's minted admin token (scope `admin:data`, and
 * `admin:data:write` for writes); see ApiTokensService.mintAdminDataToken. Returns no registrar
 * when there is no JWT_SECRET to derive the confirm key from.
 */
export function templateAdminDataTools(
  data: ApiCoreDataAccessService,
  jwtSecret: string | undefined,
): McpToolRegistrar | null {
  if (!jwtSecret) {
    new Logger('McpAdminData').warn('JWT_SECRET is not set; the MCP admin data tools are off')
    return null
  }
  const logger = new Logger('McpAdminData')
  return createMcpAdminDataTools({
    models: DATABASE_MODELS,
    client: data,
    isPlatformSuperAdmin: async userId => {
      const user = await data.user.findUnique({
        where: { id: userId },
        select: { isSuperAdmin: true, isActive: true },
      })
      return Boolean(user?.isSuperAdmin) && user?.isActive !== false
    },
    writeAudit: async (tx, records) => {
      await (tx as Prisma.TransactionClient).auditLog.createMany({
        data: records.map(toAuditLogRow),
      })
    },
    confirmSecret: adminDataConfirmSecret(jwtSecret),
    policy: TEMPLATE_ADMIN_DATA_POLICY,
    logger: { log: message => logger.log(message), warn: message => logger.warn(message) },
  })
}
