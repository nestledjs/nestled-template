import { ConfigService } from '@nestjs/config'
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
