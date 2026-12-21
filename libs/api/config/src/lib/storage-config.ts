import { isPublicApiOrigin, normalizeApiOrigin } from './api-url'
import { secretsAreEnforced } from './secrets'

/** The values STORAGE_PROVIDER accepts. Add a project's own provider here as well as in StorageFactory. */
export const STORAGE_PROVIDER_NAMES = ['local', 's3', 'gcs', 'cloudinary', 'imagekit'] as const

/**
 * What each provider needs when it is the one in use; its service refuses to start without them.
 * Kept in step with the provider constructors in libs/api/integrations/src/lib/storage/providers.
 */
const PROVIDER_REQUIRED_VARIABLES: Record<string, readonly string[]> = {
  s3: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_S3_BUCKET'],
  gcs: ['GCS_PROJECT_ID', 'GCS_BUCKET'],
  cloudinary: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'],
  imagekit: ['IMAGEKIT_PUBLIC_KEY', 'IMAGEKIT_PRIVATE_KEY', 'IMAGEKIT_URL_ENDPOINT'],
}

/** The configured provider's name; `local` when STORAGE_PROVIDER is unset or blank. */
export function storageProviderName(env: NodeJS.ProcessEnv = process.env): string {
  return env['STORAGE_PROVIDER']?.trim().toLowerCase() || 'local'
}

/**
 * Whether objects in the S3 bucket have no permanent public URL: what AWS_S3_PRIVATE says, or, when
 * it is unset, true unless AWS_S3_CDN_URL is set.
 */
export function isPrivateS3Bucket(privateFlag?: string, cdnUrl?: string): boolean {
  const flag = privateFlag?.trim().toLowerCase()
  return flag ? flag === 'true' : !cdnUrl?.trim()
}

/**
 * Why the API must not start with this storage configuration; empty when it may.
 *
 * `local` writes to the container's own disk, which a host throws away on every deploy and
 * restart, so outside local development (the rule the secrets follow, see secretsAreEnforced) it
 * is refused, also when it is only the default. STORAGE_ALLOW_LOCAL=true accepts the loss: for a
 * preview environment, or a host whose LOCAL_STORAGE_PATH is a persistent volume.
 *
 * A private S3 bucket needs a public API_URL there too: every avatar is stored with an address on the
 * API (`/api/files/<id>`), and without one that address would be http://localhost for good.
 *
 * `builtNodeEnv` is for specs and the preflight; leave it out elsewhere.
 */
export function storageConfigErrors(
  env: NodeJS.ProcessEnv = process.env,
  builtNodeEnv?: string | null,
): string[] {
  const provider = storageProviderName(env)
  if (!(STORAGE_PROVIDER_NAMES as readonly string[]).includes(provider)) {
    return [`STORAGE_PROVIDER must be one of: ${STORAGE_PROVIDER_NAMES.join(', ')}.`]
  }
  if (!['', 'true', 'false'].includes(env['AWS_S3_PRIVATE']?.trim().toLowerCase() ?? '')) {
    return ['AWS_S3_PRIVATE must be true or false, or unset.']
  }
  if (
    provider === 'local' &&
    env['STORAGE_ALLOW_LOCAL']?.trim().toLowerCase() !== 'true' &&
    secretsAreEnforced(env, builtNodeEnv)
  ) {
    return [
      'STORAGE_PROVIDER is not set or is "local", which keeps uploads on the container disk and ' +
        'loses them on every deploy. Set it to s3, gcs, cloudinary or imagekit with that ' +
        "provider's variables (docs/storage.md). For an environment whose uploads may be lost, " +
        'or whose LOCAL_STORAGE_PATH is a persistent volume, set STORAGE_ALLOW_LOCAL=true.',
    ]
  }
  const missing = (PROVIDER_REQUIRED_VARIABLES[provider] ?? []).filter(name => !env[name]?.trim())
  if (missing.length > 0 && secretsAreEnforced(env, builtNodeEnv)) {
    // The provider's own service would refuse to start, after the pre-deploy migrations had run.
    return [
      `STORAGE_PROVIDER is ${provider}, but ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set.`,
    ]
  }
  if (
    provider === 's3' &&
    isPrivateS3Bucket(env['AWS_S3_PRIVATE'], env['AWS_S3_CDN_URL']) &&
    !isPublicApiOrigin(normalizeApiOrigin(env['API_URL'])) &&
    secretsAreEnforced(env, builtNodeEnv)
  ) {
    return [
      'API_URL is not set to a public address, and STORAGE_PROVIDER is s3 with a private bucket. ' +
        'Avatars and logos are stored with an address on the API, so set API_URL to its public ' +
        'origin, such as https://api.example.com (docs/storage.md).',
    ]
  }
  return []
}
