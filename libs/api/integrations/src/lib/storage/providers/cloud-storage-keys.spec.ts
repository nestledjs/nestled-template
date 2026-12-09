import { ConfigService } from '@nestjs/config'
import { v2 as cloudinary } from 'cloudinary'
import { UnsafeStoragePathError } from '../storage-path'
import { CloudinaryStorageService } from './cloudinary-storage.service'
import { GcsStorageService } from './gcs-storage.service'
import { ImageKitStorageService } from './imagekit-storage.service'
import { S3StorageService } from './s3-storage.service'

/**
 * Each cloud provider builds its object key from the folder and file name it is given. These
 * tests call the providers directly, without StorageService in front, with hostile values.
 */
const HOSTILE_FOLDERS = ['../other-tenant', 'org_avatars/../../x', '/abs', String.raw`a\b`, 'a b']
const HOSTILE_FILENAME = String.raw`../../a/..\evil name?.#%.PNG`
const SAFE_NAME = /^evil_name-[0-9a-f]{8}$/
const body = Buffer.from('bytes')

interface Harness {
  name: string
  /** Uploads and returns the key the provider sent to its SDK. */
  upload(options: { folder?: string; filename: string }): Promise<string>
  sdkCalls(): number
}

function s3(): Harness {
  const service = new S3StorageService(
    new ConfigService({
      STORAGE_PROVIDER: 's3',
      AWS_ACCESS_KEY_ID: 'test-access-key-id',
      AWS_SECRET_ACCESS_KEY: 'test-secret-access-key',
      AWS_S3_BUCKET: 'test-bucket',
    }),
  )
  const send = jest.fn().mockResolvedValue({})
  ;(service as any).s3Client.send = send
  return {
    name: 's3',
    sdkCalls: () => send.mock.calls.length,
    async upload(options) {
      const result = await service.upload(body, { ...options, mimeType: 'image/png' })
      expect(send.mock.calls[0][0].input.Key).toBe(result.providerFileId)
      return result.providerFileId
    },
  }
}

function gcs(): Harness {
  const service = new GcsStorageService(
    new ConfigService({ STORAGE_PROVIDER: 'gcs', GCS_PROJECT_ID: 'p', GCS_BUCKET: 'b' }),
  )
  const save = jest.fn().mockResolvedValue(undefined)
  const file = jest.fn().mockReturnValue({ save })
  ;(service as any).bucket = { file }
  return {
    name: 'gcs',
    sdkCalls: () => file.mock.calls.length,
    async upload(options) {
      const result = await service.upload(body, { ...options, mimeType: 'image/png' })
      expect(file.mock.calls[0][0]).toBe(result.providerFileId)
      return result.providerFileId
    },
  }
}

function imagekit(): Harness {
  const service = new ImageKitStorageService(
    new ConfigService({
      STORAGE_PROVIDER: 'imagekit',
      IMAGEKIT_PUBLIC_KEY: 'public',
      IMAGEKIT_PRIVATE_KEY: 'private',
      IMAGEKIT_URL_ENDPOINT: 'https://ik.example.test/id',
    }),
  )
  const upload = jest.fn().mockResolvedValue({ fileId: 'id', url: 'u', size: 5 })
  ;(service as any).imagekit.upload = upload
  return {
    name: 'imagekit',
    sdkCalls: () => upload.mock.calls.length,
    async upload(options) {
      await service.upload(body, { ...options, mimeType: 'image/png' })
      const sent = upload.mock.calls[0][0]
      return sent.folder ? `${sent.folder}/${sent.fileName}` : sent.fileName
    },
  }
}

function cloudinaryHarness(): Harness {
  const service = new CloudinaryStorageService(
    new ConfigService({
      STORAGE_PROVIDER: 'cloudinary',
      CLOUDINARY_CLOUD_NAME: 'cloud',
      CLOUDINARY_API_KEY: 'key',
      CLOUDINARY_API_SECRET: 'secret',
    }),
  )
  const uploadStream = jest.spyOn(cloudinary.uploader, 'upload_stream').mockImplementation(((
    options: { public_id: string },
    callback: any,
  ) => ({
    end: () =>
      callback(undefined, {
        public_id: options.public_id,
        secure_url: 'https://res.example.test/x',
        bytes: 5,
      }),
  })) as any)
  return {
    name: 'cloudinary',
    sdkCalls: () => uploadStream.mock.calls.length,
    async upload(options) {
      const result = await service.upload(body, { ...options, mimeType: 'image/png' })
      const sent = uploadStream.mock.calls[0][0] as unknown as { public_id: string }
      expect(sent.public_id).toBe(result.providerFileId)
      // Cloudinary keeps the extension out of the public id.
      return `${result.providerFileId}.png`
    },
  }
}

describe.each([
  ['s3', s3],
  ['gcs', gcs],
  ['imagekit', imagekit],
  ['cloudinary', cloudinaryHarness],
])('%s object keys', (_name, create) => {
  afterEach(() => jest.restoreAllMocks())

  it.each(HOSTILE_FOLDERS)('refuses the folder %j before calling the SDK', async folder => {
    const harness = create()
    await expect(harness.upload({ folder, filename: 'a.png' })).rejects.toThrow(
      UnsafeStoragePathError,
    )
    expect(harness.sdkCalls()).toBe(0)
  })

  it('builds the key from the checked folder and a rebuilt file name', async () => {
    const key = await create().upload({ folder: 'user_files/u1', filename: HOSTILE_FILENAME })
    const [folderA, folderB, filename, ...rest] = key.split('/')
    expect(rest).toEqual([])
    expect([folderA, folderB]).toEqual(['user_files', 'u1'])
    expect(filename.endsWith('.png')).toBe(true)
    expect(filename.slice(0, -4)).toMatch(SAFE_NAME)
  })

  it('builds a key with no folder from the rebuilt file name alone', async () => {
    const key = await create().upload({ filename: HOSTILE_FILENAME })
    expect(key.endsWith('.png')).toBe(true)
    expect(key.slice(0, -4)).toMatch(SAFE_NAME)
  })
})
