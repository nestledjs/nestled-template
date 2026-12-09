import { createRequestHandler } from '@react-router/express'
import { RouterContextProvider } from 'react-router'
import compression from 'compression'
import express from 'express'
import morgan from 'morgan'
import { accessLog } from './access-log.js'
import { trustProxyHops } from './trust-proxy.js'

const BUILD_PATH = './build/server/index.js'
const DEVELOPMENT = process.env.NODE_ENV === 'development'
const PORT = Number.parseInt(process.env.PORT || '3000')

const app = express()

// Without this, React Router refuses every action behind a TLS proxy: see trust-proxy.js.
app.set('trust proxy', trustProxyHops(process.env.TRUST_PROXY_HOPS))
app.use(compression())
app.disable('x-powered-by')

// Serve static assets with proper caching (always, regardless of NODE_ENV)
app.use(
  '/assets',
  express.static('apps/web/build/client/assets', {
    immutable: true,
    maxAge: '1y',
    setHeaders: (res, path) => {
      if (path.endsWith('.css')) {
        res.setHeader('Content-Type', 'text/css')
      }
      if (path.endsWith('.js')) {
        res.setHeader('Content-Type', 'application/javascript')
      }
    },
  }),
)

app.use(express.static('apps/web/build/client', { maxAge: '1h' }))

// The access log never prints a token from a query string: accessLog (access-log.js) is the only
// way a morgan logger is built here.
if (DEVELOPMENT) {
  console.log('Starting development server')
  app.use(accessLog(morgan, 'dev'))
} else {
  console.log('Starting production server')
  app.use(accessLog(morgan, 'tiny'))
}

// Use React Router's createRequestHandler
app.use(
  createRequestHandler({
    build: () => import(BUILD_PATH),
    // With `future.v8_middleware` the load context must be a RouterContextProvider. Anything the
    // server needs to hand to loaders goes in through a typed `createContext()` and `context.set`;
    // the session verdict is set by the root route's middleware, never here.
    getLoadContext() {
      return new RouterContextProvider()
    },
  }),
)

app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`)
  console.log(`📁 Serving static files from: apps/web/build/client`)
  console.log(`🌍 Environment: ${DEVELOPMENT ? 'development' : 'production'}`)
})
