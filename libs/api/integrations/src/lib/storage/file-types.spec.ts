import {
  detectStorageFileType,
  parseStorageFileTypeList,
  STORAGE_FILE_TYPES,
  STORAGE_IMAGE_TYPE_IDS,
  STORAGE_INLINE_IMAGE_EXTENSIONS,
} from './file-types'

const bytes = (...values: number[]) => Buffer.from(values)
const withBrand = (brand: string) =>
  Buffer.concat([bytes(0, 0, 0, 0x20), Buffer.from(`ftyp${brand}`, 'latin1'), bytes(0, 0, 0, 0)])
const riff = (kind: string) =>
  Buffer.concat([Buffer.from('RIFF'), bytes(1, 2, 3, 4), Buffer.from(kind)])
const u16 = (value: number) => {
  const out = Buffer.alloc(2)
  out.writeUInt16LE(value)
  return out
}
const u32 = (value: number) => {
  const out = Buffer.alloc(4)
  out.writeUInt32LE(value)
  return out
}

/** A real (stored, uncompressed) zip archive: local entries, central directory, end record. */
function zipWith(
  entries: Array<string | [name: string, content: string]>,
  options: { comment?: string; declaredEntries?: number; directorySize?: number } = {},
): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const [name, content] = typeof entry === 'string' ? [entry, 'x'] : entry
    const nameBytes = Buffer.from(name, 'latin1')
    const data = Buffer.from(content, 'latin1')
    const sizes = Buffer.concat([u32(0), u32(data.length), u32(data.length)]) // crc, sizes
    const local = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u32(0), // time, date
      sizes,
      u16(nameBytes.length),
      u16(0),
      nameBytes,
      data,
    ])
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u32(0),
        sizes,
        u16(nameBytes.length),
        u16(0), // extra
        u16(0), // comment
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        nameBytes,
      ]),
    )
    locals.push(local)
    offset += local.length
  }
  const directory = Buffer.concat(central)
  const comment = Buffer.from(options.comment ?? '', 'latin1')
  const count = options.declaredEntries ?? entries.length
  return Buffer.concat([
    ...locals,
    directory,
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(count),
    u16(count),
    u32(options.directorySize ?? directory.length),
    u32(offset),
    u16(comment.length),
    comment,
  ])
}

