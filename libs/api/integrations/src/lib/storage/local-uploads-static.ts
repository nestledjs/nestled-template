import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { STORAGE_INLINE_IMAGE_EXTENSIONS } from './file-types'
import { isInsideOrEqual } from './storage-path'

/**
 * Response headers for a file served from local storage.
 *
 * Uploaded bytes are served from the API's own origin, so nothing in them may ever run there:
 * - `X-Content-Type-Options: nosniff` keeps the browser to the declared type.
 * - The route's own Content-Security-Policy replaces the API-wide one. `sandbox` gives the
 *   response a unique origin with scripts off, and `default-src 'none'` stops it loading anything.
 * - Everything except a known raster image is a download (`Content-Disposition: attachment`), so
 *   an HTML or SVG file that is already on disk is saved, never rendered.
 */
export const LOCAL_UPLOADS_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox"

interface HeaderSink {
  setHeader(name: string, value: string): unknown
}

export function setLocalUploadHeaders(res: HeaderSink, filePath: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', LOCAL_UPLOADS_CONTENT_SECURITY_POLICY)

  const extension = path.extname(filePath).slice(1).toLowerCase()
  if (!STORAGE_INLINE_IMAGE_EXTENSIONS.has(extension)) {
    res.setHeader('Content-Disposition', 'attachment')
  }
}

/**
 * Options for the `express.static` (serve-static) route that serves local uploads. No directory
 * index and no directory redirect: the route serves stored files and nothing else.
 */
export function localUploadsStaticOptions() {
  return {
    index: false as const,
    redirect: false,
    dotfiles: 'ignore' as const,
    setHeaders: setLocalUploadHeaders,
  }
}

// The request and response belong to whichever express instance the server uses; this module only
// reads `req.path` and hands both on unchanged, so it does not pin their types.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type UploadsHandler = (req: any, res: any, next: (error?: unknown) => void) => unknown

/**
 * Whether the request names a file that may be served: one whose path is strictly inside the
 * uploads directory as written, and still inside it once symbolic links are resolved.
 *
 * The lexical check comes first and decides alone for anything outside the directory, so a path
 * with `..` in it (encoded or not) never reaches the filesystem. Only a path inside the directory
 * is resolved, and any failure to resolve it (missing, a dangling link, a link loop) means no.
 */
export async function isServableUpload(
  root: string,
  requestPath: string,
  realpath: (target: string) => Promise<string> = target => fs.realpath(target),
): Promise<boolean> {
  let decoded: string
  try {
    decoded = decodeURIComponent(requestPath)
  } catch {
    return false
  }
  if (decoded.includes('\0')) return false

  const resolvedRoot = path.resolve(root)
  const requested = path.resolve(resolvedRoot, `.${path.sep}${decoded}`)
  if (requested === resolvedRoot || !isInsideOrEqual(resolvedRoot, requested)) return false

  try {
    const [realRoot, realFile] = await Promise.all([realpath(resolvedRoot), realpath(requested)])
    return isInsideOrEqual(realRoot, realFile)
  } catch {
    return false
  }
}

/**
 * Whether this request may read the stored file: it is public, or the query carries a valid
 * signature for it. `filePath` is the file's StoredFile.providerFileId.
 */
export type LocalUploadAccess = (
  filePath: string,
  query: Record<string, unknown>,
) => Promise<boolean>

/** The request path as the `/`-separated path inside the root that uploads are stored under. */
function storedPath(root: string, requestPath: string): string {
  const resolvedRoot = path.resolve(root)
  const requested = path.resolve(resolvedRoot, `.${path.sep}${decodeURIComponent(requestPath)}`)
  return path.relative(resolvedRoot, requested).split(path.sep).join('/')
}

/**
 * The handler for the local uploads route. A request that isServableUpload or `mayServe` refuses is passed
 * straight on (`next()`), which is exactly what serve-static does for a file that is not there:
 * the client gets the application's ordinary not-found response either way, so a refusal says
 * nothing about what exists outside the directory or behind a link.
 */
export function localUploadsHandler(
  root: string,
  serve: UploadsHandler,
  mayServe: LocalUploadAccess,
): UploadsHandler {
  return async (
    req: { path: string; query?: Record<string, unknown> },
    res: unknown,
    next: (error?: unknown) => void,
  ) => {
    let allowed: boolean
    try {
      allowed =
        (await isServableUpload(root, req.path)) &&
        (await mayServe(storedPath(root, req.path), req.query ?? {}))
    } catch (error) {
      next(error)
      return
    }
    if (allowed) serve(req, res, next)
    else next()
  }
}

/**
 * Mounts the route that serves local uploads: serve-static with localUploadsStaticOptions, behind
 * localUploadsHandler. `mayServe` decides who may read a file. `serveStatic` is `express.static`, passed in so this library does not
 * choose the server's express instance.
 */
export function mountLocalUploads(
  app: { use(path: string, handler: UploadsHandler): unknown },
  serveStatic: (
    root: string,
    options: ReturnType<typeof localUploadsStaticOptions>,
  ) => UploadsHandler,
  uploadsPath: string,
  mayServe: LocalUploadAccess,
  route = '/uploads',
): void {
  const root = path.resolve(uploadsPath)
  app.use(
    route,
    localUploadsHandler(root, serveStatic(root, localUploadsStaticOptions()), mayServe),
  )
}
