import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATABASE_MODELS } from '@nestled-template/api/generated-crud/data-access'

/**
 * Where a stored file lives (provider, key, URLs) is written only by the storage plugin's upload.
 * Generic admin CRUD must not be able to point a row at another object: the plugin's delete and
 * signed-URL paths act on whatever the row names.
 */
const LOCATION_FIELDS = ['provider', 'providerFileId', 'url', 'publicUrl', 'isPublic']

describe('StoredFile generated CRUD', () => {
  it('marks the location fields read-only for the data browser', () => {
    const model = DATABASE_MODELS.find(candidate => candidate.name === 'StoredFile')
    expect(model).toBeDefined()
    for (const name of LOCATION_FIELDS) {
      const field = model?.fields.find(candidate => candidate.name === name)
      expect({ name, isReadOnly: field?.isReadOnly }).toEqual({ name, isReadOnly: true })
    }
  })

  it.each(['CreateStoredFileInput', 'UpdateStoredFileInput'])(
    'leaves the location fields out of %s',
    inputName => {
      const schema = readFileSync(
        join(__dirname, '../../../../../../../api-schema.graphql'),
        'utf8',
      )
      const match = new RegExp(`input ${inputName} \\{([^}]*)\\}`).exec(schema)
      expect(match).not.toBeNull()
      const fields = (match?.[1] ?? '')
        .split('\n')
        .map(line => line.trim().split(':')[0])
        .filter(Boolean)
      expect(fields).toEqual(expect.arrayContaining(['filename', 'mimeType']))
      for (const name of LOCATION_FIELDS) expect(fields).not.toContain(name)
    },
  )
})
