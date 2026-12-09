/**
 * File types the storage plugin can recognise from a file's own bytes.
 *
 * The type a client declares (the multipart MIME type, the file name's extension) is whatever the
 * client chose to send, so it decides nothing. An upload is identified from its content, and the
 * stored extension and MIME type come from this table. Markup that a browser would run (HTML, SVG,
 * XML) is deliberately not a type here, so it can never be allowed.
 */
export interface StorageFileType {
  /** The name used in allowlists (STORAGE_ALLOWED_UPLOAD_TYPES). */
  id: string
  mimeType: string
  /** Canonical extension, without the dot. */
  extension: string
  /** A raster image a browser can show inline without running anything. */
  inlineImage: boolean
}

function type(
  id: string,
  mimeType: string,
  extension = id,
  inlineImage = false,
): Readonly<StorageFileType> {
  return Object.freeze({ id, mimeType, extension, inlineImage })
}

export const STORAGE_FILE_TYPES: Readonly<Record<string, Readonly<StorageFileType>>> =
  Object.freeze({
    png: type('png', 'image/png', 'png', true),
    jpeg: type('jpeg', 'image/jpeg', 'jpg', true),
    gif: type('gif', 'image/gif', 'gif', true),
    webp: type('webp', 'image/webp', 'webp', true),
    avif: type('avif', 'image/avif', 'avif', true),
    pdf: type('pdf', 'application/pdf'),
    zip: type('zip', 'application/zip'),
    docx: type('docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    xlsx: type('xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    pptx: type('pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    mp3: type('mp3', 'audio/mpeg'),
    wav: type('wav', 'audio/wav'),
    mp4: type('mp4', 'video/mp4'),
    txt: type('txt', 'text/plain; charset=utf-8'),
    csv: type('csv', 'text/csv; charset=utf-8'),
    json: type('json', 'application/json'),
  })

const KNOWN_TYPE_IDS: ReadonlySet<string> = new Set(Object.keys(STORAGE_FILE_TYPES))

/** Raster images: what an avatar or a logo may be. */
export const STORAGE_IMAGE_TYPE_IDS: readonly string[] = Object.freeze(
  Object.values(STORAGE_FILE_TYPES)
    .filter(fileType => fileType.inlineImage)
    .map(fileType => fileType.id),
)

/** File extensions (lower case, no dot) that the local uploads route serves inline. */
export const STORAGE_INLINE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...STORAGE_IMAGE_TYPE_IDS.map(id => STORAGE_FILE_TYPES[id].extension),
  'jpeg',
])

// Office Open XML documents are zip archives. Which kind one is comes from the entry names in the
// archive's central directory (its table of contents): the content-types part every such document
// has, and the main part of each kind. Entry data and the archive comment are never searched, so
// an archive that merely contains those names as bytes somewhere is a plain zip.
const OFFICE_CONTENT_TYPES_ENTRY = '[Content_Types].xml'
const OFFICE_MAIN_PARTS: ReadonlyArray<readonly [entry: string, id: string]> = [
  ['word/document.xml', 'docx'],
  ['xl/workbook.xml', 'xlsx'],
  ['ppt/presentation.xml', 'pptx'],
]
const ZIP_END_RECORD_SIGNATURE = 0x06054b50
const ZIP_END_RECORD_LENGTH = 22
const ZIP_COMMENT_MAX_LENGTH = 0xffff
const ZIP_ENTRY_SIGNATURE = 0x02014b50
const ZIP_ENTRY_HEADER_LENGTH = 46
// Bounds on the scan: an Office document has a few dozen entries.
const ZIP_MAX_ENTRIES_SCANNED = 2000
const ZIP_MAX_DIRECTORY_BYTES = 1024 * 1024
const TEXT_EXTENSIONS = new Set(['txt', 'csv', 'json'])
const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'dash',
  'mmp4',
  'M4V ',
])
const AVIF_BRANDS = new Set(['avif', 'avis'])
const MP3_FRAME_SECOND_BYTES = new Set([0xfb, 0xfa, 0xf3, 0xf2])

function startsWith(buffer: Buffer, bytes: readonly number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) return false
  return bytes.every((byte, index) => buffer[offset + index] === byte)
}

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.length >= end ? buffer.toString('latin1', start, end) : ''
}

function extensionOf(filename: string | null | undefined): string {
  const name = String(filename ?? '')
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** Valid UTF-8 with no NUL and no control characters other than tab, line feed, carriage return. */
function isPlainText(buffer: Buffer): boolean {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return false
  }
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return false
    }
  }
  return true
}

/**
 * Where the central directory is, from the end-of-central-directory record: the last one whose
 * comment runs exactly to the end of the file. Null when there is none, or for a zip64 archive.
 */
function zipCentralDirectory(
  buffer: Buffer,
): { offset: number; end: number; entries: number } | null {
  const lowest = Math.max(0, buffer.length - ZIP_END_RECORD_LENGTH - ZIP_COMMENT_MAX_LENGTH)
  for (let at = buffer.length - ZIP_END_RECORD_LENGTH; at >= lowest; at--) {
    if (buffer.readUInt32LE(at) !== ZIP_END_RECORD_SIGNATURE) continue
    if (at + ZIP_END_RECORD_LENGTH + buffer.readUInt16LE(at + 20) !== buffer.length) continue

    const entries = buffer.readUInt16LE(at + 10)
    const size = buffer.readUInt32LE(at + 12)
    const offset = buffer.readUInt32LE(at + 16)
    if (entries === 0xffff || offset === 0xffffffff || offset + size > at) return null
    return { offset, end: offset + Math.min(size, ZIP_MAX_DIRECTORY_BYTES), entries }
  }
  return null
}

