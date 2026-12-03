import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSchema, type GraphQLInputObjectType, type GraphQLObjectType } from 'graphql'
import { DATABASE_MODELS } from '@nestled-template/api/generated-crud/data-access'

/**
 * ApiToken has no generated CRUD (`@skipCrud`): through the admin data browser a superadmin session
 * could otherwise extend a token, un-revoke it, hand it to another user, widen an organization
 * token to user-wide, or rewrite its last use. Only ApiTokensService writes tokens; a superadmin
 * revokes one with adminRevokeApiToken. This pins the regenerated API (api-schema.graphql, which
 * CI keeps in step with the code).
 */
describe('ApiToken has no generated CRUD', () => {
  const schema = buildSchema(
    readFileSync(join(__dirname, '../../../../../../../api-schema.graphql'), 'utf8'),
  )
  const mutations = Object.keys(schema.getMutationType()!.getFields())
  const inputFields = (name: string) =>
    Object.keys((schema.getType(name) as GraphQLInputObjectType).getFields())

  it('has no generated create, update or delete mutation, nor their inputs', () => {
    for (const name of ['createApiToken', 'updateApiToken', 'deleteApiToken']) {
      expect(mutations).not.toContain(name)
    }
    expect(schema.getType('CreateApiTokenInput')).toBeUndefined()
    expect(schema.getType('UpdateApiTokenInput')).toBeUndefined()
  })

  it('cannot attach tokens to a user or organization from the other side', () => {
    for (const name of [
      'CreateUserInput',
      'UpdateUserInput',
      'CreateOrganizationInput',
      'UpdateOrganizationInput',
    ]) {
      expect(inputFields(name)).not.toContain('apiTokensIds')
    }
  })

  it('is not in the data browser catalog', () => {
    expect(DATABASE_MODELS.some(model => model.name === 'ApiToken')).toBe(false)
  })

  it('keeps the hand-written ApiToken type, without the hash, generation or resource', () => {
    const fields = Object.keys((schema.getType('ApiToken') as GraphQLObjectType).getFields())
    expect(fields).toEqual(
      expect.arrayContaining(['id', 'name', 'expiresAt', 'revoked', 'organizationId', 'scopes']),
    )
    for (const secret of ['tokenHash', 'authGeneration', 'resource']) {
      expect(fields).not.toContain(secret)
    }
  })

  it('leaves superadmin revocation to adminRevokeApiToken, which takes only the token id', () => {
    const mutation = schema.getMutationType()!.getFields()['adminRevokeApiToken']
    expect(mutation.args.map(arg => arg.name)).toEqual(['tokenId'])
  })
})
