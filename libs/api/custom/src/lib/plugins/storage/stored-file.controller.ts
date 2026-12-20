import { Controller, Get, Param, Res } from '@nestjs/common'
import type { Response } from 'express'
import { Public } from '@nestled-template/api/utils'
import { LOCAL_UPLOADS_CONTENT_SECURITY_POLICY } from '@nestled-template/api/integrations'
import { PUBLIC_FILE_REDIRECT_MAX_AGE_SECONDS, StorageService } from './storage.service'

/**
 * The permanent address of a public stored file: `GET /api/files/:storedFileId`. It redirects to a
 * URL signed for a few minutes, so an avatar or a logo keeps one address that works in an `<img>`
 * while the bucket behind it stays private. No session: only files uploaded as public are served,
 * and every other id is a 404.
 */
@Public()
@Controller('files')
export class StoredFileController {
  constructor(private readonly storageService: StorageService) {}

  @Get(':storedFileId')
  async open(@Param('storedFileId') storedFileId: string, @Res() res: Response): Promise<void> {
    const url = await this.storageService.getPublicFileUrl(storedFileId)

    res.setHeader('Cache-Control', `private, max-age=${PUBLIC_FILE_REDIRECT_MAX_AGE_SECONDS}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', LOCAL_UPLOADS_CONTENT_SECURITY_POLICY)
    res.redirect(302, url)
  }
}
