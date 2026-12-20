import { ConfigService } from '@nestjs/config'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { S3StorageService } from './s3-storage.service'

const env: Record<string, string> = {
  STORAGE_PROVIDER: 's3',
  AWS_ACCESS_KEY_ID: 'test-access-key-id',
  AWS_SECRET_ACCESS_KEY: 'test-secret-access-key',
  AWS_S3_BUCKET: 'test-bucket',
  AWS_S3_REGION: 'us-east-1',
}

describe('S3StorageService.getSignedUrl', () => {
  const service = new S3StorageService(new ConfigService(env))

  it('signs a download (GET) of the object, not an upload', async () => {
    const url = new URL(await service.getSignedUrl('avatars/me.png', 300))

    expect(url.pathname).toBe('/avatars/me.png')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300')
    // The SDK names the signed operation in x-id: PutObject would be a URL that only accepts uploads.
    expect(url.searchParams.get('x-id')).toBe('GetObject')
  })
})

describe('S3StorageService when another provider takes the new uploads', () => {
  it('still signs files stored in the bucket earlier', async () => {
    const service = new S3StorageService(new ConfigService({ ...env, STORAGE_PROVIDER: 'gcs' }))
    expect(await service.getSignedUrl('avatars/me.png', 300)).toContain('X-Amz-Signature=')
  })

  it('needs no credentials', () => {
    expect(
      () => new S3StorageService(new ConfigService({ STORAGE_PROVIDER: 'local' })),
    ).not.toThrow()
    expect(() => new S3StorageService(new ConfigService({ STORAGE_PROVIDER: 's3' }))).toThrow(
      /AWS S3 credentials not configured/,
    )
  })
})

describe('S3StorageService bucket access', () => {
  const ENDPOINT = 'https://storage.example.com'
  const image = { filename: 'me.png', mimeType: 'image/png', folder: 'user_avatars/u1' }
  let send: jest.SpyInstance

  beforeEach(() => {
    send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never)
  })
  afterEach(() => send.mockRestore())

  const build = (extra: Record<string, string> = {}) =>
    new S3StorageService(new ConfigService({ ...env, ...extra }))
  const sentInput = () => (send.mock.calls[0][0] as PutObjectCommand).input

  it.each([
    ['by default', {}],
    [
      'with AWS_S3_PRIVATE=true, also when a CDN is set',
      { AWS_S3_PRIVATE: 'true', AWS_S3_CDN_URL: 'https://cdn.example.com' },
    ],
  ])('is private %s: no ACL and no object URL, even for a public file', async (_name, extra) => {
    const service = build({ AWS_S3_ENDPOINT: ENDPOINT, ...extra })
    const result = await service.upload(Buffer.from('x'), { ...image, isPublic: true })

    expect(sentInput()).not.toHaveProperty('ACL')
    expect(result.url).toBeUndefined()
    expect(result.publicUrl).toBeUndefined()
    await expect(service.getUrl(result.providerFileId)).rejects.toThrow(/getSignedUrl/)
  })

  it('keeps permanent URLs and ACLs for a bucket behind a CDN', async () => {
    const result = await build({ AWS_S3_CDN_URL: 'https://cdn.example.com' }).upload(
      Buffer.from('x'),
      { ...image, isPublic: true },
    )
    expect(sentInput().ACL).toBe('public-read')
    expect(result.publicUrl).toBe(`https://cdn.example.com/${result.providerFileId}`)
  })

  it('keeps them with AWS_S3_PRIVATE=false', async () => {
    const result = await build({ AWS_S3_PRIVATE: 'false' }).upload(Buffer.from('x'), image)
    expect(sentInput().ACL).toBe('private')
    expect(result.url).toBe(
      `https://test-bucket.s3.us-east-1.amazonaws.com/${result.providerFileId}`,
    )
  })

  it('signs a virtual-hosted URL in the region of an S3-compatible endpoint', async () => {
    const service = build({ AWS_S3_ENDPOINT: ENDPOINT, AWS_S3_REGION: 'iad' })
    const url = new URL(await service.getSignedUrl('user_avatars/u1/me.png', 300))

    expect(url.host).toBe('test-bucket.storage.example.com')
    expect(url.pathname).toBe('/user_avatars/u1/me.png')
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/iad/s3/')
  })
})
