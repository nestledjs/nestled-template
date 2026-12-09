import { NextFunction, Request, Response } from 'express'
import { Injectable, Logger, NestMiddleware } from '@nestjs/common'
import { redactUrl } from '@nestled-template/api/config'

@Injectable()
export class LoggerMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP')

  use(request: Request, response: Response, next: NextFunction): void {
    const { ip, method, originalUrl } = request
    const userAgent = request.get('user-agent') || ''

    response.on('finish', () => {
      const { statusCode } = response
      const contentLength = response.get('content-length')

      // Never the raw URL: an OAuth callback carries its `code` in the query string.
      this.logger.log(
        `${method} ${redactUrl(originalUrl)} ${statusCode} ${contentLength} - ${userAgent} ${ip}`,
      )
    })

    next()
  }
}
