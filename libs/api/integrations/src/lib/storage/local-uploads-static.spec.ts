import express from 'express'
import helmet from 'helmet'
import * as fs from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { request as httpRequest, type Server } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
  isServableUpload,
  mountLocalUploads,
  setLocalUploadHeaders,
} from './local-uploads-static'

describe('setLocalUploadHeaders', () => {
  const headersFor = (filePath: string) => {
    const headers: Record<string, string> = {}
    setLocalUploadHeaders({ setHeader: (name, value) => (headers[name] = value) }, filePath)
    return headers
  }

  it.each(['a.png', 'a.jpg', 'a.JPEG', 'a.gif', 'a.webp', '/x/y/a.avif'])(
    'serves %s inline, with nosniff and the sandbox policy',
    filePath => {
      expect(headersFor(filePath)).toEqual({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      })
    },
  )

  it.each([
    'a.html',
    'a.htm',
    'a.svg',
    'a.SVG',
    'a.xml',
    'a.pdf',
    'a.js',
    'a.txt',
    'noext',
    'a.png.html',
  ])('serves %s as a download', filePath => {
    expect(headersFor(filePath)).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': 'attachment',
    })
  })
})

describe('the local uploads route', () => {
  let sandbox: string
  let directory: string
  let server: Server
  let origin: string
  const asked: string[] = []

  const get = (url: string, init?: RequestInit) =>
    fetch(`${origin}${url}`, { redirect: 'manual', ...init })

  /** A request with the path sent exactly as written: fetch would resolve `..` itself. */
  const raw = (requestPath: string) =>
    new Promise<{ status?: number; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const { hostname, port } = new URL(origin)
        const req = httpRequest({ hostname, port, path: requestPath, method: 'GET' }, res => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', chunk => (body += chunk))
          res.on('end', () => {
            const { date: _date, ...headers } = res.headers
            resolve({ status: res.statusCode, headers, body })
          })
        })
        req.on('error', reject)
        req.end()
      },
    )

  beforeAll(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-static-'))
    directory = path.join(sandbox, 'uploads')
    const avatars = path.join(directory, 'user_avatars', 'u1')
    await fs.mkdir(avatars, { recursive: true })
    await fs.writeFile(path.join(avatars, 'a.png'), 'png-bytes')
    await fs.writeFile(path.join(avatars, 'private.png'), 'private-bytes')
    await fs.writeFile(path.join(avatars, 'broken.png'), 'broken-bytes')
    await fs.writeFile(path.join(avatars, 'old.html'), '<script>1</script>')
    await fs.writeFile(path.join(avatars, 'old.svg'), '<svg/>')
    await fs.writeFile(path.join(avatars, 'index.html'), '<p>index</p>')
    await fs.writeFile(path.join(avatars, '.secret.png'), 'dotfile')
    await fs.writeFile(path.join(avatars, 'my file.png'), 'spaced')

    // Links: two that leave the directory (a file and a folder) and one that stays inside.
    const outside = path.join(sandbox, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'private.png'), 'outside-bytes')
    await fs.symlink(path.join(outside, 'private.png'), path.join(avatars, 'link-out.png'))
    await fs.symlink(outside, path.join(directory, 'dir-out'))
    await fs.symlink(path.join(avatars, 'a.png'), path.join(avatars, 'link-in.png'))
    await fs.mkdir(path.join(outside, 'folder'))
    // Links that cannot be resolved: a loop and one whose target is gone.
    await fs.symlink(path.join(directory, 'loop-b'), path.join(directory, 'loop-a'))
    await fs.symlink(path.join(directory, 'loop-a'), path.join(directory, 'loop-b'))
    await fs.symlink(path.join(sandbox, 'gone'), path.join(directory, 'dangling'))

    const app = express()
    // The API's own application-wide headers, as apps/api/src/main.ts sets them: the route must
    // replace the policy, which allows inline script.
    app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
          },
        },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
      }),
    )
    // Everything is readable except the private file, which needs the query the access check accepts.
    mountLocalUploads(app, express.static, directory, async (filePath, query) => {
      asked.push(filePath)
      if (filePath.endsWith('/broken.png')) throw new Error('lookup failed')
      return filePath !== 'user_avatars/u1/private.png' || query['signature'] === 'valid'
    })
    app.get('/other', (_req, res) => res.send('ok'))
    // The application's ordinary not-found answer, the same for every path (as the API's is).
    app.use((_req, res) => {
      res.status(404).json({ statusCode: 404, message: 'Not Found' })
    })
    server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve))
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  it('answers a file the caller may not read exactly like a missing one', async () => {
    const missing = await raw('/uploads/user_avatars/u1/missing.png')
    expect(await raw('/uploads/user_avatars/u1/private.png')).toEqual(missing)
    expect(await raw('/uploads/user_avatars/u1/private.png?signature=wrong')).toEqual(missing)

    const signed = await get('/uploads/user_avatars/u1/private.png?signature=valid')
    expect(signed.status).toBe(200)
    expect(await signed.text()).toBe('private-bytes')
  })

  it('asks about the stored path, however the request spells it', async () => {
    asked.length = 0
    await raw('/uploads/user_avatars/x/..%2fu1/%70rivate.png')
    expect(asked).toEqual(['user_avatars/u1/private.png'])
  })

  it('never serves a file when the access check fails', async () => {
    const response = await raw('/uploads/user_avatars/u1/broken.png')
    expect(response.status).toBe(500)
    expect(response.body).not.toContain('broken-bytes')
  })

  it('leaves the application-wide policy on other routes', async () => {
    const response = await get('/other')
    expect(response.headers.get('content-security-policy')).toContain("'unsafe-inline'")
  })

  it('serves an image inline so an <img> on another origin can show it', async () => {
    const response = await get('/uploads/user_avatars/u1/a.png')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('content-disposition')).toBeNull()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(await response.text()).toBe('png-bytes')
  })

  it('serves a file whose stored name needs URL encoding', async () => {
    const response = await get('/uploads/user_avatars/u1/my%20file.png')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('spaced')
  })

  it.each(['old.html', 'old.svg'])(
    'still serves the stored file %s, as a sandboxed download',
    async name => {
      const response = await get(`/uploads/user_avatars/u1/${name}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toBe('attachment')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toBe(
        LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
      )
    },
  )

  it('answers HEAD with the same headers', async () => {
    const response = await get('/uploads/user_avatars/u1/old.html', { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
  })

  it('answers a Range request with the same headers', async () => {
    const response = await get('/uploads/user_avatars/u1/old.html', {
      headers: { Range: 'bytes=0-7' },
    })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('<script>')
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe(
      LOCAL_UPLOADS_CONTENT_SECURITY_POLICY,
    )
  })

  it('serves no directory index and does not redirect a directory', async () => {
    for (const url of ['/uploads/user_avatars/u1/', '/uploads/user_avatars/u1']) {
      expect((await get(url)).status).toBe(404)
    }
  })

  it('does not serve a dotfile', async () => {
    expect((await get('/uploads/user_avatars/u1/.secret.png')).status).toBe(404)
  })

  it.each([
    '/uploads/user_avatars/u1/link-out.png',
    '/uploads/dir-out/private.png',
    '/uploads/dir-out/',
    '/uploads/dir-out',
    '/uploads/loop-a',
    '/uploads/loop-a/x.png',
    '/uploads/dangling',
    '/uploads/dangling/x.png',
    '/uploads/user_avatars/u1/a.png/x.png',
    '/uploads/%E0%A4%A',
    '/uploads/a%00.png',
    '/uploads/',
  ])('answers %s exactly as it answers a missing upload', async url => {
    const missing = await raw('/uploads/user_avatars/u1/missing.png')
    expect(missing.status).toBe(404)
    expect(missing.body).toBe('{"statusCode":404,"message":"Not Found"}')
    expect(await raw(url)).toEqual(missing)
  })

  it('follows a link that stays inside the directory', async () => {
    const response = await get('/uploads/user_avatars/u1/link-in.png')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('png-bytes')
  })

  describe('a path that leaves the directory', () => {
    // Each pair: a target that exists outside the uploads directory, and one that does not.
    it.each([
      ['/uploads/../outside/private.png', '/uploads/../outside/missing.png'],
      ['/uploads/..%2foutside%2fprivate.png', '/uploads/..%2foutside%2fmissing.png'],
      ['/uploads/%2e%2e/outside/private.png', '/uploads/%2e%2e/outside/missing.png'],
      ['/uploads/%2E%2E%2Foutside%2Fprivate.png', '/uploads/%2E%2E%2Foutside%2Fmissing.png'],
      ['/uploads/x/..%2f..%2foutside/private.png', '/uploads/x/..%2f..%2foutside/missing.png'],
      ['/uploads/..%5coutside%5cprivate.png', '/uploads/..%5coutside%5cmissing.png'],
      ['/uploads/../outside/folder/', '/uploads/../outside/no-folder/'],
      ['/uploads/..%2foutside%2ffolder', '/uploads/..%2foutside%2fno-folder'],
      ['/uploads/..%2foutside', '/uploads/..%2fnowhere'],
      ['/uploads/..', '/uploads/..%2f..%2f..%2fnowhere'],
    ])('answers %s and %s identically, as a missing upload', async (existing, absent) => {
      const missing = await raw('/uploads/user_avatars/u1/missing.png')
      const forExisting = await raw(existing)
      const forAbsent = await raw(absent)

      expect(forExisting).toEqual(forAbsent)
      expect(forExisting).toEqual(missing)
      expect(forExisting.body).not.toContain('outside-bytes')
    })
  })
})

describe('isServableUpload', () => {
  let sandbox: string
  let root: string

  beforeAll(async () => {
    sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-servable-'))
    root = path.join(sandbox, 'uploads')
    await fs.mkdir(path.join(root, 'f'), { recursive: true })
    await fs.writeFile(path.join(root, 'f', 'a.png'), 'x')
    await fs.writeFile(path.join(sandbox, 'secret.txt'), 'x')
  })

  afterAll(async () => {
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  it('accepts a file inside the directory', async () => {
    expect(await isServableUpload(root, '/f/a.png')).toBe(true)
    expect(await isServableUpload(root, '/f/../f/a.png')).toBe(true)
  })

  it('refuses a missing file, having looked only inside the directory', async () => {
    const realpath = jest.fn((target: string) => fs.realpath(target))
    expect(await isServableUpload(root, '/f/missing.png', realpath)).toBe(false)
    expect(realpath.mock.calls.map(([target]) => target).sort()).toEqual(
      [root, path.join(root, 'f', 'missing.png')].sort(),
    )
  })

  it.each([
    '/../secret.txt',
    '/..%2fsecret.txt',
    '/%2e%2e/secret.txt',
    '/f/../../secret.txt',
    '/..',
    '/',
    '',
    '/a%00b',
    '/%E0%A4%A',
  ])('refuses %j without touching the filesystem', async requestPath => {
    const realpath = jest.fn((target: string) => fs.realpath(target))
    expect(await isServableUpload(root, requestPath, realpath)).toBe(false)
    expect(realpath).not.toHaveBeenCalled()
  })
})

describe('apps/api/src/main.ts', () => {
  it('serves local uploads only through mountLocalUploads', async () => {
    const source = await fs.readFile(
      path.join(__dirname, '../../../../../../apps/api/src/main.ts'),
      'utf8',
    )
    expect(source).toContain('mountLocalUploads(app, express.static, uploadsPath, ')
    // No second, unguarded static mount.
    expect(source.match(/express\.static/g)).toHaveLength(1)
  })
})
