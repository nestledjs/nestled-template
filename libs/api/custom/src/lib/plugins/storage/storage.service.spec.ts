import { Test, TestingModule } from '@nestjs/testing'
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common'
import {
  clampSignedUrlExpiry,
  PUBLIC_FILE_URL_EXPIRY_SECONDS,
  StorageService,
} from './storage.service'
import { StorageProvider } from '@nestled-template/api/prisma'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { StorageFactory } from './storage.factory'
import { Readable } from 'node:stream'
import { ConfigService } from '@nestjs/config'
import { signLocalUpload, UnsafeStoragePathError } from '@nestled-template/api/integrations'
import { PublicUrlService } from '@nestled-template/api/config'

// Real file signatures: the service decides a file's type from its bytes.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46])
const PDF_BYTES = Buffer.from('%PDF-1.7\n')

function upload(filename: string, content: Buffer | string, mimetype = 'application/octet-stream') {
  return {
    filename,
    mimetype,
    createReadStream: () => Readable.from([Buffer.from(content)]),
  } as any
}
describe('StorageService', () => {
  let service: StorageService
  let mockPrisma: any
  let mockStorageFactory: any
  let mockStorageProvider: any
  let configValues: Record<string, string>
  let compile: () => Promise<StorageService>
  beforeEach(async () => {
    mockStorageProvider = {
      upload: jest.fn(),
      delete: jest.fn(),
      getSignedUrl: jest.fn(),
    }
    mockStorageFactory = {
      getStorageProvider: jest.fn().mockReturnValue(mockStorageProvider),
      getProviderByName: jest.fn().mockReturnValue(mockStorageProvider),
    }
    mockPrisma = {
      storedFile: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        delete: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      organization: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      organizationMember: {
        findFirst: jest.fn(),
      },
    }
    configValues = {}
    compile = async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          StorageService,
          {
            provide: ApiCoreDataAccessService,
            useValue: mockPrisma,
          },
          {
            provide: StorageFactory,
            useValue: mockStorageFactory,
          },
          {
            provide: ConfigService,
            useValue: new ConfigService(configValues),
          },
          {
            provide: PublicUrlService,
            useValue: new PublicUrlService(
              new ConfigService({ apiUrl: 'https://api.example.com' }),
            ),
          },
        ],
      }).compile()
      return module.get<StorageService>(StorageService)
    }
    service = await compile()
  })
  describe('uploadFile', () => {
    it('should upload a file and persist metadata', async () => {
      const mockFileUpload = {
        filename: 'test.jpg',
        mimetype: 'image/jpeg',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(JPEG_BYTES)
          stream.push(null)
          return stream
        },
      }
      const mockUploadResult = {
        provider: 'local',
        providerFileId: 'file-123',
        folder: 'uploads',
        filename: 'test.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        url: '/uploads/test.jpg',
        publicUrl: null,
        width: null,
        height: null,
        metadata: {},
      }
      const mockStoredFile = {
        id: 'stored-123',
        provider: StorageProvider.LOCAL,
        providerFileId: 'file-123',
        filename: 'test.jpg',
        originalName: 'test.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        url: '/uploads/test.jpg',
        userId: 'user-123',
      }
      mockStorageProvider.upload.mockResolvedValue(mockUploadResult)
      mockPrisma.storedFile.create.mockResolvedValue(mockStoredFile as any)
      const result = await service.uploadFile(mockFileUpload as any, 'user-123')
      expect(result).toEqual(mockStoredFile)
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          filename: 'test.jpg',
          mimeType: 'image/jpeg',
          isPublic: false,
          userId: 'user-123',
        }),
      )
      expect(mockPrisma.storedFile.create).toHaveBeenCalled()
    })
    it('should upload file with folder option', async () => {
      const mockFileUpload = {
        filename: 'avatar.png',
        mimetype: 'image/png',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(PNG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'avatar-123',
        folder: 'avatars',
        filename: 'avatar.png',
        mimeType: 'image/png',
        size: 6,
        url: '/avatars/avatar.png',
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-avatar',
        folder: 'avatars',
      } as any)
      await service.uploadFile(mockFileUpload as any, 'user-123', {
        folder: 'avatars',
      })
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          folder: 'avatars',
        }),
      )
    })
    it('should upload file with organizationId option', async () => {
      const mockFileUpload = {
        filename: 'logo.png',
        mimetype: 'image/png',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(PNG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'logo-123',
        filename: 'logo.png',
        mimeType: 'image/png',
        size: 4,
        url: '/logos/logo.png',
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-logo',
        organizationId: 'org-123',
      } as any)
      await service.uploadFile(mockFileUpload as any, 'user-123', {
        organizationId: 'org-123',
        folder: 'logos',
      })
      expect(mockPrisma.storedFile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organizationId: 'org-123',
          }),
        }),
      )
    })
    it('should upload file with custom metadata', async () => {
      const mockFileUpload = {
        filename: 'document.pdf',
        mimetype: 'application/pdf',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(PDF_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'doc-123',
        filename: 'document.pdf',
        mimeType: 'application/pdf',
        size: 11,
        url: '/documents/document.pdf',
        metadata: { type: 'document', category: 'legal' },
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-doc',
        metadata: { type: 'document', category: 'legal' },
      } as any)
      await service.uploadFile(mockFileUpload as any, 'user-123', {
        metadata: { type: 'document', category: 'legal' },
        allowedTypes: ['pdf'],
      })
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          metadata: { type: 'document', category: 'legal' },
        }),
      )
    })
  })
  describe('upload folder and file name', () => {
    const stored = { id: 'stored-1' }
    beforeEach(() => {
      mockStorageProvider.upload.mockImplementation(async (_buffer: Buffer, options: any) => ({
        provider: 'local',
        providerFileId: `${options.folder}/${options.filename}`,
        folder: options.folder,
        filename: options.filename,
        mimeType: options.mimeType,
        size: 12,
        url: 'http://localhost/uploads/x',
      }))
      mockPrisma.storedFile.create.mockResolvedValue(stored)
    })

    it('stores a client upload under the caller own folder when no folder is given', async () => {
      await service.uploadUserFile(upload('photo.png', PNG_BYTES), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ folder: 'user_files/user-123' }),
      )
    })

    it('nests a client folder below the caller own folder', async () => {
      await service.uploadUserFile(upload('photo.png', PNG_BYTES), 'user-123', 'reports/2026')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ folder: 'user_files/user-123/reports/2026' }),
      )
      expect(mockPrisma.storedFile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ folder: 'user_files/user-123/reports/2026' }),
        }),
      )
    })

    it.each([
      '../../web/build/client',
      '..',
      'a/../b',
      '/etc',
      'a//b',
      'a/',
      String.raw`a\b`,
      'a\0b',
      'a b',
      'a.b',
      '%2e%2e',
      'a/b/c/d/e',
      'x'.repeat(65),
      `${'a'.repeat(64)}/${'b'.repeat(64)}`,
    ])('refuses the client folder %j and stores nothing', async folder => {
      await expect(
        service.uploadUserFile(upload('photo.png', PNG_BYTES), 'user-123', folder),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
      expect(mockPrisma.storedFile.create).not.toHaveBeenCalled()
    })

    it('accepts a client folder at the limits: four segments, 128 characters', async () => {
      const folder = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(29)].join('/')
      expect(folder).toHaveLength(128)
      await service.uploadUserFile(
        upload('photo.png', PNG_BYTES),
        '3f2b1c9e-8a7d-4e6f-9b1a-2c3d4e5f6a7b',
        folder,
      )
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          folder: `user_files/3f2b1c9e-8a7d-4e6f-9b1a-2c3d4e5f6a7b/${folder}`,
        }),
      )
    })

    it.each(['../other-user', 'a/b', 'has space', '', ''.padEnd(65, 'x')])(
      'refuses an upload for the user id %j, which is not a safe path segment',
      async userId => {
        await expect(
          service.uploadUserFile(upload('photo.png', PNG_BYTES), userId),
        ).rejects.toThrow(BadRequestException)
        expect(mockStorageProvider.upload).not.toHaveBeenCalled()
      },
    )

    it('refuses a logo for an organization id that is not a safe path segment', async () => {
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ role: { name: 'Owner' } })
      mockPrisma.organization.findUnique.mockResolvedValue({ logoId: null })
      await expect(
        service.uploadOrganizationLogo(upload('logo.png', PNG_BYTES), 'user-123', 'org/other'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
    })

    it('refuses an avatar for a user id that is not a single safe path segment', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ avatarId: null })
      await expect(
        service.uploadUserAvatar(upload('a.png', PNG_BYTES), 'user/other'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
    })

    it('answers a path the provider refuses with a plain 400', async () => {
      mockStorageProvider.upload.mockRejectedValue(
        new UnsafeStoragePathError('Storage path leaves the storage root through a link'),
      )
      const attempt = service.uploadFile(upload('photo.png', PNG_BYTES), 'user-123', {
        folder: 'reports',
      })
      await expect(attempt).rejects.toThrow(BadRequestException)
      await expect(attempt).rejects.toThrow('Invalid folder')
      expect(mockPrisma.storedFile.create).not.toHaveBeenCalled()
    })

    it('passes any other provider failure through unchanged', async () => {
      const failure = new Error('bucket unavailable')
      mockStorageProvider.upload.mockRejectedValue(failure)
      await expect(service.uploadFile(upload('photo.png', PNG_BYTES), 'user-123')).rejects.toBe(
        failure,
      )
    })

    it('holds a server-side folder to the same allowlist', async () => {
      await expect(
        service.uploadFile(upload('photo.png', PNG_BYTES), 'user-123', { folder: '../outside' }),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
    })

    it('rebuilds the stored name: no directory part, and the extension of the detected type', async () => {
      await service.uploadFile(upload('../../evil dir/my photo.html', PNG_BYTES), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ filename: 'my_photo.png', mimeType: 'image/png' }),
      )
      expect(mockPrisma.storedFile.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ originalName: 'my photo.html' }),
        }),
      )
    })

    it('keeps the original name as a bounded label without control characters', async () => {
      await service.uploadFile(upload(`a\u0000b\n${'x'.repeat(400)}.png`, PNG_BYTES), 'user-123')
      const { originalName } = mockPrisma.storedFile.create.mock.calls[0][0].data
      expect(originalName.startsWith('abxxx')).toBe(true)
      expect(originalName).toHaveLength(255)
    })

    it('names a file with no usable name "file"', async () => {
      await service.uploadFile(upload('', PNG_BYTES), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ filename: 'file.png' }),
      )
      expect(mockPrisma.storedFile.create.mock.calls[0][0].data.originalName).toBe('file')
    })
  })

  describe('upload type validation', () => {
    const html = '<!doctype html><script>alert(1)</script>'
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'

    beforeEach(() => {
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'x',
        filename: 'x',
        mimeType: 'x',
        size: 1,
        url: 'x',
      })
      mockPrisma.storedFile.create.mockResolvedValue({ id: 'stored-1' })
      mockPrisma.user.findUnique.mockResolvedValue({ avatarId: null })
      mockPrisma.user.update.mockResolvedValue({})
      mockPrisma.organization.findUnique.mockResolvedValue({ logoId: null })
      mockPrisma.organization.update.mockResolvedValue({})
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ role: { name: 'Owner' } })
    })

    it.each([
      ['an HTML file declared as an image', 'a.png', html, 'image/png'],
      ['an HTML file', 'a.html', html, 'text/html'],
      ['an SVG file', 'a.svg', svg, 'image/svg+xml'],
      ['an empty file', 'a.png', '', 'image/png'],
    ])('refuses %s as a general upload', async (_label, filename, content, mimetype) => {
      await expect(
        service.uploadFile(upload(filename, content, mimetype), 'user-123'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
      expect(mockPrisma.storedFile.create).not.toHaveBeenCalled()
    })

    it('refuses a non-image avatar and leaves the current avatar alone', async () => {
      await expect(
        service.uploadUserAvatar(upload('a.html', html, 'image/png'), 'user-123'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
      expect(mockPrisma.user.update).not.toHaveBeenCalled()
    })

    it('refuses a non-image organization logo', async () => {
      await expect(
        service.uploadOrganizationLogo(upload('a.svg', svg, 'image/png'), 'user-123', 'org-123'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
      expect(mockPrisma.organization.update).not.toHaveBeenCalled()
    })

    it('ignores the declared MIME type: the stored type is the detected one', async () => {
      await service.uploadFile(upload('a.gif', JPEG_BYTES, 'text/html'), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ filename: 'a.jpg', mimeType: 'image/jpeg' }),
      )
    })

    it('allows only images by default', async () => {
      await expect(service.uploadFile(upload('a.pdf', PDF_BYTES), 'user-123')).rejects.toThrow(
        /Allowed types: png, jpeg, gif, webp, avif/,
      )
    })

    it('STORAGE_ALLOWED_UPLOAD_TYPES widens general uploads but never avatars', async () => {
      configValues['STORAGE_ALLOWED_UPLOAD_TYPES'] = 'png, JPG ,pdf'
      service = await compile()

      await service.uploadFile(upload('a.pdf', PDF_BYTES), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ filename: 'a.pdf', mimeType: 'application/pdf' }),
      )

      await expect(
        service.uploadUserAvatar(upload('a.pdf', PDF_BYTES), 'user-123'),
      ).rejects.toThrow(BadRequestException)
    })

    it('stores markup named .txt as plain text when txt is allowed, and never as HTML', async () => {
      configValues['STORAGE_ALLOWED_UPLOAD_TYPES'] = 'txt'
      service = await compile()

      await service.uploadFile(upload('page.txt', html, 'text/html'), 'user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ filename: 'page.txt', mimeType: 'text/plain; charset=utf-8' }),
      )

      mockStorageProvider.upload.mockClear()
      await expect(
        service.uploadFile(upload('page.html', html, 'text/plain'), 'user-123'),
      ).rejects.toThrow(BadRequestException)
      expect(mockStorageProvider.upload).not.toHaveBeenCalled()
    })

    it('a blank STORAGE_ALLOWED_UPLOAD_TYPES means the default', async () => {
      configValues['STORAGE_ALLOWED_UPLOAD_TYPES'] = '  '
      service = await compile()
      await expect(service.uploadFile(upload('a.pdf', PDF_BYTES), 'user-123')).rejects.toThrow(
        BadRequestException,
      )
      await expect(
        service.uploadFile(upload('a.png', PNG_BYTES), 'user-123'),
      ).resolves.toBeDefined()
    })

    it.each(['svg', 'html', 'png,exe'])(
      'refuses to start with STORAGE_ALLOWED_UPLOAD_TYPES=%s',
      async value => {
        configValues['STORAGE_ALLOWED_UPLOAD_TYPES'] = value
        await expect(compile()).rejects.toThrow(/Unknown upload type/)
      },
    )
  })

  describe('uploadUserAvatar', () => {
    it('should upload user avatar to avatars folder', async () => {
      const mockFileUpload = {
        filename: 'avatar.jpg',
        mimetype: 'image/jpeg',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(JPEG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'avatar-123',
        folder: 'avatars',
        filename: 'avatar.jpg',
        mimeType: 'image/jpeg',
        size: 6,
        url: '/avatars/avatar.jpg',
        metadata: { type: 'avatar' },
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-avatar',
        folder: 'user_avatars/user-123',
      } as any)
      // No existing avatar
      mockPrisma.user.findUnique.mockResolvedValue({ avatarId: null })
      mockPrisma.user.update.mockResolvedValue({})
      const result = await service.uploadUserAvatar(mockFileUpload as any, 'user-123')
      expect(result.folder).toBe('user_avatars/user-123')
      expect(mockStorageProvider.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          folder: 'user_avatars/user-123',
        }),
      )
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-123' },
        data: { avatarId: 'stored-avatar' },
      })
    })
  })
  describe('uploadOrganizationLogo', () => {
    it('should upload organization logo to logos folder', async () => {
      const mockFileUpload = {
        filename: 'logo.png',
        mimetype: 'image/png',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(PNG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'logo-123',
        folder: 'logos',
        filename: 'logo.png',
        mimeType: 'image/png',
        size: 4,
        url: '/logos/logo.png',
        metadata: { type: 'logo' },
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-logo',
        folder: 'org_avatars/org-123',
        organizationId: 'org-123',
      } as any)
      // Mock org membership check (Owner/Admin)
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ role: { name: 'Owner' } })
      // No existing logo
      mockPrisma.organization.findUnique.mockResolvedValue({ logoId: null })
      mockPrisma.organization.update.mockResolvedValue({})
      const result = await service.uploadOrganizationLogo(
        mockFileUpload as any,
        'user-123',
        'org-123',
      )
      expect(result.folder).toBe('org_avatars/org-123')
      expect(result.organizationId).toBe('org-123')
      expect(mockPrisma.organization.update).toHaveBeenCalledWith({
        where: { id: 'org-123' },
        data: { logoId: 'stored-logo' },
      })
    })
  })
  describe('deleteFile', () => {
    it('should delete file from storage and database', async () => {
      const mockStoredFile = {
        id: 'stored-123',
        providerFileId: 'file-123',
        userId: 'user-123',
        filename: 'test.jpg',
        provider: StorageProvider.LOCAL,
      }
      mockPrisma.storedFile.findUnique.mockResolvedValue(mockStoredFile as any)
      mockStorageFactory.getProviderByName = jest.fn().mockReturnValue(mockStorageProvider)
      mockStorageProvider.delete.mockResolvedValue(undefined)
      mockPrisma.storedFile.delete.mockResolvedValue(mockStoredFile as any)
      await service.deleteFile('stored-123', 'user-123')
      expect(mockPrisma.storedFile.findUnique).toHaveBeenCalledWith({
        where: { id: 'stored-123' },
      })
      expect(mockStorageFactory.getProviderByName).toHaveBeenCalledWith('local')
      expect(mockStorageProvider.delete).toHaveBeenCalledWith('file-123')
      expect(mockPrisma.storedFile.delete).toHaveBeenCalledWith({
        where: { id: 'stored-123' },
      })
    })
    it('should throw NotFoundException when file does not exist', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue(null)
      await expect(service.deleteFile('non-existent', 'user-123')).rejects.toThrow(
        NotFoundException,
      )
      await expect(service.deleteFile('non-existent', 'user-123')).rejects.toThrow(
        'Upload not found: non-existent',
      )
    })
    it('should throw NotFoundException when user does not own the file', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        userId: 'different-user',
      } as any)
      await expect(service.deleteFile('stored-123', 'user-123')).rejects.toThrow(NotFoundException)
      await expect(service.deleteFile('stored-123', 'user-123')).rejects.toThrow(
        'Upload not found: stored-123',
      )
      // Should not call delete if user doesn't own the file
      expect(mockStorageProvider.delete).not.toHaveBeenCalled()
      expect(mockPrisma.storedFile.delete).not.toHaveBeenCalled()
    })
  })
  describe('getUserFiles', () => {
    it('should return user files with default pagination', async () => {
      const mockFiles = [
        { id: 'file-1', userId: 'user-123', filename: 'file1.jpg' },
        { id: 'file-2', userId: 'user-123', filename: 'file2.png' },
      ]
      mockPrisma.storedFile.findMany.mockResolvedValue(mockFiles as any)
      const result = await service.getUserFiles('user-123')
      expect(result).toEqual(mockFiles)
      expect(mockPrisma.storedFile.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-123' },
        take: 50,
        skip: 0,
        orderBy: { createdAt: 'desc' },
      })
    })
    it('should return user files with custom pagination', async () => {
      mockPrisma.storedFile.findMany.mockResolvedValue([])
      await service.getUserFiles('user-123', 10, 20)
      expect(mockPrisma.storedFile.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-123' },
        take: 10,
        skip: 20,
        orderBy: { createdAt: 'desc' },
      })
    })
  })
  describe('getOrganizationFiles', () => {
    it('should return organization files with default pagination', async () => {
      const mockFiles = [
        { id: 'file-1', organizationId: 'org-123', filename: 'logo.png' },
        { id: 'file-2', organizationId: 'org-123', filename: 'banner.jpg' },
      ]
      mockPrisma.storedFile.findMany.mockResolvedValue(mockFiles as any)
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ id: 'member-1' } as any)
      const result = await service.getOrganizationFiles('org-123', 'user-1')
      expect(result).toEqual(mockFiles)
      expect(mockPrisma.storedFile.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123' },
        take: 50,
        skip: 0,
        orderBy: { createdAt: 'desc' },
      })
    })
    it('should return organization files with custom pagination', async () => {
      mockPrisma.storedFile.findMany.mockResolvedValue([])
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ id: 'member-1' } as any)
      await service.getOrganizationFiles('org-123', 'user-1', 25, 10)
      expect(mockPrisma.storedFile.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123' },
        take: 25,
        skip: 10,
        orderBy: { createdAt: 'desc' },
      })
    })

    // The organization id is supplied by the caller. Without a membership check any authenticated
    // user could list any organization's files just by naming it.
    it('refuses to list files for an organization the caller does not belong to', async () => {
      mockPrisma.organizationMember.findFirst.mockResolvedValue(null)

      await expect(service.getOrganizationFiles('org-999', 'outsider')).rejects.toThrow(
        ForbiddenException,
      )
      await expect(service.getOrganizationFiles('org-999', 'outsider')).rejects.toThrow(
        'You are not a member of that organization',
      )
      expect(mockPrisma.storedFile.findMany).not.toHaveBeenCalled()
    })
  })
  describe('getSignedUrl', () => {
    const privateFile = { isPublic: false, mimeType: 'application/pdf' }

    it('should return signed URL for a file', async () => {
      const mockStoredFile = {
        id: 'stored-123',
        providerFileId: 'file-123',
        filename: 'private.pdf',
        provider: StorageProvider.LOCAL,
        isPublic: false,
        mimeType: 'application/pdf',
        userId: 'owner-1',
        organizationId: null,
      }
      mockPrisma.storedFile.findUnique.mockResolvedValue(mockStoredFile as any)
      mockStorageFactory.getProviderByName = jest.fn().mockReturnValue(mockStorageProvider)
      mockStorageProvider.getSignedUrl.mockResolvedValue(
        'https://storage.example.com/file-123?signature=abc123&expires=3600',
      )
      const result = await service.getSignedUrl('stored-123', 'owner-1')
      expect(result).toBe('https://storage.example.com/file-123?signature=abc123&expires=3600')
      expect(mockStorageFactory.getProviderByName).toHaveBeenCalledWith('local')
      expect(mockStorageProvider.getSignedUrl).toHaveBeenCalledWith('file-123', 3600, privateFile)
    })
    it('should return signed URL with custom expiration', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'file-123',
        provider: StorageProvider.LOCAL,
        isPublic: false,
        mimeType: 'application/pdf',
        userId: 'owner-1',
        organizationId: null,
      } as any)
      mockStorageFactory.getProviderByName = jest.fn().mockReturnValue(mockStorageProvider)
      mockStorageProvider.getSignedUrl.mockResolvedValue('https://signed-url.com')
      await service.getSignedUrl('stored-123', 'owner-1', 7200)
      expect(mockStorageFactory.getProviderByName).toHaveBeenCalledWith('local')
      expect(mockStorageProvider.getSignedUrl).toHaveBeenCalledWith('file-123', 7200, privateFile)
    })
    it.each([
      ['a lifetime over 24 hours', 10 * 365 * 24 * 3600, 86400],
      ['a lifetime under a minute', 1, 60],
      ['a zero lifetime', 0, 60],
      ['a negative lifetime', -500, 60],
      ['no lifetime', undefined, 3600],
      ['a null lifetime', null, 3600],
    ])('clamps %s before signing', async (_case, requested, signed) => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'file-123',
        provider: StorageProvider.LOCAL,
        isPublic: false,
        mimeType: 'application/pdf',
        userId: 'owner-1',
        organizationId: null,
      } as any)
      mockStorageFactory.getProviderByName = jest.fn().mockReturnValue(mockStorageProvider)
      mockStorageProvider.getSignedUrl.mockResolvedValue('https://signed-url.com')

      await service.getSignedUrl('stored-123', 'owner-1', requested)

      expect(mockStorageProvider.getSignedUrl).toHaveBeenCalledWith('file-123', signed, privateFile)
    })
    it('signs a public file as public, so Cloudinary picks its delivery type', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'avatars/me',
        provider: StorageProvider.CLOUDINARY,
        isPublic: true,
        mimeType: 'image/png',
        userId: 'owner-1',
        organizationId: null,
      } as any)
      mockStorageFactory.getProviderByName = jest.fn().mockReturnValue(mockStorageProvider)
      mockStorageProvider.getSignedUrl.mockResolvedValue('https://signed-url.com')

      await service.getSignedUrl('stored-123', 'owner-1')

      expect(mockStorageFactory.getProviderByName).toHaveBeenCalledWith('cloudinary')
      expect(mockStorageProvider.getSignedUrl).toHaveBeenCalledWith('avatars/me', 3600, {
        isPublic: true,
        mimeType: 'image/png',
      })
    })
    it('clampSignedUrlExpiry keeps values inside the bounds and drops fractions', () => {
      expect(clampSignedUrlExpiry(60)).toBe(60)
      expect(clampSignedUrlExpiry(86400)).toBe(86400)
      expect(clampSignedUrlExpiry(90.9)).toBe(90)
      expect(clampSignedUrlExpiry(Number.NaN)).toBe(3600)
      expect(clampSignedUrlExpiry(Number.POSITIVE_INFINITY)).toBe(3600)
    })
    it('should throw NotFoundException when file does not exist', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue(null)
      await expect(service.getSignedUrl('non-existent', 'user-1')).rejects.toThrow(
        NotFoundException,
      )
      await expect(service.getSignedUrl('non-existent', 'user-1')).rejects.toThrow(
        'Upload not found: non-existent',
      )
    })

    // These are the regressions. The service used to fetch the row and hand back a signed URL with
    // no entitlement check at all — a signed URL is a bearer credential for the file's bytes, so
    // any authenticated caller who knew or guessed an id could read any private file.
    it('refuses a private file the caller neither owns nor shares an organization with', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'file-123',
        provider: StorageProvider.LOCAL,
        userId: 'someone-else',
        organizationId: null,
      } as any)

      // Not-found rather than forbidden, matching deleteFile: probing ids must not reveal which exist.
      await expect(service.getSignedUrl('stored-123', 'intruder')).rejects.toThrow(
        NotFoundException,
      )
      await expect(service.getSignedUrl('stored-123', 'intruder')).rejects.toThrow(
        'Upload not found: stored-123',
      )
      expect(mockStorageProvider.getSignedUrl).not.toHaveBeenCalled()
    })

    it('allows a member of the organization that owns the file', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'file-123',
        provider: StorageProvider.LOCAL,
        userId: null,
        organizationId: 'org-123',
      } as any)
      mockPrisma.organizationMember.findFirst.mockResolvedValue({ id: 'member-1' } as any)
      mockStorageProvider.getSignedUrl.mockResolvedValue('https://signed-url.com')

      await expect(service.getSignedUrl('stored-123', 'member-user')).resolves.toBe(
        'https://signed-url.com',
      )
    })

    it('refuses a non-member of the organization that owns the file', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'stored-123',
        providerFileId: 'file-123',
        provider: StorageProvider.LOCAL,
        userId: null,
        organizationId: 'org-123',
      } as any)
      mockPrisma.organizationMember.findFirst.mockResolvedValue(null)

      await expect(service.getSignedUrl('stored-123', 'outsider')).rejects.toThrow(
        NotFoundException,
      )
      await expect(service.getSignedUrl('stored-123', 'outsider')).rejects.toThrow(
        'Upload not found: stored-123',
      )
      expect(mockStorageProvider.getSignedUrl).not.toHaveBeenCalled()
    })

    it('refuses a file owned by neither a user nor an organization', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({
        id: 'orphan',
        providerFileId: 'file-x',
        provider: StorageProvider.LOCAL,
        userId: null,
        organizationId: null,
      } as any)

      await expect(service.getSignedUrl('orphan', 'anyone')).rejects.toThrow(NotFoundException)
      await expect(service.getSignedUrl('orphan', 'anyone')).rejects.toThrow('Upload not found')
    })
  })
  describe('file URLs', () => {
    beforeEach(() => mockPrisma.storedFile.create.mockResolvedValue({ id: 'stored-1' }))
    const stored = () => mockPrisma.storedFile.create.mock.calls[0][0].data
    const uploaded = (extra: object) =>
      mockStorageProvider.upload.mockResolvedValue({
        provider: 's3',
        providerFileId: 'user_avatars/u1/me.png',
        filename: 'me.png',
        mimeType: 'image/png',
        size: 12,
        ...extra,
      })

    it('stores the file route for a public file in a private bucket', async () => {
      uploaded({})
      await service.uploadFile(upload('me.png', PNG_BYTES), 'u1', { isPublic: true })

      const route = `https://api.example.com/api/files/${stored().id}`
      expect(stored()).toMatchObject({ isPublic: true, url: route, publicUrl: route })
    })

    it('gives a private file there no public URL', async () => {
      uploaded({})
      await service.uploadFile(upload('me.png', PNG_BYTES), 'u1')
      expect(stored()).toMatchObject({
        isPublic: false,
        url: `https://api.example.com/api/files/${stored().id}`,
        publicUrl: null,
      })
    })

    it('keeps the permanent URL of a provider that has one', async () => {
      const url = 'https://cdn.example.com/me.png'
      uploaded({ url, publicUrl: url })
      await service.uploadFile(upload('me.png', PNG_BYTES), 'u1', { isPublic: true })
      expect(stored()).toMatchObject({ url, publicUrl: url })
    })
  })

  describe('getPublicFileUrl', () => {
    const file = {
      provider: StorageProvider.S3,
      providerFileId: 'user_avatars/u1/me.png',
      mimeType: 'image/png',
    }

    it('signs a short-lived URL for a public file', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({ ...file, isPublic: true })
      mockStorageProvider.getSignedUrl.mockResolvedValue('https://signed.example.com')

      expect(await service.getPublicFileUrl('file-1')).toBe('https://signed.example.com')
      expect(mockStorageFactory.getProviderByName).toHaveBeenCalledWith('s3')
      expect(mockStorageProvider.getSignedUrl).toHaveBeenCalledWith(
        file.providerFileId,
        PUBLIC_FILE_URL_EXPIRY_SECONDS,
        { isPublic: true, mimeType: 'image/png' },
      )
    })

    it('answers a private file exactly like an unknown id, and signs nothing', async () => {
      mockPrisma.storedFile.findUnique.mockResolvedValue({ ...file, isPublic: false })
      const refused = await service.getPublicFileUrl('file-1').catch(error => error)
      mockPrisma.storedFile.findUnique.mockResolvedValue(null)
      const unknown = await service.getPublicFileUrl('file-2').catch(error => error)

      expect(refused).toBeInstanceOf(NotFoundException)
      expect(unknown.getResponse()).toEqual(refused.getResponse())
      expect(mockStorageProvider.getSignedUrl).not.toHaveBeenCalled()
    })
  })

  describe('mayServeLocalUpload', () => {
    const filePath = 'user_files/u1/a.png'
    beforeEach(async () => {
      configValues['JWT_SECRET'] = 'spec-key'
      service = await compile()
    })

    it('serves a file that is public', async () => {
      mockPrisma.storedFile.findFirst.mockResolvedValue({ id: 'file-1' })
      expect(await service.mayServeLocalUpload(filePath, {})).toBe(true)
      expect(mockPrisma.storedFile.findFirst.mock.calls[0][0].where).toEqual({
        provider: StorageProvider.LOCAL,
        providerFileId: filePath,
        isPublic: true,
      })
    })

    it('serves any other file only with a link signed for it', async () => {
      mockPrisma.storedFile.findFirst.mockResolvedValue(null)
      const query = Object.fromEntries(
        new URLSearchParams(signLocalUpload('spec-key', filePath, 60)),
      )
      expect(await service.mayServeLocalUpload(filePath, query)).toBe(true)
      expect(await service.mayServeLocalUpload('user_files/u2/b.png', query)).toBe(false)
      expect(await service.mayServeLocalUpload(filePath, {})).toBe(false)
    })
  })

  describe('Provider mapping', () => {
    it('should map LOCAL provider correctly', async () => {
      const mockFileUpload = {
        filename: 'test.jpg',
        mimetype: 'image/jpeg',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(JPEG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 'local',
        providerFileId: 'file-123',
        filename: 'test.jpg',
        mimeType: 'image/jpeg',
        size: 4,
        url: '/uploads/test.jpg',
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-123',
        provider: StorageProvider.LOCAL,
      } as any)
      const result = await service.uploadFile(mockFileUpload as any, 'user-123')
      expect(result.provider).toBe(StorageProvider.LOCAL)
    })
    it('should map S3 provider correctly', async () => {
      const mockFileUpload = {
        filename: 'test.jpg',
        mimetype: 'image/jpeg',
        createReadStream: () => {
          const stream = new Readable()
          stream.push(JPEG_BYTES)
          stream.push(null)
          return stream
        },
      }
      mockStorageProvider.upload.mockResolvedValue({
        provider: 's3',
        providerFileId: 'file-456',
        filename: 'test.jpg',
        mimeType: 'image/jpeg',
        size: 4,
        url: 'https://s3.amazonaws.com/bucket/test.jpg',
      })
      mockPrisma.storedFile.create.mockResolvedValue({
        id: 'stored-456',
        provider: StorageProvider.S3,
      } as any)
      const result = await service.uploadFile(mockFileUpload as any, 'user-123')
      expect(result.provider).toBe(StorageProvider.S3)
    })
  })
})
