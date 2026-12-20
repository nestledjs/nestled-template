import { ConfigService } from '@nestjs/config'
import type { PublicUrlService } from '@nestled-template/api/config'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { isSignedLocalUpload } from '../local-upload-signature'
import { UnsafeStoragePathError } from '../storage-path'
import { LocalStorageService } from './local-storage.service'

// New files carry a full random UUID: the route serves a public file to anyone with its URL.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'

describe('LocalStorageService', () => {
  let sandbox: string
  let root: string
  let service: LocalStorageService

  const filesUnder = async (directory: string): Promise<string[]> =>
    (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => entry.name)

  beforeEach(async () => {
    sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-storage-')))
    root = path.join(sandbox, 'api', 'uploads')
    service = new LocalStorageService(
      new ConfigService({
        LOCAL_STORAGE_PATH: root,
        STORAGE_PROVIDER: 'local',
        JWT_SECRET: 'spec-key',
      }),
      { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
    )
    await service.onModuleInit()
  })

  afterEach(async () => {
    await fs.rm(sandbox, { recursive: true, force: true })
  })

  describe('upload', () => {
    it('writes inside the root and returns a relative id and URL', async () => {
      const result = await service.upload(Buffer.from('bytes'), {
        filename: 'photo.png',
        mimeType: 'image/png',
        folder: 'user_avatars/u1',
      })

      expect(result.providerFileId).toMatch(new RegExp(`^user_avatars/u1/photo-${UUID}\\.png$`))
      expect(result.url).toBe(`https://api.example.test/uploads/${result.providerFileId}`)
      expect(result.folder).toBe('user_avatars/u1')
      expect(result.size).toBe(5)
      expect(await fs.readFile(path.join(root, result.providerFileId), 'utf8')).toBe('bytes')
    })

    it('gives only a public file a public URL', async () => {
      const file = { filename: 'a.png', mimeType: 'image/png' }
      const shared = await service.upload(Buffer.from('x'), { ...file, isPublic: true })
      expect(shared.publicUrl).toBe(shared.url)
      expect((await service.upload(Buffer.from('x'), file)).publicUrl).toBeUndefined()
    })

    it('writes to the root when there is no folder', async () => {
      const result = await service.upload(Buffer.from('x'), {
        filename: 'a.png',
        mimeType: 'image/png',
      })
      expect(result.providerFileId).toMatch(new RegExp(`^a-${UUID}\\.png$`))
      expect(result.folder).toBeUndefined()
    })

    it.each(['../../web/build/client', '..', 'a/../../b', '/tmp/x', String.raw`..\x`, 'a\0b'])(
      'refuses the folder %j and writes nothing anywhere',
      async folder => {
        await expect(
          service.upload(Buffer.from('x'), { filename: 'x.html', mimeType: 'text/html', folder }),
        ).rejects.toThrow(UnsafeStoragePathError)
        expect(await filesUnder(sandbox)).toEqual([])
        expect(await fs.readdir(sandbox)).toEqual(['api'])
      },
    )

    it('never lets the file name carry a path or unsafe characters', async () => {
      const result = await service.upload(Buffer.from('x'), {
        filename: '../../../evil name.p/h.PNG',
        mimeType: 'image/png',
        folder: 'f',
      })
      expect(result.providerFileId).toMatch(new RegExp(`^f/h-${UUID}\\.png$`))
      expect(await filesUnder(sandbox)).toEqual([result.filename])
    })

    describe('with a link inside the root that points out of it', () => {
      let outside: string
      beforeEach(async () => {
        outside = path.join(sandbox, 'outside')
        await fs.mkdir(outside)
        await fs.symlink(outside, path.join(root, 'link'))
      })

      it.each(['link', 'link/newdir', 'link/newdir/deeper'])(
        'refuses the folder %j and creates nothing outside the root',
        async folder => {
          await expect(
            service.upload(Buffer.from('x'), { filename: 'a.png', mimeType: 'image/png', folder }),
          ).rejects.toThrow(UnsafeStoragePathError)
          expect(await fs.readdir(outside)).toEqual([])
        },
      )

      it('still accepts a link that stays inside the root', async () => {
        await fs.mkdir(path.join(root, 'real'))
        await fs.symlink(path.join(root, 'real'), path.join(root, 'alias'))
        const result = await service.upload(Buffer.from('x'), {
          filename: 'a.png',
          mimeType: 'image/png',
          folder: 'alias/sub',
        })
        expect(await fs.readdir(path.join(root, 'real', 'sub'))).toEqual([result.filename])
      })

      it('refuses to delete, link or probe a file through the link', async () => {
        await fs.writeFile(path.join(outside, 'victim.txt'), 'keep me')

        await expect(service.delete('link/victim.txt')).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getUrl('link/victim.txt')).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getSignedUrl('link/victim.txt', 60)).rejects.toThrow(
          UnsafeStoragePathError,
        )
        expect(await service.exists('link/victim.txt')).toBe(false)
        expect(await fs.readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep me')
      })

      it('refuses to link or probe a file that is itself a link out, and deletes only the link', async () => {
        const victim = path.join(outside, 'victim.txt')
        await fs.writeFile(victim, 'keep me')
        await fs.mkdir(path.join(root, 'f'))
        await fs.symlink(victim, path.join(root, 'f', 'a.png'))

        await expect(service.getUrl('f/a.png')).rejects.toThrow(UnsafeStoragePathError)
        expect(await service.exists('f/a.png')).toBe(false)

        await service.delete('f/a.png')
        expect(await fs.readdir(path.join(root, 'f'))).toEqual([])
        expect(await fs.readFile(victim, 'utf8')).toBe('keep me')
      })
    })

    it.each([
      ['a link loop', 'loop-a'],
      ['a folder below a link loop', 'loop-a/sub'],
      ['a dangling link', 'dangling'],
      ['a folder below a dangling link', 'dangling/sub'],
      ['a file where a folder should be', 'afile/sub'],
    ])('refuses %s as a folder with a plain error, no errno text', async (_label, folder) => {
      await fs.symlink(path.join(root, 'loop-b'), path.join(root, 'loop-a'))
      await fs.symlink(path.join(root, 'loop-a'), path.join(root, 'loop-b'))
      await fs.symlink(path.join(sandbox, 'gone'), path.join(root, 'dangling'))
      await fs.writeFile(path.join(root, 'afile'), 'x')

      const attempt = service.upload(Buffer.from('x'), {
        filename: 'a.png',
        mimeType: 'image/png',
        folder,
      })
      await expect(attempt).rejects.toThrow(UnsafeStoragePathError)
      await expect(attempt).rejects.not.toThrow(/ELOOP|ENOTDIR|EEXIST|ENOENT|\//)
      await expect(fs.access(path.join(sandbox, 'gone'))).rejects.toThrow()
    })

    it('refuses to delete, link or probe through a link loop, with a plain error', async () => {
      await fs.symlink(path.join(root, 'loop-b'), path.join(root, 'loop-a'))
      await fs.symlink(path.join(root, 'loop-a'), path.join(root, 'loop-b'))

      await expect(service.delete('loop-a/x.png')).rejects.toThrow('Storage path cannot be used')
      await expect(service.getUrl('loop-a/x.png')).rejects.toThrow('Storage path cannot be used')
      expect(await service.exists('loop-a/x.png')).toBe(false)
    })

    it('works when the storage directory itself is reached through a link', async () => {
      const realRoot = path.join(sandbox, 'volume')
      await fs.mkdir(realRoot)
      const linkedRoot = path.join(sandbox, 'linked-uploads')
      await fs.symlink(realRoot, linkedRoot)
      const linked = new LocalStorageService(
        new ConfigService({ LOCAL_STORAGE_PATH: linkedRoot, STORAGE_PROVIDER: 'local' }),
        { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
      )

      const result = await linked.upload(Buffer.from('x'), {
        filename: 'a.png',
        mimeType: 'image/png',
        folder: 'f',
      })
      expect(await linked.exists(result.providerFileId)).toBe(true)
      await linked.delete(result.providerFileId)
      expect(await linked.exists(result.providerFileId)).toBe(false)
    })

    it('creates the storage directory on first upload when it does not exist yet', async () => {
      const fresh = new LocalStorageService(
        new ConfigService({
          LOCAL_STORAGE_PATH: path.join(sandbox, 'not', 'yet'),
          STORAGE_PROVIDER: 's3',
        }),
        { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
      )
      expect(await fresh.exists('f/a.png')).toBe(false)
      await expect(fresh.delete('f/a.png')).resolves.toBeUndefined()
      const result = await fresh.upload(Buffer.from('x'), {
        filename: 'a.png',
        mimeType: 'image/png',
        folder: 'f',
      })
      expect(await fresh.exists(result.providerFileId)).toBe(true)
    })
  })

  describe('stored files', () => {
    it('still reads, links and deletes a file stored under a folder uploads now refuse', async () => {
      const legacyId = 'old folder/sub.dir/my file (1).html'
      await fs.mkdir(path.join(root, 'old folder', 'sub.dir'), { recursive: true })
      await fs.writeFile(path.join(root, legacyId), 'legacy')

      expect(await service.exists(legacyId)).toBe(true)
      expect(await service.getUrl(legacyId)).toBe(`https://api.example.test/uploads/${legacyId}`)
      expect(await service.getSignedUrl(legacyId, 60)).toMatch(
        /^https:\/\/api\.example\.test\/uploads\/old%20folder\/sub\.dir\/my%20file%20\(1\)\.html\?expires=\d+&signature=[0-9a-f]{64}$/,
      )

      await service.delete(legacyId)
      expect(await service.exists(legacyId)).toBe(false)
    })

    it('signs an unusually spelled key the way the route reads it back', async () => {
      await fs.mkdir(path.join(root, 'reports'))
      await fs.writeFile(path.join(root, 'reports/q1.png'), 'legacy')

      const link = new URL(await service.getSignedUrl('reports//q1.png', 60))

      expect(link.pathname).toBe('/uploads/reports/q1.png')
      const query = Object.fromEntries(link.searchParams)
      expect(isSignedLocalUpload('spec-key', 'reports/q1.png', query)).toBe(true)
    })

    it.each(['a#b.png', 'a?b=1.png', 'a%20b.png', 'a b.png'])(
      'links %j so the route reads back the same file and signature',
      async name => {
        await fs.mkdir(path.join(root, 'legacy'))
        await fs.writeFile(path.join(root, 'legacy', name), 'legacy')

        const link = new URL(await service.getSignedUrl(`legacy/${name}`, 60))

        expect(link.hash).toBe('')
        expect(decodeURIComponent(link.pathname)).toBe(`/uploads/legacy/${name}`)
        const query = Object.fromEntries(link.searchParams)
        expect(Object.keys(query).sort()).toEqual(['expires', 'signature'])
        expect(isSignedLocalUpload('spec-key', `legacy/${name}`, query)).toBe(true)
      },
    )

    it('delete ignores a file that is already gone', async () => {
      await expect(service.delete('missing/file.png')).resolves.toBeUndefined()
    })

    it('delete reports a failure other than a missing file', async () => {
      await fs.mkdir(path.join(root, 'a-directory'))
      await expect(service.delete('a-directory')).rejects.toThrow()
    })

    it.each(['../../victim.txt', '../victim.txt', 'a/../../../victim.txt'])(
      'refuses to delete, link or probe %j outside the root',
      async id => {
        const victim = path.resolve(root, id)
        await fs.mkdir(path.dirname(victim), { recursive: true })
        await fs.writeFile(victim, 'keep me')

        await expect(service.delete(id)).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getUrl(id)).rejects.toThrow(UnsafeStoragePathError)
        await expect(service.getSignedUrl(id, 60)).rejects.toThrow(UnsafeStoragePathError)
        expect(await service.exists(id)).toBe(false)
        expect(await fs.readFile(victim, 'utf8')).toBe('keep me')
      },
    )

    it('refuses an absolute id', async () => {
      const victim = path.join(sandbox, 'victim.txt')
      await fs.writeFile(victim, 'keep me')
      await expect(service.delete(victim)).rejects.toThrow(UnsafeStoragePathError)
      expect(await fs.readFile(victim, 'utf8')).toBe('keep me')
    })
  })

  it('does not create the directory when another provider is active', async () => {
    const other = path.join(sandbox, 'unused')
    const inactive = new LocalStorageService(
      new ConfigService({ LOCAL_STORAGE_PATH: other, STORAGE_PROVIDER: 's3' }),
      { origin: () => 'https://api.example.test' } as unknown as PublicUrlService,
    )
    await inactive.onModuleInit()
    await expect(fs.access(other)).rejects.toThrow()
    expect(inactive.getProviderName()).toBe('local')
  })
})