const OFFICE_NAMES = '[Content_Types].xml word/document.xml xl/workbook.xml ppt/presentation.xml'
const zip = zipWith(['notes.txt'])
const docx = zipWith(['[Content_Types].xml', '_rels/.rels', 'word/document.xml'])
const xlsx = zipWith(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml'])
const pptx = zipWith(['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml'])
const manyEntries = (count: number) => Array.from({ length: count }, (_, index) => `f${index}`)

describe('detectStorageFileType', () => {
  it.each([
    ['png', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0), 'x.bin'],
    ['jpeg', bytes(0xff, 0xd8, 0xff, 0xe0), 'x.png'],
    ['gif', Buffer.from('GIF89a...'), 'x'],
    ['gif', Buffer.from('GIF87a...'), 'x'],
    ['webp', riff('WEBP'), 'x'],
    ['wav', riff('WAVE'), 'x'],
    ['avif', withBrand('avif'), 'x'],
    ['avif', withBrand('avis'), 'x'],
    ['mp4', withBrand('isom'), 'x'],
    ['mp4', withBrand('mp42'), 'x'],
    ['pdf', Buffer.from('%PDF-1.7\n'), 'x.html'],
    ['zip', zip, 'x.zip'],
    ['zip', zip, 'x.html'],
    ['zip', zip, 'x.docx'],
    ['zip', zip, 'x.xlsx'],
    ['zip', zipWith(['word/document.xml']), 'x.docx'],
    ['zip', zipWith(['[Content_Types].xml', 'other/part.xml']), 'x.docx'],
    // The marker names as bytes that are not entry names: in the archive comment, in a stored
    // entry's content, and after a truncated or over-declared directory.
    ['zip', zipWith(['notes.txt'], { comment: OFFICE_NAMES }), 'x.docx'],
    ['zip', zipWith([['notes.txt', OFFICE_NAMES]]), 'x.docx'],
    ['zip', zipWith([['[Content_Types].xml', 'word/document.xml']]), 'x.docx'],
    ['zip', zipWith(['[Content_Types].xml', 'word/document.xml'], { directorySize: 10 }), 'x.docx'],
    ['zip', zipWith(['a.txt'], { declaredEntries: 5, comment: OFFICE_NAMES }), 'x.docx'],
    ['zip', zipWith([...manyEntries(2000), '[Content_Types].xml', 'word/document.xml']), 'x.docx'],
    ['zip', Buffer.concat([bytes(0x50, 0x4b, 0x03, 0x04), Buffer.from(OFFICE_NAMES)]), 'x.docx'],
    ['zip', bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0), 'x.docx'],
    ['docx', zipWith([...manyEntries(50), '[Content_Types].xml', 'word/document.xml']), 'x'],
    ['docx', zipWith(['[Content_Types].xml', 'word/document.xml'], { comment: 'hello' }), 'x'],
    ['docx', docx, 'x.DOCX'],
    ['docx', docx, 'x.zip'],
    ['xlsx', xlsx, 'x.docx'],
    ['pptx', pptx, 'x'],
    ['mp3', Buffer.from('ID3\u0003'), 'x'],
    ['mp3', bytes(0xff, 0xfb, 0x90, 0), 'x'],
    ['txt', Buffer.from('hello\n\tworld\r\n'), 'notes.txt'],
    ['csv', Buffer.from('a,b\n1,2\n'), 'data.CSV'],
    ['json', Buffer.from('{"a":"é"}'), 'data.json'],
    // txt is any UTF-8 text, markup included: it is stored and served as text/plain.
    ['txt', Buffer.from('<!doctype html><script>alert(1)</script>'), 'page.txt'],
  ])('detects %s', (id, buffer, filename) => {
    expect(detectStorageFileType(buffer, filename)).toBe(STORAGE_FILE_TYPES[id])
  })

  it.each([
    ['HTML named .png', Buffer.from('<!doctype html><script>1</script>'), 'x.png'],
    ['HTML named .html', Buffer.from('<html></html>'), 'x.html'],
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'x.svg'],
    ['XML', Buffer.from('<?xml version="1.0"?><a/>'), 'x.xml'],
    ['text with no extension', Buffer.from('hello'), 'x'],
    ['HTML named .htm', Buffer.from('<html></html>'), 'x.htm'],
    ['binary named .txt', bytes(0x68, 0x00, 0x69), 'x.txt'],
    ['control characters named .txt', bytes(0x68, 0x1b, 0x5b), 'x.txt'],
    ['invalid UTF-8 named .txt', bytes(0xc3, 0x28), 'x.txt'],
    ['prose named .json', Buffer.from('just some words'), 'x.json'],
    ['truncated JSON', Buffer.from('{"a":'), 'x.json'],
    ['an unknown RIFF container', riff('AVI '), 'x.avi'],
    ['an unknown ISO brand', withBrand('heic'), 'x.heic'],
    ['an executable', bytes(0x4d, 0x5a, 0x90, 0), 'x.exe'],
    ['an empty file', Buffer.alloc(0), 'x.png'],
    ['a truncated signature', bytes(0x89, 0x50), 'x.png'],
  ])('returns null for %s', (_label, buffer, filename) => {
    expect(detectStorageFileType(buffer, filename)).toBeNull()
  })

  it('works without a file name', () => {
    expect(detectStorageFileType(bytes(0xff, 0xd8, 0xff))?.id).toBe('jpeg')
    expect(detectStorageFileType(Buffer.from('hello'), null)).toBeNull()
  })

  it('has no markup type at all', () => {
    const ids = Object.keys(STORAGE_FILE_TYPES)
    expect(ids).not.toEqual(expect.arrayContaining(['svg']))
    expect(ids).not.toEqual(expect.arrayContaining(['html']))
    expect(Object.values(STORAGE_FILE_TYPES).map(t => t.mimeType)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/svg|html|xml$/)]),
    )
  })
})

describe('image types', () => {
  it('are the raster images, and their extensions are the ones served inline', () => {
    expect(STORAGE_IMAGE_TYPE_IDS).toEqual(['png', 'jpeg', 'gif', 'webp', 'avif'])
    expect([...STORAGE_INLINE_IMAGE_EXTENSIONS].sort()).toEqual(
      ['avif', 'gif', 'jpeg', 'jpg', 'png', 'webp'].sort(),
    )
  })
})

describe('parseStorageFileTypeList', () => {
  it('parses, trims, lower-cases, de-duplicates and reads jpg as jpeg', () => {
    expect(parseStorageFileTypeList(' PNG, jpg,jpeg ,pdf,,')).toEqual(['png', 'jpeg', 'pdf'])
  })

  it.each(['svg', 'html', 'png,exe', 'image/png', 'constructor'])('throws on %j', value => {
    expect(() => parseStorageFileTypeList(value)).toThrow(/Unknown upload type/)
  })
})
