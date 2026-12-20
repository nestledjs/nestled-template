import { isSignedLocalUpload, signLocalUpload } from './local-upload-signature'

const SECRET = 'spec-signing-key'
const FILE = 'user_files/u1/report.pdf'
const NOW = 1_800_000_000_000

describe('local upload links', () => {
  const query = (filePath = FILE, secret = SECRET) =>
    Object.fromEntries(new URLSearchParams(signLocalUpload(secret, filePath, 60, NOW)))

  it('opens the file it was signed for until it expires', () => {
    expect(isSignedLocalUpload(SECRET, FILE, query(), NOW)).toBe(true)
    expect(isSignedLocalUpload(SECRET, FILE, query(), NOW + 59_000)).toBe(true)
    expect(isSignedLocalUpload(SECRET, FILE, query(), NOW + 60_000)).toBe(false)
  })

  it('opens no other file, and is not valid under another key', () => {
    expect(isSignedLocalUpload(SECRET, 'user_files/u2/report.pdf', query(), NOW)).toBe(false)
    expect(isSignedLocalUpload(SECRET, FILE, query(FILE, 'another-key'), NOW)).toBe(false)
  })

  it('cannot have its expiry extended', () => {
    const extended = { ...query(), expires: String(NOW / 1000 + 99_999) }
    expect(isSignedLocalUpload(SECRET, FILE, extended, NOW)).toBe(false)
  })

  it.each([
    undefined,
    {},
    { expires: '1800000060' },
    { signature: 'x' },
    { expires: 'never', signature: 'x' },
    { expires: ['1800000060'], signature: ['x'] },
    { expires: '1800000060', signature: '' },
  ])('refuses the query %j', given => {
    expect(isSignedLocalUpload(SECRET, FILE, given, NOW)).toBe(false)
  })

  it('accepts nothing when there is no key', () => {
    expect(isSignedLocalUpload(undefined, FILE, query(), NOW)).toBe(false)
    expect(isSignedLocalUpload('', FILE, query(FILE, 'x'), NOW)).toBe(false)
  })
})
