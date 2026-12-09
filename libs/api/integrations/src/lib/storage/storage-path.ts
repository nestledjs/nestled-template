import * as path from 'node:path'

/**
 * Where an upload may land.
 *
 * A storage folder or file name that reaches a provider becomes part of a filesystem path (local)
 * or an object key (S3, GCS, Cloudinary, ImageKit). Nothing a caller supplies may therefore carry
 * path syntax: these helpers accept a strict allowlist and refuse everything else.
 */
export class UnsafeStoragePathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeStoragePathError'
  }
}

export const STORAGE_FOLDER_MAX_LENGTH = 255
export const STORAGE_FOLDER_MAX_SEGMENTS = 8
export const STORAGE_FOLDER_SEGMENT_MAX_LENGTH = 64
export const STORAGE_FILENAME_STEM_MAX_LENGTH = 80

// One folder segment: letters, digits, underscore and hyphen. No dot, so `.` and `..` cannot be
// spelled; no slash, backslash, NUL, whitespace or percent sign either.
const FOLDER_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/
const FILE_EXTENSION = /^[A-Za-z0-9]{1,10}$/

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export interface StorageFolderLimits {
  /** Most segments the folder may have. Default STORAGE_FOLDER_MAX_SEGMENTS. */
  maxSegments?: number
  /** Most characters the whole folder may have. Default STORAGE_FOLDER_MAX_LENGTH. */
  maxLength?: number
}

/**
 * Returns the folder when it is a relative path of allowlisted segments (each one to 64 letters,
 * digits, underscores or hyphens) joined by `/`, within the limits, and undefined for an absent or
 * empty one. Throws UnsafeStoragePathError for anything else: `..`, a leading or trailing slash, a
 * backslash, a NUL, an over-long value.
 */
export function assertSafeStorageFolder(
  folder: string | null | undefined,
  limits: StorageFolderLimits = {},
): string | undefined {
  const maxSegments = limits.maxSegments ?? STORAGE_FOLDER_MAX_SEGMENTS
  const maxLength = limits.maxLength ?? STORAGE_FOLDER_MAX_LENGTH

  if (folder === null || folder === undefined || folder === '') return undefined
  if (typeof folder !== 'string') {
    throw new UnsafeStoragePathError('Folder must be a string')
  }
  if (folder.length > maxLength) {
    throw new UnsafeStoragePathError('Folder is too long')
  }

  const segments = folder.split('/')
  if (segments.length > maxSegments) {
    throw new UnsafeStoragePathError('Folder is nested too deeply')
  }
  if (!segments.every(segment => FOLDER_SEGMENT.test(segment))) {
    throw new UnsafeStoragePathError(
      'Folder may only contain letters, digits, underscores and hyphens, in segments of at most 64 characters separated by "/"',
    )
  }

  return folder
}

/**
 * The stem (name without extension) of a client-supplied file name, reduced to letters, digits,
 * underscores and hyphens. Directory parts (either slash) are dropped, every other character
 * becomes an underscore, and an empty result is `file`.
 */
export function safeStorageFilenameStem(filename: string | null | undefined): string {
  const lastSegment =
    String(filename ?? '')
      .split(/[/\\]/)
      .pop() ?? ''
  const dot = lastSegment.lastIndexOf('.')
  const rawStem = dot > 0 ? lastSegment.slice(0, dot) : lastSegment
  const replaced = rawStem
    .replaceAll(/[^A-Za-z0-9_-]+/g, '_')
    .slice(0, STORAGE_FILENAME_STEM_MAX_LENGTH)

  let start = 0
  let end = replaced.length
  while (start < end && replaced[start] === '_') start++
  while (end > start && replaced[end - 1] === '_') end--

  return replaced.slice(start, end) || 'file'
}

/**
 * The extension of a file name, lower-cased and with its dot, when it is one to ten letters or
 * digits; an empty string otherwise.
 */
export function safeStorageFileExtension(filename: string | null | undefined): string {
  const lastSegment =
    String(filename ?? '')
      .split(/[/\\]/)
      .pop() ?? ''
  const dot = lastSegment.lastIndexOf('.')
  if (dot <= 0) return ''
  const extension = lastSegment.slice(dot + 1)

  return FILE_EXTENSION.test(extension) ? `.${extension.toLowerCase()}` : ''
}

/**
 * The parts of an object name every provider builds its key from: the folder after the allowlist,
 * and a stem and extension that cannot carry path syntax. Providers call this themselves, so a key
 * is safe whoever calls the provider.
 */
export function safeStorageObjectParts(options: { folder?: string | null; filename: string }): {
  folder: string | undefined
  stem: string
  extension: string
} {
  return {
    folder: assertSafeStorageFolder(options.folder),
    stem: safeStorageFilenameStem(options.filename),
    extension: safeStorageFileExtension(options.filename),
  }
}

/** True when `candidate` is `root` or a path below it. Both must already be absolute. */
export function isInsideOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

/**
 * Resolves `relativePath` under `root` and returns the absolute path, or throws
 * UnsafeStoragePathError when the result is the root itself or anywhere outside it.
 *
 * This is containment only, not the folder allowlist: it is what read, delete and URL lookups
 * use, so a file stored before the allowlist existed stays reachable as long as it is inside the
 * root.
 */
export function resolveInsideStorageRoot(root: string, relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath === '') {
    throw new UnsafeStoragePathError('Storage path is empty')
  }
  if (hasControlCharacter(relativePath)) {
    throw new UnsafeStoragePathError('Storage path contains a control character')
  }

  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, relativePath)
  const relative = path.relative(resolvedRoot, resolved)

  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new UnsafeStoragePathError('Storage path is outside the storage root')
  }

  return resolved
}
