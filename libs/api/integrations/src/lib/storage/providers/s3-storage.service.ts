import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { isPrivateS3Bucket } from '@nestled-template/api/config'
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { IStorageService, UploadOptions, UploadResult } from '../interfaces'
import { safeStorageObjectParts } from '../storage-path'
import { v4 as uuidv4 } from 'uuid'

/**
 * AWS S3 Storage Provider
 * Supports AWS S3 and S3-compatible services (MinIO, DigitalOcean Spaces, etc.)
 *
 * Required environment variables:
 * - AWS_ACCESS_KEY_ID
 * - AWS_SECRET_ACCESS_KEY
 * - AWS_S3_BUCKET
 * - AWS_S3_REGION (default: us-east-1)
 *
 * Optional:
 * - AWS_S3_ENDPOINT (for S3-compatible services)
 * - AWS_S3_FORCE_PATH_STYLE (true for MinIO)
 * - AWS_S3_CDN_URL (base of permanent file URLs, for a bucket with public read)
 * - AWS_S3_PRIVATE (true/false; unset means private unless AWS_S3_CDN_URL is set)
 *
 * On a private bucket no ACL is ever sent and no object URL is ever returned: `url` and
 * `publicUrl` are left out of the upload result, and the only way to read an object is
 * getSignedUrl. StorageService then stores the API's own file route as the URL.
 */
@Injectable()
export class S3StorageService implements IStorageService, OnModuleInit {
  private readonly logger = new Logger(S3StorageService.name)
  private readonly s3Client!: S3Client
  private readonly bucket!: string
  private readonly region: string
  private readonly cdnUrl?: string
  private readonly isPrivateBucket: boolean
  private readonly isActiveProvider: boolean

  constructor(private readonly configService: ConfigService) {
    const storageProvider = this.configService.get<string>('STORAGE_PROVIDER', 'local')
    this.isActiveProvider = storageProvider === 's3'
    const accessKeyId = this.configService.get<string>('AWS_ACCESS_KEY_ID')
    const secretAccessKey = this.configService.get<string>('AWS_SECRET_ACCESS_KEY')
    const bucket = this.configService.get<string>('AWS_S3_BUCKET')
    this.region = this.configService.get<string>('AWS_S3_REGION', 'us-east-1')
    const endpoint = this.configService.get<string>('AWS_S3_ENDPOINT')
    const forcePathStyle = this.configService.get<string>('AWS_S3_FORCE_PATH_STYLE') === 'true'
    this.cdnUrl = this.configService.get<string>('AWS_S3_CDN_URL')?.trim() || undefined
    this.isPrivateBucket = isPrivateS3Bucket(
      this.configService.get<string>('AWS_S3_PRIVATE'),
      this.cdnUrl,
    )

    // Configured but not the provider for new uploads: still set up, because files stored with it
    // earlier are read and deleted through it. Only the provider in use must be configured.
    if (!accessKeyId || !secretAccessKey || !bucket) {
      if (!this.isActiveProvider) return
      throw new Error(
        'AWS S3 credentials not configured. Required: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_S3_BUCKET',
      )
    }

    // After validation, we know these values are defined
    this.bucket = bucket
    this.s3Client = new S3Client({
      region: this.region,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
      endpoint,
      forcePathStyle,
      // The SDK otherwise adds a CRC32 checksum to every upload, and to a presigned upload URL it
      // is the checksum of an empty body. Not every S3-compatible service accepts either.
      ...(endpoint && {
        requestChecksumCalculation: 'WHEN_REQUIRED' as const,
        responseChecksumValidation: 'WHEN_REQUIRED' as const,
      }),
    })
  }

  async onModuleInit() {
    if (!this.isActiveProvider) return
    this.logger.log(
      `S3 Storage initialized: bucket=${this.bucket}, region=${this.region}, ` +
        `access=${this.isPrivateBucket ? 'private (signed URLs only)' : 'public URLs'}`,
    )
  }

  async upload(buffer: Buffer, options: UploadOptions): Promise<UploadResult> {
    // The folder and file name become part of the object key, so neither is taken as given.
    const { folder, stem: name, extension: ext } = safeStorageObjectParts(options)
    const uniqueFilename = `${name}-${uuidv4().split('-')[0]}${ext}`

    // Build the S3 key (path in bucket)
    const key = folder ? `${folder}/${uniqueFilename}` : uniqueFilename

    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: buffer,
      ContentType: options.mimeType,
      ...(!this.isPrivateBucket && { ACL: options.isPublic ? 'public-read' : 'private' }),
      Metadata: {
        ...(options.userId && { userId: options.userId }),
        ...(options.organizationId && { organizationId: options.organizationId }),
        ...(options.metadata && this.flattenMetadata(options.metadata)),
      },
      ...(options.width && { Metadata: { ...options.metadata, width: String(options.width) } }),
      ...(options.height && { Metadata: { ...options.metadata, height: String(options.height) } }),
    })

    await this.s3Client.send(command)

    const url = this.isPrivateBucket ? undefined : await this.getUrl(key)
    const publicUrl = options.isPublic ? url : undefined

    return {
      id: uuidv4(),
      provider: 's3',
      providerFileId: key,
      url,
      publicUrl,
      filename: uniqueFilename,
      mimeType: options.mimeType,
      size: buffer.length,
      folder,
      width: options.width,
      height: options.height,
      metadata: options.metadata,
    }
  }

  async delete(providerFileId: string): Promise<void> {
    const command = new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: providerFileId,
    })

    try {
      await this.s3Client.send(command)
    } catch (error) {
      this.logger.error(`Failed to delete file from S3: ${providerFileId}`, error)
      throw error
    }
  }

  async getUrl(providerFileId: string): Promise<string> {
    if (this.isPrivateBucket) {
      throw new Error('A private bucket has no permanent object URLs: use getSignedUrl')
    }

    // Use CDN URL if configured
    if (this.cdnUrl) {
      return `${this.cdnUrl}/${providerFileId}`
    }

    // Use direct S3 URL
    const endpoint = this.configService.get<string>('AWS_S3_ENDPOINT')
    if (endpoint) {
      return `${endpoint}/${this.bucket}/${providerFileId}`
    }

    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${providerFileId}`
  }

  // A read URL: callers hand it to a browser to download or display a private object. Signing a
  // PutObjectCommand here would give a URL that only accepts an upload.
  async getSignedUrl(providerFileId: string, expiresIn: number): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: providerFileId,
    })

    return getSignedUrl(this.s3Client, command, { expiresIn })
  }

  async exists(providerFileId: string): Promise<boolean> {
    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucket,
        Key: providerFileId,
      })
      await this.s3Client.send(command)
      return true
    } catch (error) {
      // Check if error is NotFound (file doesn't exist)
      if (error && typeof error === 'object' && 'name' in error && error.name === 'NotFound') {
        return false
      }
      if (error && typeof error === 'object' && '$metadata' in error) {
        const metadata = error.$metadata as { httpStatusCode?: number }
        if (metadata.httpStatusCode === 404) {
          return false
        }
      }
      throw error
    }
  }

  getProviderName(): string {
    return 's3'
  }

  /**
   * Flatten metadata to string key-value pairs for S3
   * S3 metadata values must be strings
   */
  private flattenMetadata(metadata: Record<string, any>): Record<string, string> {
    const flattened: Record<string, string> = {}
    for (const [key, value] of Object.entries(metadata)) {
      if (value !== null && value !== undefined) {
        flattened[key] = typeof value === 'string' ? value : JSON.stringify(value)
      }
    }
    return flattened
  }
}
