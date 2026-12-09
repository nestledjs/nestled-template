import { describeKey, keyFingerprint, rotationArguments } from './twofa-key-rotation-args'

const env = { NEW_KEY: 'the-new-key', OLD_KEY: 'the-old-key', BLANK: '', SPACES: '  ' }

describe('rotationArguments', () => {
  it('takes both keys from the variables named on the command line', () => {
    expect(rotationArguments(['--new-key-env', 'NEW_KEY', '--old-key-env=OLD_KEY'], env)).toEqual({
      apply: false,
      newKey: { variable: 'NEW_KEY', value: 'the-new-key' },
      oldKey: { variable: 'OLD_KEY', value: 'the-old-key' },
    })
    expect(
      rotationArguments(['--apply', '--old-key-env', 'OLD_KEY', '--new-key-env=NEW_KEY'], env)
        .apply,
    ).toBe(true)
  })

  it.each([
    ['no key named', []],
    ['only the old key named', ['--old-key-env', 'OLD_KEY']],
    ['only the new key named', ['--new-key-env', 'NEW_KEY']],
    ['a flag where a name belongs', ['--new-key-env', '--old-key-env', 'OLD_KEY']],
  ])('refuses %s: the new key is never taken from a default', (_case, args) => {
    expect(() => rotationArguments(args, env)).toThrow('Usage:')
  })

  it('refuses a variable that the environment it was given does not hold', () => {
    expect(() =>
      rotationArguments(['--new-key-env', 'NOT_SET', '--old-key-env', 'OLD_KEY'], env),
    ).toThrow('NOT_SET (--new-key-env) is not set')
    expect(() =>
      rotationArguments(['--new-key-env', 'NEW_KEY', '--old-key-env', 'NOT_SET'], env),
    ).toThrow('NOT_SET (--old-key-env) is not set')
  })

  it('refuses a blank new key, and accepts a blank old one', () => {
    expect(() =>
      rotationArguments(['--new-key-env', 'SPACES', '--old-key-env', 'OLD_KEY'], env),
    ).toThrow('SPACES (--new-key-env) is not set')
    expect(
      rotationArguments(['--new-key-env', 'NEW_KEY', '--old-key-env', 'BLANK'], env).oldKey,
    ).toEqual({
      variable: 'BLANK',
      value: '',
    })
  })

  it('refuses the same key twice, without printing it', () => {
    const call = () =>
      rotationArguments(['--new-key-env', 'A', '--old-key-env', 'B'], {
        A: 'same-key',
        B: 'same-key',
      })
    expect(call).toThrow('A and B hold the same key')
    expect(call).not.toThrow(/same-key/)
  })
})

describe('keyFingerprint and describeKey', () => {
  it('shows eight hex digits that differ per key, and never the key', () => {
    expect(keyFingerprint('the-new-key')).toMatch(/^[0-9a-f]{8}$/)
    expect(keyFingerprint('the-new-key')).toBe(keyFingerprint('the-new-key'))
    expect(keyFingerprint('the-new-key')).not.toBe(keyFingerprint('the-old-key'))

    const described = describeKey({ variable: 'NEW_KEY', value: 'the-new-key' })
    expect(described).toBe(`NEW_KEY (sha256 ${keyFingerprint('the-new-key')})`)
    expect(described).not.toContain('the-new-key')
  })

  it('says when a key is blank', () => {
    expect(describeKey({ variable: 'BLANK', value: '  ' })).toContain(', blank)')
  })
})
