import { config } from '../config.js'

const first = (v) => String(v || '').split(',')[0].trim()
const HOST = /^[a-z0-9.-]+(:\d+)?$|^\[[0-9a-f:]+\](:\d+)?$/i
const isLoopback = (a) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a)

// The address clients outside the server use to reach MotionBase, for links handed out by the Agent API / MCP.
// Order: PUBLIC_URL; else (only when TRUST_PROXY is set, i.e. the operator says a proxy sets them) the proxy's
// X-Forwarded-Host / X-Forwarded-Proto; else the request's own Host header. Forwarded headers are never trusted
// on a server that is not behind a configured proxy, since a client can send anything.
export function publicBase(req) {
  if (config.publicUrl) return config.publicUrl
  let proto = req.protocol
  let host = req.get('host')
  if (config.trustProxy) {
    const fwdHost = first(req.headers['x-forwarded-host'])
    if (fwdHost && HOST.test(fwdHost)) host = fwdHost
    const fwdProto = first(req.headers['x-forwarded-proto']).toLowerCase()
    if (fwdProto === 'http' || fwdProto === 'https') proto = fwdProto
  }
  return `${proto}://${host}`
}

// The MCP endpoint calls the Agent API over loopback and passes along the base its own client used. Accept that
// hint only from a direct loopback connection that did not come through a proxy.
export function publicBaseWithHint(req) {
  const hint = String(req.headers['x-motionbase-public-base'] || '').replace(/\/+$/, '')
  if (!config.publicUrl && /^https?:\/\/[^\s/]+$/i.test(hint) && isLoopback(req.socket?.remoteAddress) && !req.headers['x-forwarded-for']) return hint
  return publicBase(req)
}
