import { act, render, screen } from '@testing-library/react'
import { ApolloProvider } from '@apollo/client/react'
import { createRoutesStub } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeClient } from '@nestled-template/shared/apollo'
import App, { ErrorBoundary, Layout } from '../app/root'
import PublicLayout from '../app/routes/_public/_layout'
import { reloadForRecovery } from '../app/api-availability'
import { NO_SESSION } from './helpers/session-context'
import { RESTORE_SCROLL_SCRIPT, SCROLL_POSITIONS_KEY } from '../app/safe-scroll-restoration'

// Where the browser blocks storage (Safari with "Block All Cookies", some in-app browsers), merely
// reading `localStorage` or `sessionStorage` throws "SecurityError: The operation is insecure.".
// Every page renders the root Layout (and its inline theme script), App and a layout with the
// header, which reads and writes the saved theme. None of them may let that error through: one
// unguarded read takes the whole page down to the root error boundary.

const BOUNDARY_TEXT = 'root error boundary rendered'

function blockStorage() {
  const blocked = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError')
  }
  vi.spyOn(globalThis, 'localStorage', 'get').mockImplementation(blocked)
  vi.spyOn(globalThis, 'sessionStorage', 'get').mockImplementation(blocked)
}

async function renderPublicPage() {
  const Stub = createRoutesStub([
    {
      id: 'root',
      path: '/',
      loader: () => ({ theme: 'dark', session: NO_SESSION }),
      Component: () => (
        <Layout>
          <App />
        </Layout>
      ),
      ErrorBoundary: () => (
        <Layout>
          <p>{BOUNDARY_TEXT}</p>
          <ErrorBoundary error={undefined} />
        </Layout>
      ),
      children: [
        {
          Component: PublicLayout,
          children: [{ index: true, Component: () => <h1>Public page</h1> }],
        },
      ],
    },
  ])
  await act(async () => {
    render(
      <ApolloProvider client={makeClient(undefined, { apiUrl: 'https://api.example.com' })}>
        <Stub initialEntries={['/']} />
      </ApolloProvider>,
    )
  })
}

/** The root Layout's inline theme script, as the browser runs it before hydration. */
function themeScript(): string {
  const script = [...document.querySelectorAll('script')].find(element =>
    element.innerHTML.includes("getItem('theme')"),
  )
  if (!script) throw new Error('theme script not rendered')
  return script.innerHTML
}

/** The root Layout's inline scroll-restoration script. */
function scrollScript(): string {
  const script = [...document.querySelectorAll('script')].find(element =>
    element.innerHTML.includes(SCROLL_POSITIONS_KEY),
  )
  if (!script) throw new Error('scroll-restoration script not rendered')
  return script.innerHTML
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => undefined))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.className = ''
})

describe('with browser storage blocked', () => {
  it('renders a public page through the root Layout, App and the header', async () => {
    blockStorage()
    expect(() => globalThis.localStorage).toThrow('The operation is insecure.')

    await renderPublicPage()

    expect(await screen.findByRole('heading', { name: 'Public page' })).toBeInTheDocument()
    expect(screen.queryByText(BOUNDARY_TEXT)).not.toBeInTheDocument()
    // The header's theme effect ran (it marks the document dark) without storage.
    expect(document.documentElement).toHaveClass('dark')
  })

  it("runs the root Layout's inline theme script without throwing", async () => {
    await renderPublicPage()
    const script = themeScript()

    blockStorage()

    expect(() => new Function(script)()).not.toThrow()
  })

  it("runs the root Layout's inline scroll-restoration script without throwing", async () => {
    await renderPublicPage()
    const script = scrollScript()

    blockStorage()

    expect(() => new Function(script)()).not.toThrow()
  })

  it('still reloads for API recovery', () => {
    blockStorage()
    const reload = vi.fn()
    vi.stubGlobal('location', { ...globalThis.location, reload })

    expect(reloadForRecovery(1_000)).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('with browser storage available', () => {
  it('the inline theme script applies the saved theme and mirrors it to the cookie', async () => {
    await renderPublicPage()
    const script = themeScript()
    localStorage.setItem('theme', 'light')
    document.documentElement.classList.add('dark')

    new Function(script)()

    expect(document.documentElement).not.toHaveClass('dark')
    expect(document.cookie).toContain('theme=light')
    localStorage.clear()
  })
})

describe('the inline scroll-restoration script with storage available', () => {
  afterEach(() => {
    sessionStorage.clear()
  })

  it('scrolls to the position saved for the current history entry', () => {
    window.history.replaceState({ key: 'entry-1' }, '')
    sessionStorage.setItem(SCROLL_POSITIONS_KEY, JSON.stringify({ 'entry-1': 420 }))
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)

    new Function(`(${RESTORE_SCROLL_SCRIPT})(${JSON.stringify(SCROLL_POSITIONS_KEY)})`)()

    expect(scrollTo).toHaveBeenCalledWith(0, 420)
  })

  it('gives the history entry a key when it has none', () => {
    window.history.replaceState(null, '')

    new Function(`(${RESTORE_SCROLL_SCRIPT})(${JSON.stringify(SCROLL_POSITIONS_KEY)})`)()

    expect(window.history.state).toEqual({ key: expect.any(String) })
  })

  it('drops saved positions it cannot parse', () => {
    window.history.replaceState({ key: 'entry-1' }, '')
    sessionStorage.setItem(SCROLL_POSITIONS_KEY, 'not json')

    new Function(`(${RESTORE_SCROLL_SCRIPT})(${JSON.stringify(SCROLL_POSITIONS_KEY)})`)()

    expect(sessionStorage.getItem(SCROLL_POSITIONS_KEY)).toBeNull()
  })
})
