/**
 * Browser storage that never throws.
 *
 * Where the browser blocks storage (Safari with "Block All Cookies", some in-app browsers, some
 * privacy modes), merely reading `window.localStorage` or `window.sessionStorage` throws
 * `SecurityError: The operation is insecure.` A `typeof localStorage === 'undefined'` check does
 * not help: the property getter itself is what throws. An unguarded read in code that runs on every
 * page takes the whole page down to the root error boundary.
 *
 * Every access here, including looking the storage object up, is inside try/catch, and every
 * failure reads as "not stored": `get` returns null, `set` and `remove` return false. During a
 * server render there is no storage, which reads the same way.
 *
 * This is the only module that may touch `localStorage` or `sessionStorage` directly; the ESLint
 * config forbids them everywhere else. Tests may still stub or read them.
 */
export interface SafeStorage {
  /** The stored value, or null when nothing is stored or storage is unavailable. */
  get(key: string): string | null
  /** Stores the value. False when storage is unavailable, blocked or full. */
  set(key: string, value: string): boolean
  /** Removes the key. False when storage is unavailable or blocked. */
  remove(key: string): boolean
  /** True when a value can be written and removed right now. */
  isAvailable(): boolean
}

type StorageName = 'localStorage' | 'sessionStorage'

const PROBE_KEY = '__nestled_storage_probe__'

/**
 * Looks the storage object up on every call, never caching it: a test (or a browser setting) can
 * change it at any time, and the lookup is cheap.
 */
function resolveStorage(name: StorageName): Storage | null {
  try {
    // The getter is what throws where storage is blocked. Absent on a server render, whatever the
    // DOM typings say.
    const storage: Storage | undefined = globalThis[name]
    return storage ?? null
  } catch {
    return null
  }
}

function createSafeStorage(name: StorageName): SafeStorage {
  return {
    get(key) {
      try {
        return resolveStorage(name)?.getItem(key) ?? null
      } catch {
        return null
      }
    },
    set(key, value) {
      try {
        const storage = resolveStorage(name)
        if (!storage) return false
        storage.setItem(key, value)
        return true
      } catch {
        return false
      }
    },
    remove(key) {
      try {
        const storage = resolveStorage(name)
        if (!storage) return false
        storage.removeItem(key)
        return true
      } catch {
        return false
      }
    },
    isAvailable() {
      try {
        const storage = resolveStorage(name)
        if (!storage) return false
        storage.setItem(PROBE_KEY, PROBE_KEY)
        storage.removeItem(PROBE_KEY)
        return true
      } catch {
        return false
      }
    },
  }
}

/** `window.localStorage`, guarded. See {@link SafeStorage}. */
export const safeLocalStorage: SafeStorage = createSafeStorage('localStorage')

/** `window.sessionStorage`, guarded. See {@link SafeStorage}. */
export const safeSessionStorage: SafeStorage = createSafeStorage('sessionStorage')
