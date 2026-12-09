import { StorageResolver } from './storage.resolver'
import { StorageService } from './storage.service'

describe('StorageResolver.uploadFile', () => {
  it('hands the client folder to uploadUserFile, never to uploadFile as a storage folder', async () => {
    const storageService = {
      uploadUserFile: jest.fn().mockResolvedValue({ id: 'stored-1' }),
      uploadFile: jest.fn(),
    }
    const resolver = new StorageResolver(storageService as unknown as StorageService)
    const file = { filename: 'a.png' } as any

    await expect(resolver.uploadFile(file, 'reports', { id: 'user-123' } as any)).resolves.toEqual({
      id: 'stored-1',
    })

    expect(storageService.uploadUserFile).toHaveBeenCalledWith(file, 'user-123', 'reports')
    expect(storageService.uploadFile).not.toHaveBeenCalled()
  })
})
