// @vitest-environment node
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequestHandler } from '@react-router/express'
import express from 'express'
import type { ServerBuild } from 'react-router'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TRUST_PROXY_HOPS, trustProxyHops } from '../trust-proxy.js'

// React Router 7.18.3+ refuses an action whose Origin does not match the request URL's origin,
// scheme included. Behind a TLS proxy the web server itself is reached over http, so server.js
// must trust the proxy's X-Forwarded-Proto or every form action answers 400. This drives a
// single-fetch action through express and the real @react-router/express adapter, set up the way
// server.js sets them up, over a real HTTP connection.

const action = vi.fn(() => ({ ok: true }))

function build(): ServerBuild {
  const manifest = (id: string) => ({
    id,
    path: '',
    hasAction: true,
    hasLoader: false,
    hasClientAction: false,
    hasClientLoader: false,
    hasClientMiddleware: false,
    hasErrorBoundary: false,
    hasDefaultExport: true,
    module: `/${id}.js`,
    imports: [],
    css: [],
  })
  return {
    entry: { module: { default: () => new Response('document', { status: 200 }) } },
    routes: { root: { id: 'root', path: '', module: { action, default: () => null } } },
    assets: {
      entry: { imports: [], module: '/entry.client.js' },
      routes: { root: manifest('root') },
      url: '/manifest.js',
      version: 'test',
    },
    publicPath: '/',
    assetsBuildDirectory: 'build/client',
    future: {},
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: 'initial', manifestPath: '/__manifest' },
  } as unknown as ServerBuild
}

let server: Server
const protocols: string[] = []

beforeAll(async () => {
  // React Router logs each refused action; the refusals are what two of these tests expect.
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const app = express()
  app.set('trust proxy', trustProxyHops(undefined))
  app.use((req, _res, next) => {
    protocols.push(req.protocol)
    next()
  })
  app.use(createRequestHandler({ build: build(), mode: 'production' }))
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
})

afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
  vi.restoreAllMocks()
})

// A form action as the browser sends it through the proxy: Host is the public host, the proxy
// adds X-Forwarded-Proto.
function post(headers: Record<string, string>): Promise<{ status: number; protocol: string }> {
  const { port } = server.address() as AddressInfo
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/_root.data',
        headers: {
          host: 'app.example.com',
          'content-type': 'application/x-www-form-urlencoded',
          ...headers,
        },
      },
      res => {
        res.resume()
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, protocol: protocols[protocols.length - 1] ?? '' }),
        )
      },
    )
    req.on('error', reject)
    req.end('intent=save')
  })
}

describe('server.js trust proxy', () => {
  it('defaults to one trusted hop, and reads TRUST_PROXY_HOPS like the API', () => {
    expect(DEFAULT_TRUST_PROXY_HOPS).toBe(1)
    expect(trustProxyHops(undefined)).toBe(1)
    expect(trustProxyHops('')).toBe(1)
    expect(trustProxyHops(' 2 ')).toBe(2)
    expect(trustProxyHops('0')).toBe(0)
    expect(trustProxyHops('-1')).toBe(1)
    expect(trustProxyHops('two')).toBe(1)
    expect(trustProxyHops('0.5')).toBe(1)
    expect(trustProxyHops('0foo')).toBe(1)
    expect(trustProxyHops('9'.repeat(309))).toBe(1)
  })

  it.each([['https'], ['https, https'], ['https,http']])(
    'accepts a same-origin https action behind the proxy (X-Forwarded-Proto: %s)',
    async forwardedProto => {
      action.mockClear()

      const answer = await post({
        origin: 'https://app.example.com',
        'x-forwarded-proto': forwardedProto,
      })

      expect(answer.protocol).toBe('https')
      expect(answer.status).toBe(200)
      expect(action).toHaveBeenCalledOnce()
    },
  )

  it('still refuses an action from a foreign origin', async () => {
    action.mockClear()

    const answer = await post({ origin: 'https://evil.example', 'x-forwarded-proto': 'https' })

    expect(answer.status).toBe(400)
    expect(action).not.toHaveBeenCalled()
  })

  it('refuses the same https origin when the proxy header is missing, as before the fix', async () => {
    action.mockClear()

    const answer = await post({ origin: 'https://app.example.com' })

    expect(answer.protocol).toBe('http')
    expect(answer.status).toBe(400)
    expect(action).not.toHaveBeenCalled()
  })
})
