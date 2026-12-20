import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { randomUUID } from 'node:crypto'
import { PublicUrlService } from '@nestled-template/api/config'
import {
  assertSafeStorageFolder,
  detectStorageFileType,
  isSignedLocalUpload,
  parseStorageFileTypeList,
  safeStorageFilenameStem,
  STORAGE_IMAGE_TYPE_IDS,
  StorageFolderLimits,
  UnsafeStoragePathError,
} from '@nestled-template/api/integrations'
import { StoredFile, StorageProvider } from '@nestled-template/api/prisma'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { StorageFactory } from './storage.factory'
import { FileUpload } from 'graphql-upload-minimal'

/**
 * Storage Orchestrator Service
 * High-level file management with database persistence
 *
 * This service:
 * 1. Accepts file uploads via GraphQL
 * 2. Uploads to the configured storage provider
 * 3. Persists file metadata to database
 * 4. Provides convenient methods for common upload scenarios
 */
// Bounds for a signed URL's lifetime, in seconds. The expiry comes from the client (the
// getSignedUrl query's expiresIn), so it is clamped: a URL that lives for years is a permanent
// link to a private file that cannot be revoked.
export const SIGNED_URL_MIN_EXPIRY_SECONDS = 60
export const SIGNED_URL_MAX_EXPIRY_SECONDS = 24 * 60 * 60
export const SIGNED_URL_DEFAULT_EXPIRY_SECONDS = 60 * 60

/**
 * The public file route's redirect: how long the signed URL behind it works, and how long a browser
 * may reuse the redirect. The gap is the least time a reused redirect still has left.
 */
export const PUBLIC_FILE_URL_EXPIRY_SECONDS = 5 * 60
export const PUBLIC_FILE_REDIRECT_MAX_AGE_SECONDS = 4 * 60

/** A requested signed URL lifetime clamped to 60 s..24 h; 1 h when absent or not a number. */
export function clampSignedUrlExpiry(expiresIn: number | null | undefined): number {
  if (expiresIn === null || expiresIn === undefined || !Number.isFinite(expiresIn)) {
    return SIGNED_URL_DEFAULT_EXPIRY_SECONDS
  }
  return Math.min(
    SIGNED_URL_MAX_EXPIRY_SECONDS,
    Math.max(SIGNED_URL_MIN_EXPIRY_SECONDS, Math.trunc(expiresIn)),
  )
}

/** The folder every file sent through the uploadFile mutation is stored under, per user. */
export const USER_FILES_FOLDER = 'user_files'

// How much of a path the client may add below its own folder, and how long a stored original
// name may be.
const CLIENT_FOLDER_LIMITS = { maxSegments: 4, maxLength: 128 }
const ORIGINAL_NAME_MAX_LENGTH = 255