/** The entry names in a zip's central directory, up to the scan bounds. No data is decompressed. */
function zipEntryNames(buffer: Buffer): Set<string> {
  const names = new Set<string>()
  const directory = zipCentralDirectory(buffer)
  if (!directory) return names

  let at = directory.offset
  const count = Math.min(directory.entries, ZIP_MAX_ENTRIES_SCANNED)
  for (let index = 0; index < count; index++) {
    if (at + ZIP_ENTRY_HEADER_LENGTH > directory.end) break
    if (buffer.readUInt32LE(at) !== ZIP_ENTRY_SIGNATURE) break

    const nameLength = buffer.readUInt16LE(at + 28)
    const nameEnd = at + ZIP_ENTRY_HEADER_LENGTH + nameLength
    if (nameEnd > directory.end) break
    names.add(buffer.toString('latin1', at + ZIP_ENTRY_HEADER_LENGTH, nameEnd))

    at = nameEnd + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32)
  }
  return names
}

function detectZipType(buffer: Buffer): string {
  const names = zipEntryNames(buffer)
  if (!names.has(OFFICE_CONTENT_TYPES_ENTRY)) return 'zip'
  const office = OFFICE_MAIN_PARTS.find(([entry]) => names.has(entry))
  return office ? office[1] : 'zip'
}

function isJson(buffer: Buffer): boolean {
  try {
    JSON.parse(buffer.toString('utf8'))
    return true
  } catch {
    return false
  }
}

function detectImageType(buffer: Buffer): string | null {
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png'
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg'

  const head6 = ascii(buffer, 0, 6)
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif'

  return null
}

/** RIFF (webp, wav) and ISO base media (avif, mp4) containers: the kind is named inside. */
function detectContainerType(buffer: Buffer): string | null {
  const kind = ascii(buffer, 8, 12)

  if (ascii(buffer, 0, 4) === 'RIFF') {
    if (kind === 'WEBP') return 'webp'
    return kind === 'WAVE' ? 'wav' : null
  }
  if (ascii(buffer, 4, 8) === 'ftyp') {
    if (AVIF_BRANDS.has(kind)) return 'avif'
    return MP4_BRANDS.has(kind) ? 'mp4' : null
  }

  return null
}

function detectDocumentOrAudioType(buffer: Buffer): string | null {
  if (ascii(buffer, 0, 5) === '%PDF-') return 'pdf'
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04])) return detectZipType(buffer)
  if (ascii(buffer, 0, 3) === 'ID3') return 'mp3'
  // An MPEG audio frame header: eleven sync bits, then MPEG-1/2 layer III.
  if (buffer.length >= 2 && buffer[0] === 0xff && MP3_FRAME_SECOND_BYTES.has(buffer[1])) {
    return 'mp3'
  }

  return null
}

function detectBinaryType(buffer: Buffer): string | null {
  return detectImageType(buffer) ?? detectContainerType(buffer) ?? detectDocumentOrAudioType(buffer)
}

/**
 * Identifies a file from its content. Returns null for anything that is not one of
 * STORAGE_FILE_TYPES, including an empty file.
 *
 * Binary types are decided by the bytes alone. Plain text has no signature, so `filename` is used
 * for one thing only: content that is verifiably plain UTF-8 text is txt, csv or json when the
 * name says so (and, for json, when it parses). The name can never turn one kind of content into
 * another.
 */
export function detectStorageFileType(
  buffer: Buffer,
  filename?: string | null,
): Readonly<StorageFileType> | null {
  if (!buffer || buffer.length === 0) return null

  const extension = extensionOf(filename)
  const binary = detectBinaryType(buffer)
  if (binary) return STORAGE_FILE_TYPES[binary]

  if (!TEXT_EXTENSIONS.has(extension) || !isPlainText(buffer)) return null
  if (extension === 'json' && !isJson(buffer)) return null

  return STORAGE_FILE_TYPES[extension]
}

/**
 * Parses a comma-separated allowlist of type ids (the STORAGE_ALLOWED_UPLOAD_TYPES format).
 * Throws on a name that is not in STORAGE_FILE_TYPES, so a typo, or an attempt to allow a type the
 * plugin refuses to store (svg, html), stops the API at startup instead of silently allowing less
 * or more than intended.
 */
export function parseStorageFileTypeList(value: string): string[] {
  const ids = value
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => entry !== '')
    .map(entry => (entry === 'jpg' ? 'jpeg' : entry))

  const unknown = ids.filter(id => !KNOWN_TYPE_IDS.has(id))
  if (unknown.length > 0) {
    throw new Error(
      `Unknown upload type(s): ${unknown.join(', ')}. Supported: ${Object.keys(STORAGE_FILE_TYPES).join(', ')}`,
    )
  }

  return [...new Set(ids)]
}
