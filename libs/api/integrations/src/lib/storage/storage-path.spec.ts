import * as path from 'node:path'
import {
  assertSafeStorageFolder,
  isInsideOrEqual,
  safeStorageObjectParts,
  resolveInsideStorageRoot,
  safeStorageFileExtension,
  safeStorageFilenameStem,
  UnsafeStoragePathError,
} from './storage-path'

describe('assertSafeStorageFolder', () => {
  it.each(['avatars', 'user_avatars/3f2b-1c', 'a/b/c/d/e/f/g/h', 'A-1_b'])('accepts %j', folder => {
    expect(assertSafeStorageFolder(folder)).toBe(folder)
  })

  it.each([undefined, null, ''])('treats %j as no folder', folder => {
    expect(assertSafeStorageFolder(folder)).toBeUndefined()
  })

  it.each([
    '..',
    '../x',
    'a/../b',
    'a/./b',
    '.',
    '/abs',
    'a/',
    'a//b',
    String.raw`a\b`,
    String.raw`..\..\x`,
    'C:/x',
    'a\0',
    'a b',
    'a.b',
    '%2e%2e/x',
    'a\n',
    'x'.repeat(65),
    'a/b/c/d/e/f/g/h/i',
    `${'a/'.repeat(130)}a`,
  ])('refuses %j', folder => {
    expect(() => assertSafeStorageFolder(folder)).toThrow(UnsafeStoragePathError)
  })

  it('refuses a value that is not a string', () => {
    expect(() => assertSafeStorageFolder(['a'] as unknown as string)).toThrow(
      UnsafeStoragePathError,
    )
  })

  it('applies a lower segment limit when given one', () => {
    expect(assertSafeStorageFolder('a/b', { maxSegments: 2 })).toBe('a/b')
    expect(() => assertSafeStorageFolder('a/b/c', { maxSegments: 2 })).toThrow(
      UnsafeStoragePathError,
    )
  })

  it('applies a lower length limit when given one', () => {
    expect(assertSafeStorageFolder('abcd/efgh', { maxLength: 9 })).toBe('abcd/efgh')
    expect(() => assertSafeStorageFolder('abcd/efghi', { maxLength: 9 })).toThrow(
      UnsafeStoragePathError,
    )
  })

  it('accepts eight full-length segments only when they fit the total length', () => {
    const segment = 'x'.repeat(64)
    expect(assertSafeStorageFolder([segment, segment, segment].join('/'))).toBeDefined()
    expect(() => assertSafeStorageFolder([segment, segment, segment, segment].join('/'))).toThrow(
      'Folder is too long',
    )
  })
})

describe('safeStorageFilenameStem', () => {
  it.each([
    ['photo.png', 'photo'],
    ['my photo (1).final.JPG', 'my_photo_1_final'],
    ['../../etc/passwd', 'passwd'],
    [String.raw`C:\Users\me\x.png`, 'x'],
    ['.htaccess', 'htaccess'],
    ['...', 'file'],
    ['', 'file'],
    [null, 'file'],
    ['a\0b.png', 'a_b'],
  ])('%j -> %j', (filename, stem) => {
    expect(safeStorageFilenameStem(filename)).toBe(stem)
  })

  it('bounds the length', () => {
    expect(safeStorageFilenameStem(`${'x'.repeat(500)}.png`)).toHaveLength(80)
  })
})

describe('safeStorageFileExtension', () => {
  it.each([
    ['photo.PNG', '.png'],
    ['a.tar.gz', '.gz'],
    ['noext', ''],
    ['.hidden', ''],
    ['a.p/ng', ''],
    ['a.ph p', ''],
    ['a.toolongextension', ''],
    [undefined, ''],
  ])('%j -> %j', (filename, extension) => {
    expect(safeStorageFileExtension(filename)).toBe(extension)
  })
})

describe('resolveInsideStorageRoot', () => {
  const root = path.resolve('/srv/uploads')

  it('resolves a path inside the root', () => {
    expect(resolveInsideStorageRoot(root, 'a/b.png')).toBe(path.join(root, 'a', 'b.png'))
  })

  it('accepts a legacy path with characters the upload allowlist refuses', () => {
    expect(resolveInsideStorageRoot(root, 'old folder/my.file (1).png')).toBe(
      path.join(root, 'old folder', 'my.file (1).png'),
    )
  })

  it('accepts dot segments that stay inside the root', () => {
    expect(resolveInsideStorageRoot(root, 'a/../b.png')).toBe(path.join(root, 'b.png'))
  })

  it.each(['../x', '..', 'a/../../x', '/etc/passwd', '.', 'a/..', '', 'a\0b'])(
    'refuses %j',
    relativePath => {
      expect(() => resolveInsideStorageRoot(root, relativePath)).toThrow(UnsafeStoragePathError)
    },
  )

  it('refuses a sibling directory that shares the root as a name prefix', () => {
    expect(() => resolveInsideStorageRoot(root, '../uploads-other/x')).toThrow(
      UnsafeStoragePathError,
    )
  })
})

describe('safeStorageObjectParts', () => {
  it('returns the checked folder and a name with no path syntax', () => {
    expect(safeStorageObjectParts({ folder: 'a/b', filename: String.raw`..\../x y.PNG` })).toEqual({
      folder: 'a/b',
      stem: 'x_y',
      extension: '.png',
    })
    expect(safeStorageObjectParts({ filename: 'a.png' }).folder).toBeUndefined()
  })

  it('refuses an unsafe folder', () => {
    expect(() => safeStorageObjectParts({ folder: '../x', filename: 'a.png' })).toThrow(
      UnsafeStoragePathError,
    )
  })
})

describe('isInsideOrEqual', () => {
  const root = path.resolve('/srv/uploads')

  it.each([
    [root, true],
    [path.join(root, 'a', 'b'), true],
    [path.resolve('/srv'), false],
    [path.resolve('/srv/uploads-other'), false],
    [path.resolve('/etc/passwd'), false],
  ])('%j -> %j', (candidate, expected) => {
    expect(isInsideOrEqual(root, candidate)).toBe(expected)
  })
})
