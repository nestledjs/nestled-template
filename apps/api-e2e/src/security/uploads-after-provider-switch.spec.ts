import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import axios, { AxiosResponse } from 'axios'
import { TestHelpers, TestUser } from '../support/test-helpers'
import { startExtraApi, type ExtraApi } from '../support/extra-api'

/**
 * An app that switches STORAGE_PROVIDER from local to a cloud provider keeps the files it stored
 * locally: they are still read through their signed links and the permanent /api/files route.
 * Files are uploaded through the suite's API (local storage), then read through a second API that
 * runs with STORAGE_PROVIDER=s3 against the same LOCAL_STORAGE_PATH.
 */
type Stored = { id: string; url: string; filename: string; mimeType: string; folder: string | null }
type UploadResponse = AxiosResponse<{
  data: Record<string, Stored> | null
  errors?: Array<{ message: string }>
}>

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const FIELDS = 'id url filename mimeType folder'

// Its own port: the other extra APIs use 3190-3192.
const PORT = 3193

describe('local files after a switch to a cloud storage provider', () => {
  let user: TestUser
  let avatar: Stored
  let privateFile: Stored
  let api: ExtraApi

  const upload = async (query: string, field: string, name: string): Promise<Stored> => {
    const form = new FormData()
    form.append('operations', JSON.stringify({ query, variables: { file: null } }))
    form.append('map', JSON.stringify({ '0': ['variables.file'] }))
    form.append('0', new Blob([PNG], { type: 'image/png' }), name)
    const response: UploadResponse = await axios.post('/graphql', form, {
      headers: {
        Authorization: `Bearer ${user.tokens?.accessToken}`,
        'apollo-require-preflight': 'true',
      },
      validateStatus: () => true,
    })
    expect(response.data.errors).toBeUndefined()
    return response.data.data?.[field] as Stored
  }

  const fetchFromSwitchedApi = (url: string) =>
    api.client.get(url, {
      validateStatus: () => true,
      maxRedirects: 0,
      responseType: 'arraybuffer',
    })

  beforeAll(async () => {
    user = await TestHelpers.registerUser({
      email: TestHelpers.generateTestEmail('uploads-switch'),
      password: 'SecurePass123!',
      firstName: 'Upload',
      lastName: 'Switcher',
    })
    // Stored while the app is on local storage (the suite's API).
    avatar = await upload(
      `mutation ($file: Upload!) { uploadUserAvatar(file: $file) { ${FIELDS} } }`,
      'uploadUserAvatar',
      'me.png',
    )
    privateFile = await upload(
      `mutation ($file: Upload!) { uploadFile(file: $file) { ${FIELDS} } }`,
      'uploadFile',
      'p.png',
    )

    // The same app after the switch. The S3 settings are dummies: the provider makes no request
    // at startup, and the endpoint is a closed local port, so nothing reaches a real bucket.
    api = await startExtraApi(
      {
        STORAGE_PROVIDER: 's3',
        AWS_ACCESS_KEY_ID: 'e2e-access-key',
        AWS_SECRET_ACCESS_KEY: 'e2e-secret-key',
        AWS_S3_BUCKET: 'e2e-bucket',
        AWS_S3_REGION: 'us-east-1',
        AWS_S3_ENDPOINT: 'http://127.0.0.1:1',
        AWS_S3_FORCE_PATH_STYLE: 'true',
        // The suite's API stores under this path (its default when unset), relative to the same
        // working directory.
        LOCAL_STORAGE_PATH: process.env.LOCAL_STORAGE_PATH || './uploads',
      },
      PORT,
    )
  }, 300_000)

  afterAll(() => api?.stop())

  it('opens a public file stored locally at its permanent route', async () => {
    const redirect = await fetchFromSwitchedApi(`/api/files/${avatar.id}`)
    expect(redirect.status).toBe(302)
    const target = new URL(redirect.headers['location'])
    expect(target.pathname).toBe(`/uploads/user_avatars/${user.id}/${avatar.filename}`)

    const served = await fetchFromSwitchedApi(`${target.pathname}${target.search}`)
    expect(served.status).toBe(200)
    expect(served.headers['content-type']).toBe('image/png')
    expect(new Uint8Array(served.data)).toEqual(PNG)
  })

  it('serves a private file stored locally through a signed link, and only through one', async () => {
    const signed = await api.client.post(
      '/graphql',
      {
        query: `query ($id: String!) { getSignedUrl(uploadId: $id) }`,
        variables: { id: privateFile.id },
      },
      { headers: { Authorization: `Bearer ${user.tokens?.accessToken}` } },
    )
    expect(signed.data.errors).toBeUndefined()
    const link = new URL(signed.data.data.getSignedUrl)

    const served = await fetchFromSwitchedApi(`${link.pathname}${link.search}`)
    expect(served.status).toBe(200)
    expect(new Uint8Array(served.data)).toEqual(PNG)

    // The access gate still holds: no signature, or a tampered one, is refused.
    expect((await fetchFromSwitchedApi(link.pathname)).status).toBe(404)
    expect((await fetchFromSwitchedApi(`${link.pathname}${link.search}0`)).status).toBe(404)
    expect((await fetchFromSwitchedApi(`/api/files/${privateFile.id}`)).status).toBe(404)
  })
})
