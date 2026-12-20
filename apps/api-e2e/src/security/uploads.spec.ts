import { describe, it, expect, beforeAll } from 'vitest'
import axios, { AxiosResponse } from 'axios'
import { TestHelpers, TestUser } from '../support/test-helpers'

/**
 * Uploads against the running API (local storage, the default): the server decides where a file
 * lands and what type it is, and the /uploads route serves stored bytes so they cannot run.
 */
type Stored = { id: string; url: string; filename: string; mimeType: string; folder: string | null }
type UploadResponse = AxiosResponse<{
  data: Record<string, Stored> | null
  errors?: Array<{ message: string }>
}>

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const HTML = new TextEncoder().encode('<!doctype html><script>document.title = 1</script>')
const FIELDS = 'id url filename mimeType folder'

describe('Uploads', () => {
  let user: TestUser

  const upload = (
    query: string,
    variables: Record<string, unknown>,
    file: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> },
  ): Promise<UploadResponse> => {
    const form = new FormData()
    form.append('operations', JSON.stringify({ query, variables: { ...variables, file: null } }))
    form.append('map', JSON.stringify({ '0': ['variables.file'] }))
    form.append('0', new Blob([file.bytes], { type: file.type }), file.name)
    return axios.post('/graphql', form, {
      headers: {
        Authorization: `Bearer ${user.tokens?.accessToken}`,
        'apollo-require-preflight': 'true',
      },
      validateStatus: () => true,
    })
  }

  const uploadAvatar = (file: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> }) =>
    upload(`mutation ($file: Upload!) { uploadUserAvatar(file: $file) { ${FIELDS} } }`, {}, file)

  const uploadFile = (
    folder: string | null,
    file: { name: string; type: string; bytes: Uint8Array<ArrayBuffer> },
  ) =>
    upload(
      `mutation ($file: Upload!, $folder: String) { uploadFile(file: $file, folder: $folder) { ${FIELDS} } }`,
      { folder },
      file,
    )

  beforeAll(async () => {
    user = await TestHelpers.registerUser({
      email: TestHelpers.generateTestEmail('uploads'),
      password: 'SecurePass123!',
      firstName: 'Upload',
      lastName: 'Tester',
    })
  })

  it('stores an avatar by its content and serves it inline with the upload headers', async () => {
    // The name and declared type say HTML; the bytes say PNG.
    const response = await uploadAvatar({ name: 'me.html', type: 'text/html', bytes: PNG })
    expect(response.data.errors).toBeUndefined()
    const stored = response.data.data?.['uploadUserAvatar'] as Stored
    expect(stored.mimeType).toBe('image/png')
    expect(stored.filename).toMatch(/^me-[0-9a-f-]{36}\.png$/)
    expect(stored.folder).toBe(`user_avatars/${user.id}`)

    const pathname = new URL(stored.url).pathname
    expect(pathname).toBe(`/uploads/user_avatars/${user.id}/${stored.filename}`)

    const served = await axios.get(pathname, { responseType: 'arraybuffer' })
    expect(served.status).toBe(200)
    expect(served.headers['content-type']).toBe('image/png')
    expect(served.headers['content-disposition']).toBeUndefined()
    expect(served.headers['x-content-type-options']).toBe('nosniff')
    expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(served.headers['cross-origin-resource-policy']).toBe('cross-origin')
    expect(new Uint8Array(served.data)).toEqual(PNG)

    const head = await axios.head(pathname)
    expect(head.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
  })

  it('refuses markup as an avatar, whatever it is named', async () => {
    for (const file of [
      { name: 'me.png', type: 'image/png', bytes: HTML },
      { name: 'me.svg', type: 'image/svg+xml', bytes: HTML },
    ]) {
      const response = await uploadAvatar(file)
      expect(response.data.errors?.[0]?.message).toMatch(/file type is not allowed/i)
      expect(response.data.data?.['uploadUserAvatar'] ?? null).toBeNull()
    }
  })

  it("stores a general upload under the caller's own folder", async () => {
    const response = await uploadFile('reports', { name: 'r.png', type: 'image/png', bytes: PNG })
    expect(response.data.errors).toBeUndefined()
    const stored = response.data.data?.['uploadFile'] as Stored
    expect(stored.folder).toBe(`user_files/${user.id}/reports`)
    expect(new URL(stored.url).pathname).toBe(
      `/uploads/user_files/${user.id}/reports/${stored.filename}`,
    )
  })

  it('serves a private file only through a signed link', async () => {
    const response = await uploadFile(null, { name: 'p.png', type: 'image/png', bytes: PNG })
    const stored = response.data.data?.['uploadFile'] as Stored
    const status = async (url: string) =>
      (await axios.get(url, { validateStatus: () => true, maxRedirects: 0 })).status

    expect(await status(new URL(stored.url).pathname)).toBe(404)
    expect(await status(`/api/files/${stored.id}`)).toBe(404)

    const signed = await axios.post(
      '/graphql',
      {
        query: `query ($id: String!) { getSignedUrl(uploadId: $id) }`,
        variables: { id: stored.id },
      },
      { headers: { Authorization: `Bearer ${user.tokens?.accessToken}` } },
    )
    const link = new URL(signed.data.data.getSignedUrl)
    expect(await status(`${link.pathname}${link.search}`)).toBe(200)
    expect(await status(`${link.pathname}${link.search}0`)).toBe(404)
  })

  it('opens an avatar at its permanent route, with no session', async () => {
    const response = await uploadAvatar({ name: 'me.png', type: 'image/png', bytes: PNG })
    const stored = response.data.data?.['uploadUserAvatar'] as Stored

    const redirect = await axios.get(`/api/files/${stored.id}`, {
      validateStatus: () => true,
      maxRedirects: 0,
    })
    expect(redirect.status).toBe(302)
    expect(redirect.headers['cache-control']).toMatch(/^private, max-age=\d+$/)
    const target = new URL(redirect.headers['location'])
    const served = await axios.get(`${target.pathname}${target.search}`, {
      responseType: 'arraybuffer',
    })
    expect(new Uint8Array(served.data)).toEqual(PNG)
  })

  it.each(['../../outside', '/tmp', 'a/../b', 'a.b', 'a b'])(
    'refuses the upload folder %j',
    async folder => {
      const response = await uploadFile(folder, { name: 'r.png', type: 'image/png', bytes: PNG })
      expect(response.data.errors?.[0]?.message).toMatch(/folder/i)
      expect(response.data.data?.['uploadFile'] ?? null).toBeNull()
    },
  )

  it('answers a path that leaves /uploads like any missing upload, whether or not it exists', async () => {
    const fetchRaw = (url: string) =>
      axios.get(url, { validateStatus: () => true, maxRedirects: 0, responseType: 'text' })
    const missing = await fetchRaw('/uploads/user_avatars/missing.png')
    expect(missing.status).toBe(404)

    // package.json exists beside or above the uploads directory; no-such-file.json does not.
    for (const prefix of ['..%2f', '..%2f..%2f', '..%2f..%2f..%2f']) {
      const existing = await fetchRaw(`/uploads/${prefix}package.json`)
      const absent = await fetchRaw(`/uploads/${prefix}no-such-file.json`)
      for (const response of [existing, absent]) {
        expect(response.status).toBe(missing.status)
        expect(response.headers['content-type']).toBe(missing.headers['content-type'])
        expect(response.headers['content-security-policy']).toBe(
          missing.headers['content-security-policy'],
        )
        expect(String(response.data)).not.toContain('"dependencies"')
      }
    }
  })

  it('does not serve a directory listing or index under /uploads', async () => {
    const response = await axios.get(`/uploads/user_avatars/${user.id}/`, {
      validateStatus: () => true,
      maxRedirects: 0,
    })
    expect(response.status).toBe(404)
  })
})
