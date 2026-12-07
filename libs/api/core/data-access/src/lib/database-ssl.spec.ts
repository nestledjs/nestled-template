import { databaseSsl } from './database-ssl'

describe('databaseSsl', () => {
  it('uses TLS for hosted databases and when DATABASE_SSL=true', () => {
    expect(databaseSsl('postgresql://u:p@db.abc.us-east-1.rds.amazonaws.com/app', {})).toEqual({
      rejectUnauthorized: false,
    })
    expect(databaseSsl('postgresql://u:p@db.example.com/app', { DATABASE_SSL: 'true' })).toEqual({
      rejectUnauthorized: false,
    })
  })

  it('connects in the clear otherwise', () => {
    expect(databaseSsl('postgresql://u:p@localhost:5432/app', {})).toBeUndefined()
  })
})
