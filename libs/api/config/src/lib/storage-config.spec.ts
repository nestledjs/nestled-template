import { isPrivateS3Bucket, storageConfigErrors, storageProviderName } from './storage-config'
import { validationSchema } from './validation'

const own = 'a-secret-of-this-installation-'.repeat(3)

/** Every provider's required variables, so a case tests one rule at a time. */
const credentials = {
  AWS_ACCESS_KEY_ID: 'id',
  AWS_SECRET_ACCESS_KEY: 'secret',
  AWS_S3_BUCKET: 'bucket',
  GCS_PROJECT_ID: 'project',
  GCS_BUCKET: 'bucket',
  CLOUDINARY_CLOUD_NAME: 'cloud',
  CLOUDINARY_API_KEY: 'key',
  CLOUDINARY_API_SECRET: 'secret',
  IMAGEKIT_PUBLIC_KEY: 'public',
  IMAGEKIT_PRIVATE_KEY: 'private',
  IMAGEKIT_URL_ENDPOINT: 'https://ik.example.com',
}

describe('storageConfigErrors', () => {
  it.each([
    {},
    { STORAGE_PROVIDER: '' },
    { STORAGE_PROVIDER: 'local' },
    { STORAGE_PROVIDER: ' Local ' },
  ])('refuses local storage in a deployment: %j', env => {
    expect(storageConfigErrors({ NODE_ENV: 'production', ...env }, 'production')).toEqual([
      expect.stringContaining('STORAGE_ALLOW_LOCAL=true'),
    ])
  })

  it('refuses it in a production build whatever NODE_ENV says, and when NODE_ENV is unknown', () => {
    expect(storageConfigErrors({ NODE_ENV: 'development' }, 'production')).toHaveLength(1)
    expect(storageConfigErrors({ NODE_ENV: 'staging' }, null)).toHaveLength(1)
  })

  it.each(['development', 'test'])('allows it under NODE_ENV=%s', NODE_ENV => {
    expect(storageConfigErrors({ NODE_ENV }, null)).toEqual([])
  })

  it('allows it in a deployment that accepts the loss, spelled exactly true', () => {
    const env = { NODE_ENV: 'production', STORAGE_PROVIDER: 'local' }
    expect(storageConfigErrors({ ...env, STORAGE_ALLOW_LOCAL: 'true' }, 'production')).toEqual([])
    expect(storageConfigErrors({ ...env, STORAGE_ALLOW_LOCAL: '1' }, 'production')).toHaveLength(1)
  })

  it.each(['s3', 'gcs', 'cloudinary', 'imagekit', 'S3'])('allows %s in a deployment', name => {
    const env = { ...credentials, STORAGE_PROVIDER: name, API_URL: 'https://api.example.com' }
    expect(storageConfigErrors(env, 'production')).toEqual([])
  })

  it.each([undefined, '', 'http://localhost:3000', 'http://0.0.0.0:8080'])(
    'refuses a private bucket in a deployment whose API_URL is %j',
    API_URL => {
      const env = { ...credentials, STORAGE_PROVIDER: 's3', API_URL }
      expect(storageConfigErrors(env, 'production')).toEqual([
        expect.stringContaining('API_URL is not set to a public address'),
      ])
      expect(storageConfigErrors({ ...env, NODE_ENV: 'development' }, null)).toEqual([])
      const cdn = { ...env, AWS_S3_CDN_URL: 'https://cdn.example.com' }
      expect(storageConfigErrors(cdn, 'production')).toEqual([])
    },
  )

  it('refuses an AWS_S3_PRIVATE that is not true or false, before migrations too', () => {
    const env = { ...credentials, STORAGE_PROVIDER: 's3', API_URL: 'https://api.example.com' }
    expect(storageConfigErrors({ ...env, AWS_S3_PRIVATE: 'yes' }, 'production')).toEqual([
      expect.stringContaining('AWS_S3_PRIVATE'),
    ])
    expect(storageConfigErrors({ ...env, AWS_S3_PRIVATE: ' FALSE ' }, 'production')).toEqual([])
  })

  it('takes a bucket for private unless it has a CDN, or AWS_S3_PRIVATE says otherwise', () => {
    expect(isPrivateS3Bucket()).toBe(true)
    expect(isPrivateS3Bucket('', 'https://cdn.example.com')).toBe(false)
    expect(isPrivateS3Bucket('TRUE', 'https://cdn.example.com')).toBe(true)
    expect(isPrivateS3Bucket('false')).toBe(false)
  })

  it.each([
    ['s3', 'AWS_S3_BUCKET'],
    ['gcs', 'GCS_PROJECT_ID'],
    ['cloudinary', 'CLOUDINARY_API_SECRET'],
    ['imagekit', 'IMAGEKIT_URL_ENDPOINT'],
  ])('refuses %s in a deployment without %s, before migrations', (name, variable) => {
    const env = { ...credentials, STORAGE_PROVIDER: name, API_URL: 'https://api.example.com' }
    expect(storageConfigErrors({ ...env, [variable]: ' ' }, 'production')).toEqual([
      `STORAGE_PROVIDER is ${name}, but ${variable} is not set.`,
    ])
    // A developer's machine is left to the provider's own error.
    expect(storageConfigErrors({ ...env, [variable]: '', NODE_ENV: 'development' }, null)).toEqual(
      [],
    )
  })

  it('names every missing variable at once', () => {
    expect(storageConfigErrors({ STORAGE_PROVIDER: 's3' }, 'production')).toEqual([
      'STORAGE_PROVIDER is s3, but AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_S3_BUCKET are not set.',
    ])
  })

  it('refuses an unknown provider everywhere instead of falling back to local', () => {
    expect(storageConfigErrors({ NODE_ENV: 'development', STORAGE_PROVIDER: 's4' }, null)).toEqual([
      expect.stringContaining('STORAGE_PROVIDER must be one of'),
    ])
  })

  it('reads an unset or blank provider as local', () => {
    expect(storageProviderName({})).toBe('local')
    expect(storageProviderName({ STORAGE_PROVIDER: ' ' })).toBe('local')
  })
})

describe('the startup check', () => {
  const validate = (env: Record<string, string>) =>
    validationSchema.validate(
      {
        NODE_ENV: 'production',
        JWT_SECRET: own,
        API_URL: 'https://api.example.com',
        ...credentials,
        ...env,
      },
      { allowUnknown: true, abortEarly: false },
    )

  it('stops the API on local storage in production', () => {
    expect(validate({}).error?.message).toContain('STORAGE_PROVIDER is not set or is "local"')
    expect(validate({ STORAGE_PROVIDER: 's3' }).error).toBeUndefined()
  })

  it('gives every reader the same spelling of the provider', () => {
    expect(validate({ STORAGE_PROVIDER: ' S3 ' }).value.STORAGE_PROVIDER).toBe('s3')
  })

  it('refuses an AWS_S3_PRIVATE that is not true or false', () => {
    expect(validate({ STORAGE_PROVIDER: 's3', AWS_S3_PRIVATE: 'yes' }).error?.message).toContain(
      'AWS_S3_PRIVATE',
    )
  })
})
