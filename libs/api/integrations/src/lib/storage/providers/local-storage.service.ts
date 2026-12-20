import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PublicUrlService } from '@nestled-template/api/config'
import { IStorageService, UploadOptions, UploadResult } from '../interfaces'
import {
  isInsideOrEqual,
  resolveInsideStorageRoot,
  safeStorageObjectParts,
  UnsafeStoragePathError,
} from '../storage-path'
import { signLocalUpload } from '../local-upload-signature'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { v4 as uuidv4 } from 'uuid'

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

function unusablePath(): UnsafeStoragePathError {
  return new UnsafeStoragePathError('Storage path cannot be used')
}

/**
 * ⚠️ WARNING: FOR DEVELOPMENT ONLY
 * Files will be lost on deployment restart (Heroku, Railway, Docker, etc.)
 * For production, use: S3, Cloudinary, ImageKit, or GCS
 */
@Injectable()
export class LocalStorageService implements IStorageService, OnModuleInit {
  private readonly logger = new Logger(LocalStorageService.name)
  private readonly storagePath: string
  private readonly baseUrl: string
  private readonly isActiveProvider: boolean

  constructor(
    private readonly configService: ConfigService,
    private readonly publicUrl: PublicUrlService,
  ) {
    this.storagePath = this.configService.get<string>('LOCAL_STORAGE_PATH', './uploads')
    // Reading the raw API_URL env key is not enough: it is only public when explicitly set to a
    // public origin — an explicit bind address stays a bind address, and an unset value is
    // defaulted from HOST/PORT down to loopback. There is no request at construction
    // time, so this is the config-or-localhost path of the precedence chain.
    this.baseUrl = this.publicUrl.origin()
    this.isActiveProvider = this.configService.get<string>('STORAGE_PROVIDER', 'local') === 'local'
  }

  async onModuleInit() {
    // Only initialize and warn if local storage is the active provider
    if (!this.isActiveProvider) {
      return
    }
    await this.ensureDirectory(this.storagePath)
    this.logger.warn('⚠️  WARNING: Using local storage - files will be lost on restart!')
    this.logger.warn(
      '⚠️  For production, set STORAGE_PROVIDER to: s3, cloudinary, imagekit, or gcs',
    )
  }

  private async ensureDirectory(dirPath: string): Promise<void> {
    try {
      await fs.access(dirPath)
    } catch {
      await fs.mkdir(dirPath, { recursive: true })
    }
  }

  /**
   * The absolute path of a stored file, refused unless it is inside the storage root. Containment
   * only: a file stored under a folder that today's upload rules would not accept is still
   * readable and deletable, as long as it never leaves the root.
   */
  private resolveStoredPath(providerFileId: string): string {
    return resolveInsideStorageRoot(this.storagePath, providerFileId)
  }

  /**
   * Refuses a path that leaves the storage root through a symbolic link. `target` is already
   * inside the root as written; this resolves links in the deepest part of it that exists and
   * checks the result is still inside the root's real path. The part that does not exist yet has
   * no links to follow.
   */
  private async assertNoLinkOutOfRoot(target: string): Promise<void> {
    const root = path.resolve(this.storagePath)
    let realRoot: string
    try {
      realRoot = await fs.realpath(root)
    } catch (error) {
      if (isMissing(error)) return // no root yet, so nothing under it either
      throw error
    }

    let current = target
    while (current !== root && isInsideOrEqual(root, current)) {
      let real: string
      try {
        real = await fs.realpath(current)
      } catch (error) {
        // Anything but "not there yet" (a link loop, say) is a path that cannot be used.
        if (!isMissing(error)) throw unusablePath()
        current = path.dirname(current)
        continue
      }
      if (!isInsideOrEqual(realRoot, real)) {
        throw new UnsafeStoragePathError('Storage path leaves the storage root through a link')
      }
      return
    }
  }

  async upload(buffer: Buffer, options: UploadOptions): Promise<UploadResult> {
    // The folder and file name become a filesystem path, so neither is taken as given, whoever
    // the caller is: the folder must pass the allowlist and the name is rebuilt from safe parts.
    // A public file is served to anyone who has its URL, so the name carries a full random UUID.
    const { folder, stem, extension } = safeStorageObjectParts(options)
    const uniqueFilename = `${stem}-${uuidv4()}${extension}`
    const relativeFilePath = folder ? `${folder}/${uniqueFilename}` : uniqueFilename
    const filePath = this.resolveStoredPath(relativeFilePath)

    // Checked before anything is created (a link among the existing folders must not get a
    // directory made outside the root) and again once the directory exists.
    const directory = path.dirname(filePath)
    await fs.mkdir(this.storagePath, { recursive: true })
    await this.assertNoLinkOutOfRoot(directory)
    try {
      await fs.mkdir(directory, { recursive: true })
    } catch {
      // A dangling link or a file where a folder should be: no errno text for the caller.
      throw unusablePath()
    }
    await this.assertNoLinkOutOfRoot(directory)

    // `wx` never follows or replaces an existing entry at the destination.
    await fs.writeFile(filePath, buffer, { flag: 'wx' })
    const stats = await fs.stat(filePath)

    return {
      id: uuidv4(),
      provider: 'local',
      providerFileId: relativeFilePath,
      url: `${this.baseUrl}/uploads/${relativeFilePath}`,
      publicUrl: options.isPublic ? `${this.baseUrl}/uploads/${relativeFilePath}` : undefined,
      filename: uniqueFilename,
      mimeType: options.mimeType,
      size: stats.size,
      folder,
      width: options.width,
      height: options.height,
      metadata: options.metadata,
    }
  }

  async delete(providerFileId: string): Promise<void> {
    const filePath = this.resolveStoredPath(providerFileId)
    // The parent only: unlink removes a link itself, never what it points to.
    await this.assertNoLinkOutOfRoot(path.dirname(filePath))
    try {
      await fs.unlink(filePath)
    } catch (error) {
      // Ignore ENOENT (file not found) errors, throw others
      if (!isMissing(error)) throw error
    }
  }

  async getUrl(providerFileId: string): Promise<string> {
    await this.assertNoLinkOutOfRoot(this.resolveStoredPath(providerFileId))
    return `${this.baseUrl}/uploads/${providerFileId}`
  }

  async getSignedUrl(providerFileId: string, expiresIn: number): Promise<string> {
    const secret = this.configService.get<string>('JWT_SECRET')
    if (!secret) throw new Error('JWT_SECRET is not set, so a local file link cannot be signed')
    // Signed as the route reads it back: an older key may hold `a//b`, which is requested as `a/b`.
    const filePath = path
      .relative(path.resolve(this.storagePath), this.resolveStoredPath(providerFileId))
      .split(path.sep)
      .join('/')
    await this.assertNoLinkOutOfRoot(this.resolveStoredPath(filePath))
    // The route decodes the path it is asked for, so each segment is encoded: a `#`, `?` or `%` in a
    // file name would otherwise cut the link short or name another file.
    const urlPath = filePath.split('/').map(encodeURIComponent).join('/')
    return `${this.baseUrl}/uploads/${urlPath}?${signLocalUpload(secret, filePath, expiresIn)}`
  }

  async exists(providerFileId: string): Promise<boolean> {
    try {
      const filePath = this.resolveStoredPath(providerFileId)
      await this.assertNoLinkOutOfRoot(filePath)
      await fs.access(filePath)
      return true
    } catch {
      return false
    }
  }

  getProviderName(): string {
    return 'local'
  }
}