/** The client's file name as a display label: no directory part, no control characters. */
function displayName(filename: string | null | undefined): string {
  const lastSegment =
    String(filename ?? '')
      .split(/[/\\]/)
      .pop() ?? ''
  const printable = [...lastSegment]
    .filter(char => {
      const code = char.codePointAt(0) ?? 0
      return code >= 0x20 && code !== 0x7f
    })
    .join('')
    .slice(0, ORIGINAL_NAME_MAX_LENGTH)

  return printable || 'file'
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name)
  private readonly allowedUploadTypes: readonly string[]

  constructor(
    private readonly prisma: ApiCoreDataAccessService,
    private readonly storageFactory: StorageFactory,
    private readonly configService: ConfigService,
    private readonly publicUrl: PublicUrlService,
  ) {
    // Unset or blank means the default: raster images, which is all the template itself uploads.
    // An unknown name throws here, at startup, instead of quietly allowing less or more.
    const configured = configService.get<string>('STORAGE_ALLOWED_UPLOAD_TYPES')
    this.allowedUploadTypes = configured?.trim()
      ? parseStorageFileTypeList(configured)
      : STORAGE_IMAGE_TYPE_IDS
  }

  /**
   * Upload a file a client sent through the uploadFile mutation.
   *
   * The client never chooses where the file lands. It is stored under `user_files/<userId>`, and
   * the optional client folder is only a sub-folder below that: a relative path of up to four
   * segments of letters, digits, underscores and hyphens, 128 characters in all. The user id is a
   * path segment too, so it must itself be 1 to 64 of those characters (a UUID is).
   */
  async uploadUserFile(
    fileUpload: FileUpload,
    userId: string,
    clientFolder?: string | null,
  ): Promise<StoredFile> {
    const subFolder = this.checkedFolder(clientFolder, CLIENT_FOLDER_LIMITS)
    const base = `${USER_FILES_FOLDER}/${this.idSegment(userId)}`

    return this.uploadFile(fileUpload, userId, {
      folder: subFolder ? `${base}/${subFolder}` : base,
    })
  }

  /**
   * Upload a file and persist metadata to database.
   *
   * `options.folder` is for server-side callers and must come from server-side values. It is
   * still held to the storage folder allowlist, for every provider. The file's type is decided
   * from its content and must be in `options.allowedTypes` (default: STORAGE_ALLOWED_UPLOAD_TYPES);
   * the stored name, extension and MIME type are built here, never taken from the client.
   */
  async uploadFile(
    fileUpload: FileUpload,
    userId: string,
    options?: {
      folder?: string
      organizationId?: string
      metadata?: Record<string, unknown>
      isPublic?: boolean
      allowedTypes?: readonly string[]
    },
  ): Promise<StoredFile> {
    const { createReadStream, filename } = fileUpload
    const folder = this.checkedFolder(options?.folder)

    // Convert stream to buffer
    const buffer = await this.streamToBuffer(createReadStream())

    const allowedTypes = options?.allowedTypes ?? this.allowedUploadTypes
    const fileType = detectStorageFileType(buffer, filename)
    if (!fileType || !allowedTypes.includes(fileType.id)) {
      throw new BadRequestException(
        `This file type is not allowed. Allowed types: ${allowedTypes.join(', ')}`,
      )
    }

    const storageProvider = this.storageFactory.getStorageProvider()
    const isPublic = options?.isPublic ?? false

    // Upload to storage provider. A provider refuses a path it cannot use safely (a folder that
    // leaves the storage root through a link, for one): that is the caller's 400, with no detail.
    const uploadResult = await storageProvider
      .upload(buffer, {
        filename: `${safeStorageFilenameStem(filename)}.${fileType.extension}`,
        mimeType: fileType.mimeType,
        folder,
        isPublic,
        userId,
        organizationId: options?.organizationId,
        metadata: options?.metadata,
      })
      .catch((error: unknown) => {
        if (error instanceof UnsafeStoragePathError) {
          throw new BadRequestException('Invalid folder')
        }
        throw error
      })

    // A private bucket has no permanent object URL, so the row keeps the API's own file route,
    // which needs the row's id. For a file that is not public that route answers 404: it is read
    // through getSignedUrl.
    const id = randomUUID()
    const fileRoute = this.publicUrl.apiUrl(`/files/${id}`)
    const url = uploadResult.url ?? fileRoute

    // Persist to database
    const upload = await this.prisma.storedFile.create({
      data: {
        id,
        isPublic,
        provider: this.mapProviderNameToEnum(uploadResult.provider),
        providerFileId: uploadResult.providerFileId,
        folder: uploadResult.folder,
        filename: uploadResult.filename,
        originalName: displayName(filename),
        mimeType: uploadResult.mimeType,
        size: uploadResult.size,
        url,
        publicUrl: isPublic ? (uploadResult.publicUrl ?? url) : null,
        width: uploadResult.width,
        height: uploadResult.height,
        metadata: uploadResult.metadata,
        userId,
        organizationId: options?.organizationId,
      },
    })

    this.logger.log(`File uploaded successfully: ${upload.id} (${upload.filename})`)

    return upload
  }

  /**
   * Upload user avatar
   * Folder structure: user_avatars/{userId}/filename.ext
   * Uses FK pointer (user.avatarId) — deletes the exact old file, no metadata filtering
   */
  async uploadUserAvatar(fileUpload: FileUpload, userId: string): Promise<StoredFile> {
    // Read the current avatar FK before uploading
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { avatarId: true },
    })

    // Upload new avatar first to prevent data loss if upload fails
    const newAvatar = await this.uploadFile(fileUpload, userId, {
      folder: `user_avatars/${this.idSegment(userId)}`,
      isPublic: true,
      allowedTypes: STORAGE_IMAGE_TYPE_IDS,
    })

    // Point the FK to the new file
    await this.prisma.user.update({ where: { id: userId }, data: { avatarId: newAvatar.id } })

    // Delete the old avatar file after the FK is updated
    if (user?.avatarId) {
      const oldFile = await this.prisma.storedFile.findUnique({ where: { id: user.avatarId } })
      if (oldFile) {
        try {
          const storageProvider = this.storageFactory.getProviderByName(
            oldFile.provider.toLowerCase(),
          )
          await storageProvider.delete(oldFile.providerFileId)
        } catch (error) {
          this.logger.warn(`Failed to delete old user avatar from provider: ${error}`)
        }
        await this.prisma.storedFile.delete({ where: { id: oldFile.id } })
      }
    }

    return newAvatar
  }

  /**
   * Upload organization logo
   * Folder structure: org_avatars/{organizationId}/filename.ext
   * Uses FK pointer (organization.logoId) — deletes the exact old file, no metadata filtering
   * Requires the user to be an Owner or Admin of the organization
   */
  async uploadOrganizationLogo(
    fileUpload: FileUpload,
    userId: string,
    organizationId: string,
  ): Promise<StoredFile> {
    await this.assertOrgAdminOrOwner(userId, organizationId)

    // Read the current logo FK before uploading
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { logoId: true },
    })

    // Upload new logo first to prevent data loss if upload fails
    const newLogo = await this.uploadFile(fileUpload, userId, {
      folder: `org_avatars/${this.idSegment(organizationId)}`,
      organizationId,
      isPublic: true,
      allowedTypes: STORAGE_IMAGE_TYPE_IDS,
    })

    // Point the FK to the new file
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { logoId: newLogo.id },
    })

    // Delete the old logo file after the FK is updated
    if (org?.logoId) {
      const oldFile = await this.prisma.storedFile.findUnique({ where: { id: org.logoId } })
      if (oldFile) {
        try {
          const storageProvider = this.storageFactory.getProviderByName(
            oldFile.provider.toLowerCase(),
          )
          await storageProvider.delete(oldFile.providerFileId)
        } catch (error) {
          this.logger.warn(`Failed to delete old organization logo from provider: ${error}`)
        }
        await this.prisma.storedFile.delete({ where: { id: oldFile.id } })
      }
    }

    return newLogo
  }

  /**
   * Delete a file from storage and database
   * Uses the correct provider per file and is resilient to provider errors
   */
  async deleteFile(uploadId: string, userId: string): Promise<void> {
    const upload = await this.prisma.storedFile.findUnique({
      where: { id: uploadId },
    })

    if (!upload) {
      throw new NotFoundException(`Upload not found: ${uploadId}`)
    }

    // Verify user owns the file
    if (upload.userId !== userId) {
      throw new NotFoundException(`Upload not found: ${uploadId}`)
    }

    // Use the correct provider for this specific file, not the default
    const providerName = upload.provider.toLowerCase()
    const storageProvider = this.storageFactory.getProviderByName(providerName)

    // Try to delete from provider, but don't fail if it errors
    try {
      await storageProvider.delete(upload.providerFileId)
    } catch (error) {
      this.logger.warn(
        `Failed to delete file ${uploadId} from storage provider ${upload.provider}: ${error}. ` +
          `Proceeding with database deletion.`,
      )
    }

    // Always delete from database
    await this.prisma.storedFile.delete({
      where: { id: uploadId },
    })

    this.logger.log(`File deleted successfully: ${uploadId}`)
  }

  /**
   * Get all files for a user
   */
  async getUserFiles(userId: string, limit = 50, offset = 0): Promise<StoredFile[]> {
    return this.prisma.storedFile.findMany({
      where: { userId },
      take: limit,
      skip: offset,
      orderBy: { createdAt: 'desc' },
    })
  }

  /**
   * Get all files for an organization
   */
  async getOrganizationFiles(
    organizationId: string,
    userId: string,
    limit = 50,
    offset = 0,
  ): Promise<StoredFile[]> {
    // The organization id comes from the caller, so membership has to be proven here — without it
    // any authenticated user can list any organization's files by supplying its id.
    if (!(await this.isOrganizationMember(organizationId, userId))) {
      throw new ForbiddenException('You are not a member of that organization')
    }

    return this.prisma.storedFile.findMany({
      where: { organizationId },
      take: limit,
      skip: offset,
      orderBy: { createdAt: 'desc' },
    })
  }

  /**
   * Remove the user's avatar — nulls avatarId and deletes the file
   */
  async removeUserAvatar(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { avatarId: true },
    })
    if (!user?.avatarId) return

    const file = await this.prisma.storedFile.findUnique({ where: { id: user.avatarId } })

    // Null the FK first so onDelete: SetNull doesn't race with our explicit delete
    await this.prisma.user.update({ where: { id: userId }, data: { avatarId: null } })

    if (file) {
      try {
        const storageProvider = this.storageFactory.getProviderByName(file.provider.toLowerCase())
        await storageProvider.delete(file.providerFileId)
      } catch (error) {
        this.logger.warn(`Failed to delete user avatar from provider: ${error}`)
      }
      await this.prisma.storedFile.delete({ where: { id: file.id } })
    }
  }

  /**
   * Remove an organization's logo — requires Owner or Admin membership
   * Nulls logoId and deletes the file
   */
  async removeOrganizationLogo(organizationId: string, userId: string): Promise<void> {
    await this.assertOrgAdminOrOwner(userId, organizationId)

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { logoId: true },
    })
    if (!org?.logoId) return

    const file = await this.prisma.storedFile.findUnique({ where: { id: org.logoId } })

    // Null the FK first
    await this.prisma.organization.update({ where: { id: organizationId }, data: { logoId: null } })

    if (file) {
      try {
        const storageProvider = this.storageFactory.getProviderByName(file.provider.toLowerCase())
        await storageProvider.delete(file.providerFileId)
      } catch (error) {
        this.logger.warn(`Failed to delete organization logo from provider: ${error}`)
      }
      await this.prisma.storedFile.delete({ where: { id: file.id } })
    }
  }

  /** Membership, any role. Listing an organization's files is not an admin action. */
  private async isOrganizationMember(organizationId: string, userId: string): Promise<boolean> {
    const membership = await this.prisma.organizationMember.findFirst({
      where: { userId, organizationId },
      select: { id: true },
    })

    return membership !== null
  }

  /**
   * May this user be handed the bytes of this file?
   *
   * Owner, or a member of the organization the file belongs to — nothing else. A file owned by
   * neither is unreachable by design: default-deny beats guessing at intent.
   *
   * Deliberately NOT keyed on publicUrl. A file that already has a public URL needs no signed one,
   * and treating "has a public URL" as "anyone may sign it" would make the check depend on a field
   * that exists to describe delivery, not entitlement.
   */
  private async canReadFile(
    upload: { userId: string | null; organizationId: string | null },
    userId: string,
  ): Promise<boolean> {
    if (upload.userId && upload.userId === userId) return true
    if (upload.organizationId) return this.isOrganizationMember(upload.organizationId, userId)

    return false
  }

  /**
   * Assert the user is an Owner or Admin of the given organization.
   * Throws ForbiddenException if not.
   */
  private async assertOrgAdminOrOwner(userId: string, organizationId: string): Promise<void> {
    const membership = await this.prisma.organizationMember.findFirst({
      where: { userId, organizationId },
      select: { role: { select: { name: true } } },
    })

    if (!membership) {
      throw new ForbiddenException('You are not a member of this organization')
    }

    const roleName = membership.role.name
    if (roleName !== 'Owner' && roleName !== 'Admin') {
      throw new ForbiddenException('Only Owners and Admins can manage the organization logo')
    }
  }

  /**
   * Get a signed URL for temporary access to a private file.
   *
   * A signed URL is a bearer credential for the file's bytes, so the caller must be entitled to the
   * file itself: they own it, or it belongs to an organization they are a member of. There is no
   * exception for files that also have a public URL — see canReadFile.
   *
   * Not-found rather than forbidden on a failed check, matching deleteFile — a caller probing ids
   * should not learn which ones exist.
   */
  async getSignedUrl(uploadId: string, userId: string, expiresIn?: number | null): Promise<string> {
    const upload = await this.prisma.storedFile.findUnique({
      where: { id: uploadId },
    })

    if (!upload) {
      throw new NotFoundException(`Upload not found: ${uploadId}`)
    }

    if (!(await this.canReadFile(upload, userId))) {
      throw new NotFoundException(`Upload not found: ${uploadId}`)
    }

    const providerName = upload.provider.toLowerCase()
    const storageProvider = this.storageFactory.getProviderByName(providerName)
    return storageProvider.getSignedUrl(upload.providerFileId, clampSignedUrlExpiry(expiresIn), {
      isPublic: upload.isPublic,
      mimeType: upload.mimeType,
    })
  }

  /**
   * A short-lived URL for a file that was uploaded as public (avatars, logos), for anyone who has
   * its id. Not found for an unknown id and for a file that is not public, with the same answer.
   */
  async getPublicFileUrl(storedFileId: string): Promise<string> {
    const file = await this.prisma.storedFile.findUnique({
      where: { id: storedFileId },
      select: { isPublic: true, mimeType: true, provider: true, providerFileId: true },
    })
    if (!file?.isPublic) throw new NotFoundException('File not found')

    return this.storageFactory
      .getProviderByName(file.provider.toLowerCase())
      .getSignedUrl(file.providerFileId, PUBLIC_FILE_URL_EXPIRY_SECONDS, {
        isPublic: true,
        mimeType: file.mimeType,
      })
  }

  /** Whether the local `/uploads` route may serve this file: a signed link, or a public file. */
  async mayServeLocalUpload(filePath: string, query: Record<string, unknown>): Promise<boolean> {
    const secret = this.configService.get<string>('JWT_SECRET')
    if (isSignedLocalUpload(secret, filePath, query)) return true

    const file = await this.prisma.storedFile.findFirst({
      where: { provider: StorageProvider.LOCAL, providerFileId: filePath, isPublic: true },
      select: { id: true },
    })
    return file !== null
  }

  /**
   * A user or organization id as one folder segment. Ids are UUIDs, which qualify; an id that is
   * empty or is not a single allowlisted segment is refused rather than allowed to shape a path.
   */
  private idSegment(id: string): string {
    const segment = this.checkedFolder(id, { maxSegments: 1 })
    if (!segment) throw new BadRequestException('Invalid id for a storage folder')
    return segment
  }

  /** The folder when it passes the storage folder allowlist; a 400 otherwise. */
  private checkedFolder(
    folder: string | null | undefined,
    limits?: StorageFolderLimits,
  ): string | undefined {
    try {
      return assertSafeStorageFolder(folder, limits)
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid folder')
    }
  }

  /**
   * Helper: Convert ReadStream to Buffer
   */
  private async streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      stream.on('data', chunk => chunks.push(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(Buffer.concat(chunks)))
    })
  }

  /**
   * Helper: Map provider name string to Prisma enum
   */
  private mapProviderNameToEnum(providerName: string): StorageProvider {
    const upperName = providerName.toUpperCase()
    if (upperName in StorageProvider) {
      return StorageProvider[upperName as keyof typeof StorageProvider]
    }
    throw new Error(`Unknown storage provider: ${providerName}`)
  }
}
