import { ApiGeneratedCrudFeatureModule } from '@nestled-template/api/generated-crud/feature'
import { ApiCoreDataAccessModule } from '@nestled-template/api/core/data-access'
import {
  AdminDataTokenModule,
  AdminModule,
  ApiTokenAuthMiddleware,
  ApiTokensModule,
  AuthModule,
  BillingModule,
  ContactMailerModule,
  McpController,
  McpModule,
  OrganizationModule,
  PlanModule,
  SecurityEventsModule,
  StoragePluginModule,
  SubscriptionModule,
  UserPreferenceModule,
  EmailModule,
  PlatformAccessControlModule,
} from '@nestled-template/api/custom'
import { StripeModule } from '@nestled-template/api/integrations'
import { GlobalAuthGuard, GuardsModule } from '@nestled-template/api/utils'
import { ApiCoreFeatureModule } from '@nestled-template/api/core/feature'
import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { LoggerMiddleware } from './applogger.middleware'
import { ConfigModule } from '@nestjs/config'
import {
  ConfigModule as ApiConfigModule,
  configuration,
  validationSchema,
} from '@nestled-template/api/config'
import { StripeWebhookController } from './webhooks/stripe-webhook.controller'

// Generated and framework infrastructure modules.
export const coreModules = [
  ApiCoreFeatureModule,
  GuardsModule,
  ApiCoreDataAccessModule,
  ApiGeneratedCrudFeatureModule,
]
// Explicit model-adjacent application extensions.
export const defaultModules = [
  // Explicit model-adjacent extensions. Generated CRUD is registered by
  // ApiGeneratedCrudFeatureModule and does not depend on these modules.
  OrganizationModule,
  UserPreferenceModule,
  PlanModule,
  SubscriptionModule,
  EmailModule,
]
// Manually maintained plugin modules (never overwritten by generator)
export const pluginModules = [
  // Manually maintained plugin modules (never overwritten by generator)
  AdminModule,
  AuthModule,
  ContactMailerModule,
  SecurityEventsModule,
  ApiTokensModule,
  AdminDataTokenModule,
  StoragePluginModule,
  StripeModule,
  BillingModule,
  McpModule,
  PlatformAccessControlModule,
]
// Combined modules used in the app
export const appModules = [...coreModules, ...defaultModules, ...pluginModules]

@Module({
  imports: [
    ConfigModule.forRoot({
      load: [configuration],
      validationSchema: validationSchema,
      // @nestjs/config 12 validates through Standard Schema; Joi's own options go in libraryOptions.
      validationOptions: {
        libraryOptions: {
          allowUnknown: true,
          abortEarly: false,
        },
      },
      isGlobal: true,
    }),
    ApiConfigModule,
    ...appModules,
  ],
  controllers: [StripeWebhookController],
  providers: [
    // Fail-closed default. NestJS applies no guard unless one is asked for, so without this an
    // operation that forgets `@UseGuards` is reachable anonymously. Refuses anything that has not
    // declared an access level; the declared guards still perform the actual check.
    { provide: APP_GUARD, useClass: GlobalAuthGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Apply logging middleware to all routes
    consumer.apply(LoggerMiddleware).forRoutes({ path: '*path', method: RequestMethod.ALL })

    // Apply API token auth middleware to MCP routes.
    consumer.apply(ApiTokenAuthMiddleware).forRoutes(McpController)

    // Organization context is attached by the guards (GqlAuthGuard, GqlOrganizationScopedGuard,
    // AccessPolicyGuard) through OrganizationContextService, after authentication. Middleware runs
    // before guards, so it cannot do that job.
  }
}
