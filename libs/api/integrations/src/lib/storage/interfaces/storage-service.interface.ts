import { UploadOptions } from './upload-options.interface'
import { UploadResult } from './upload-result.interface'

export interface SignedUrlOptions {
  /** The file was uploaded as public. A provider that stores public files differently signs it so. */
  isPublic?: boolean
  /** The stored file's type. Cloudinary's URL names the resource type (image, video or raw). */
  mimeType?: string
}

/**
 * Abstract interface for file storage providers
 * Implement this interface to add support for new storage backends
 */
export interface IStorageService {
  upload(buffer: Buffer, options: UploadOptions): Promise<UploadResult>
  delete(providerFileId: string): Promise<void>
  getUrl(providerFileId: string): Promise<string>
  getSignedUrl(
    providerFileId: string,
    expiresIn: number,
    options?: SignedUrlOptions,
  ): Promise<string>
  exists(providerFileId: string): Promise<boolean>
  getProviderName(): string
}
