import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { safeLocalStorage, safeSessionStorage, type SafeStorage } from './safe-storage'

type StorageName = 'localStorage' | 'sessionStorage'

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>()
  get length() {
    return this.items.size
  }
  clear() {
    this.items.clear()
  }
  getItem(key: string) {
    return this.items.get(key) ?? null
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null
  }
  removeItem(key: string) {
    this.items.delete(key)
  }
  setItem(key: string, value: string) {
    this.items.set(key, String(value))
  }
}

function securityError() {
  return new DOMException('The operation is insecure.', 'SecurityError')
}

const originals = new Map<StorageName, PropertyDescriptor | undefined>()

function install(name: StorageName, descriptor: PropertyDescriptor) {
  if (!originals.has(name)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  Object.defineProperty(globalThis, name, { configurable: true, ...descriptor })
}

function restore() {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  originals.clear()
}

describe.each<[StorageName, SafeStorage]>([
  ['localStorage', safeLocalStorage],
  ['sessionStorage', safeSessionStorage],
])('%s, guarded', (name, storage) => {
  afterEach(restore)

  describe('when storage works', () => {
    let backing: MemoryStorage
    beforeEach(() => {
      backing = new MemoryStorage()
      install(name, { value: backing, writable: true })
    })

    it('reads, writes and removes', () => {
      expect(storage.get('k')).toBeNull()
      expect(storage.set('k', 'v')).toBe(true)
      expect(storage.get('k')).toBe('v')
      expect(backing.getItem('k')).toBe('v')
      expect(storage.remove('k')).toBe(true)
      expect(storage.get('k')).toBeNull()
    })

    it('is available, and the probe leaves nothing behind', () => {
      expect(storage.isAvailable()).toBe(true)
      expect(backing).toHaveLength(0)
    })

    it('follows a storage object replaced after the first use', () => {
      storage.set('k', 'first')
      const replacement = new MemoryStorage()
      install(name, { value: replacement, writable: true })
      expect(storage.get('k')).toBeNull()
      storage.set('k', 'second')
      expect(replacement.getItem('k')).toBe('second')
    })
  })

  describe('when reading the property itself throws (storage blocked)', () => {
    beforeEach(() => {
      install(name, {
        get() {
          throw securityError()
        },
      })
    })

    it('never throws, and reads as not stored', () => {
      expect(() => globalThis[name]).toThrow('The operation is insecure.')
      expect(storage.get('k')).toBeNull()
      expect(storage.set('k', 'v')).toBe(false)
      expect(storage.remove('k')).toBe(false)
      expect(storage.isAvailable()).toBe(false)
    })
  })

  describe('when every method throws', () => {
    beforeEach(() => {
      const throwing = {
        getItem() {
          throw securityError()
        },
        setItem() {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        },
        removeItem() {
          throw securityError()
        },
      }
      install(name, { value: throwing, writable: true })
    })

    it('never throws, and reads as not stored', () => {
      expect(storage.get('k')).toBeNull()
      expect(storage.set('k', 'v')).toBe(false)
      expect(storage.remove('k')).toBe(false)
      expect(storage.isAvailable()).toBe(false)
    })
  })

  describe('when there is no storage (a server render)', () => {
    beforeEach(() => {
      install(name, { value: undefined, writable: true })
    })

    it('reads as not stored', () => {
      expect(storage.get('k')).toBeNull()
      expect(storage.set('k', 'v')).toBe(false)
      expect(storage.remove('k')).toBe(false)
      expect(storage.isAvailable()).toBe(false)
    })
  })
})
