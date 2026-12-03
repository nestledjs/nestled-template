import { Module } from '@nestjs/common'
import { AdminDataTokenResolver } from './admin-data-token.resolver'
import { ApiTokensModule } from './api-tokens.module'

/**
 * The superadmin-only `mintAdminDataToken` mutation, apart from ApiTokensModule because its
 * per-operation platform-permission guard needs the app's GuardsModule, which ApiTokensModule's
 * other importers (McpModule, AuthModule) do not bring. Register it in the app's plugin modules.
 */
@Module({
  imports: [ApiTokensModule],
  providers: [AdminDataTokenResolver],
})
export class AdminDataTokenModule {}
