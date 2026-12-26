import { UNSAFE_useScrollRestoration as useScrollRestoration } from 'react-router'

/** The key React Router's own `<ScrollRestoration />` stores positions under. */
export const SCROLL_POSITIONS_KEY = 'react-router-scroll-positions'

/**
 * React Router's inline restore script, with every storage access guarded.
 *
 * `<ScrollRestoration />` (7.18) renders an inline script that reads `sessionStorage` before
 * hydration. Where the browser blocks storage (Safari with "Block All Cookies", some in-app
 * browsers), that read throws, and the script's own `catch` calls `sessionStorage.removeItem`,
 * which throws again: a console error on every page and no scroll restoration. This version keeps
 * the same behaviour and simply does nothing when storage is blocked. It is a plain string because
 * an inline script cannot import `safeSessionStorage`.
 */
export const RESTORE_SCROLL_SCRIPT = `function (storageKey) {
  try {
    if (!window.history.state || !window.history.state.key) {
      window.history.replaceState({ key: Math.random().toString(32).slice(2) }, '');
    }
    var positions = JSON.parse(window.sessionStorage.getItem(storageKey) || '{}');
    var storedY = positions[window.history.state.key];
    if (typeof storedY === 'number') window.scrollTo(0, storedY);
  } catch (error) {
    try { window.sessionStorage.removeItem(storageKey); } catch (ignored) {}
  }
}`

/**
 * Drop-in replacement for React Router's `<ScrollRestoration />`: the same client-side
 * restoration (React Router's own hook, which already guards storage), plus the guarded inline
 * script above.
 */
export function SafeScrollRestoration({ nonce }: Readonly<{ nonce?: string }>) {
  useScrollRestoration({ storageKey: SCROLL_POSITIONS_KEY })
  return (
    <script
      nonce={nonce}
      suppressHydrationWarning
      dangerouslySetInnerHTML={{
        __html: `(${RESTORE_SCROLL_SCRIPT})(${JSON.stringify(SCROLL_POSITIONS_KEY)})`,
      }}
    />
  )
}
