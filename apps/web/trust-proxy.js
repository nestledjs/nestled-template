// How many proxies in front of the web server Express should trust, from TRUST_PROXY_HOPS (the
// variable the API reads for the same purpose), defaulting to 1.
//
// React Router (7.18.3 and later) refuses an action whose `Origin` header does not match the
// request URL's origin, scheme included. Behind a TLS-terminating proxy (Railway, Fly, Heroku,
// Cloudflare) the server sees plain http, so without `trust proxy` the request URL is
// `http://host/...` while the browser sends `Origin: https://host`, and every form action answers
// 400. Trusting the proxy makes Express take the scheme from `X-Forwarded-Proto`; with several
// values (`https, http` from a proxy chain) Express uses the first, the one the browser used.
//
// The default is 1 rather than the API's 0 because the web server is always deployed behind a
// proxy, and because a client that talks to it directly gains nothing by forging the header: it
// only changes the scheme and host this server believes it was reached on, never which origins
// may post.
//
// Set TRUST_PROXY_HOPS=0 to serve without a proxy; a value that is not a non-negative integer
// falls back to 1, as the API's parser falls back to its default.
export const DEFAULT_TRUST_PROXY_HOPS = 1

/**
 * @param {string | undefined} value the raw TRUST_PROXY_HOPS value
 * @returns {number}
 */
export function trustProxyHops(value) {
  // The whole value must be a non-negative integer: parseInt alone would read '0.5' or '0foo' as 0
  // and switch proxy trust off, which makes every same-origin action behind the proxy answer 400.
  // A digit-only value too large to be a safe integer (it would parse as Infinity) also falls back.
  const trimmed = value?.trim() ?? ''
  if (!/^\d+$/.test(trimmed)) return DEFAULT_TRUST_PROXY_HOPS
  const hops = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(hops) ? hops : DEFAULT_TRUST_PROXY_HOPS
}
