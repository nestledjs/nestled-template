import type { AddressInfo } from 'node:net'
import { NotFoundException, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { PUBLIC_FILE_URL_EXPIRY_SECONDS, StorageService } from './storage.service'
import { StoredFileController } from './stored-file.controller'

describe('GET /files/:storedFileId', () => {
  const getPublicFileUrl = jest.fn()
  let app: INestApplication
  let origin: string

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StoredFileController],
      providers: [{ provide: StorageService, useValue: { getPublicFileUrl } }],
    }).compile()
    app = module.createNestApplication({ logger: false })
    await app.listen(0, '127.0.0.1')
    origin = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })
  afterAll(() => app.close())

  const open = (id: string) => fetch(`${origin}/files/${id}`, { redirect: 'manual' })

  it('redirects to the signed URL, cached for less time than it works', async () => {
    getPublicFileUrl.mockResolvedValue('https://bucket.example.com/a.png?X-Amz-Signature=s')
    const response = await open('file-1')

    expect(getPublicFileUrl).toHaveBeenCalledWith('file-1')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'https://bucket.example.com/a.png?X-Amz-Signature=s',
    )
    const cache = /^private, max-age=(\d+)$/.exec(response.headers.get('cache-control') ?? '')
    expect(Number(cache?.[1])).toBeGreaterThan(0)
    expect(Number(cache?.[1])).toBeLessThan(PUBLIC_FILE_URL_EXPIRY_SECONDS)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
  })

  it('answers 404, without cache headers, when there is no such public file', async () => {
    getPublicFileUrl.mockRejectedValue(new NotFoundException('File not found'))
    const response = await open('file-2')
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBeNull()
    expect(response.headers.get('location')).toBeNull()
  })
})
