import { BlockList, isIP } from 'node:net'
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { config } from '../../config.js'
import { HttpError } from '../errors.js'

// Also passed to the Python downloader. Includes carrier NAT, cloud service
// addresses, IPv6 transition ranges and multicast in addition to LAN ranges.
export const blockedNetworks = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '168.63.129.16/32',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '224.0.0.0/3', '::/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64',
  '2001::/32', '2002::/16', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
]
const blocked = new BlockList()
for (const range of blockedNetworks) {
  const [ip, prefix] = range.split('/')
  blocked.addSubnet(ip, Number(prefix), isIP(ip) === 4 ? 'ipv4' : 'ipv6')
}

function checkHost(host) {
  if (config.allowPrivateImports) return
  const ip = host.replace(/^\[|\]$/g, '')
  if (/(^|\.)localhost\.?$/i.test(ip) || (isIP(ip) && blocked.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6'))) {
    throw new HttpError(422, 'Private network imports are disabled')
  }
}

export function importUrl(input) {
  if (!/^https?:\/\//i.test(input) || !URL.canParse(input)) throw new HttpError(400, 'Not an http/https URL')
  const url = new URL(input)
  checkHost(url.hostname)
  return url
}

// Check the actual addresses handed to the socket, without a second DNS lookup.
function lookup(host, options, cb) {
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err)
    try { for (const { address } of addresses) checkHost(address) } catch (e) { return cb(e) }
    if (options.all) cb(null, addresses)
    else cb(null, addresses[0].address, addresses[0].family)
  })
}

function get(url, options) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    transport.get(url, { ...options, lookup, agent: false }, (res) => {
      try {
        const empty = [204, 205, 304].includes(res.statusCode)
        if (empty) res.resume()
        resolve(new Response(empty ? null : res, { status: res.statusCode, headers: res.headers }))
      } catch (err) {
        res.destroy()
        reject(err)
      }
    }).on('error', reject)
  })
}

export async function readImportPage(res) {
  const chunks = []
  let bytes = 0
  // Exiting the async iterator early cancels the response stream.
  for await (const chunk of res.body ?? []) {
    bytes += chunk.byteLength
    if (bytes > 5 * 1024 * 1024) throw new HttpError(422, 'Import page exceeds 5 MiB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes).toString('utf8')
}

export async function importFetch(input, options, fetchImpl = get) {
  let url = importUrl(input)
  for (let hop = 0; hop <= 5; hop++) {
    const res = await fetchImpl(url, { ...options, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(res.status)) return { res, finalUrl: url.href }
    await res.body?.cancel()
    const location = res.headers.get('location')
    if (!location) throw new Error('Missing redirect location')
    url = importUrl(new URL(location, url).href)
  }
  throw new HttpError(422, 'Too many redirects')
}
