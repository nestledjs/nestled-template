import {
  Injectable,
  NestMiddleware,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Request, Response, NextFunction } from 'express'
import { ApiTokensService } from '../plugins/api-tokens/api-tokens.service'
import { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { PublicUrlService } from '@nestled-template/api/config'
import { isSameResource, requestMcpResource } from '@nestledjs/mcp'
import { isAwaitingEmailVerification } from '../shared/account-verification'

type ApiTokenRequest = Request & {
  user?: unknown
  apiTokenId?: string
  apiTokenOrganizationId?: string | null
  /** The token's scopes (`admin:data`...), read by @nestledjs/mcp's resolveMcpCaller. */
  apiTokenScopes?: string[]
}

type ValidatedApiToken = NonNullable<Awaited<ReturnType<ApiTokensService['validateApiToken']>>>

@Injectable()
export class ApiTokenAuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(ApiTokenAuthMiddleware.name)

  constructor(
    private readonly apiTokensService: ApiTokensService,
    private readonly data: ApiCoreDataAccessService,
    private readonly publicUrl: PublicUrlService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** REQUIRE_EMAIL_VERIFICATION, read the way AuthService reads it: off unless turned on. */
  private emailVerificationRequired(): boolean {
    return this.config?.get<boolean>('signupProtection.requireEmailVerification') ?? false
  }

  async use(req: Request, res: Response, next: NextFunction) {
    // Check for Authorization header with Bearer token
    const authHeader = req.headers['authorization'] as string | undefined

    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.substring(7)

      if (!/^[a-f0-9]{64}$/i.test(token)) {
        return next()
      }

      try {
        // Validate the token
        const result = await this.apiTokensService.validateApiToken(token)

        // A token bound to a resource (RFC 8707) must name this API's MCP endpoint, on the same
        // public origin the MCP module's `resolveBaseUrl` uses (a configured public API_URL wins
        // over Host and X-Forwarded-*, so a forged header cannot move it). Unbound tokens (created
        // in settings, or issued by MCP OAuth before binding) still work.
        const mcpResource = requestMcpResource(req, r => this.publicUrl.origin(r))
        if (result?.resource && !isSameResource(result.resource, mcpResource)) {
          this.logger.warn(
            `API token ${result.tokenId} is bound to ${result.resource}; refused here`,
          )
          return next()
        }

        if (result) {
          await this.attachTokenUser(req, result)
        } else {
          this.logger.warn('Invalid or expired API token provided')
        }
      } catch (error) {
        // The lookup failed (the database is down, say): that says nothing about the token.
        // Carrying on without a user would get the MCP client a 401 `invalid_token`, and it would
        // throw away a good token and re-authorize. A 503 tells it to retry instead.
        this.logger.error('Error validating API token', error)
        return next(
          new ServiceUnavailableException('API token validation is temporarily unavailable'),
        )
      }
    }

    // Continue to next middleware/handler
    next()
  }

  /**
   * Load the token's user and attach it to the request. A missing or deactivated user is refused
   * (logged, nothing attached) and the token does not count as used.
   */
  private async attachTokenUser(req: Request, result: ValidatedApiToken): Promise<void> {
    // Load the user and attach to request
    const user = await this.data.user.findUnique({
      where: { id: result.userId },
      include: {
        organizations: {
          include: {
            role: {
              include: {
                permissions: true,
              },
            },
            organization: true,
          },
        },
      },
    })

    if (!user) {
      this.logger.warn(`User not found for valid API token: ${result.userId}`)
    } else if (user.isActive === false) {
      // The same rule JwtStrategy applies to sessions and API tokens: a deactivated account
      // is refused, and its token does not count as used.
      this.logger.warn(`API token ${result.tokenId} belongs to a deactivated user; refused`)
    } else if (this.emailVerificationRequired() && isAwaitingEmailVerification(user)) {
      // Also JwtStrategy's rule: an account that has not verified its email gets no API access,
      // MCP included. A token it was issued before verification was required stops working until
      // the account verifies; nothing is attached, so the MCP endpoint answers 401.
      this.logger.warn(`API token ${result.tokenId} belongs to an unverified account; refused`)
    } else {
      const apiTokenReq = req as ApiTokenRequest
      apiTokenReq.user = user
      apiTokenReq.apiTokenId = result.tokenId
      apiTokenReq.apiTokenOrganizationId = result.organizationId
      // Missing (an older token service) reads as none: no admin data tools.
      apiTokenReq.apiTokenScopes = Array.isArray(result.scopes) ? [...result.scopes] : []
      this.apiTokensService.recordTokenUse(result.tokenId)

      this.logger.log(`API token authentication successful for user ${user.id}`)
    }
  }
}
