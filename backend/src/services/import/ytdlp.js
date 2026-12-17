import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { config } from '../../config.js'
import { blockedNetworks, importUrl } from './importNetwork.js'

const guard = fileURLToPath(new URL('./ytdlp_guard.py', import.meta.url))
const guardArgs = () => [guard, config.allowPrivateImports ? '--allow-private' : blockedNetworks.join(','), '--proxy', '', '--no-plugin-dirs', '--ignore-config']
const ANSI_RE = /\x1b\[[0-9;]*m/g
export const LIVE_STREAM_ERROR = 'Live streams are not supported. Import the recording after the stream ends.'
export const PLAYLIST_ERROR = "Playlists aren't supported; import a single video URL"

export function buildYtdlpArgs(url, { outputDir = config.mediaDir, writeInfo = true, infoOnly = false } = {}) {
  return [
    ...guardArgs(), '--no-playlist', '--socket-timeout', '30',
    // --no-playlist alone still processes playlist-only URLs. Skip their entries.
    '--playlist-items', '1', '--match-filters', '!playlist_index',
    '--break-match-filters', '!is_live',
    ...(existsSync(config.cookiesPath) ? ['--cookies', config.cookiesPath] : []),
    ...(infoOnly ? ['--skip-download', '--dump-json', '--no-warnings'] : [
      // Keep HLS and DASH requests on guarded Python sockets. ffmpeg only merges local files.
      '--downloader', 'native',
      '--output', `${outputDir}/%(id).100B.%(ext)s`,
      ...(writeInfo ? ['--write-info-json', '--output', `infojson:${outputDir}/%(id).100B`] : []),
      '--trim-filenames', '150', '--format', 'bestvideo+bestaudio/best', '--merge-output-format', 'mp4',
      '--no-progress', '--print', 'after_move:filepath', '--print', 'playlist:[playlist]',
    ]),
    '--', importUrl(url).href,
  ]
}

function run(args, { signal, timeoutMs = 30 * 60_000 }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const group = process.platform !== 'win32'
    const proc = spawn('python3', args, { detached: group, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', failure
    const stop = (message) => {
      failure = message
      // A merge helper can otherwise keep the child's pipes (and the queue) open.
      try {
        if (group && proc.pid) process.kill(-proc.pid, 'SIGKILL')
        else proc.kill('SIGKILL')
      } catch (e) { if (e.code !== 'ESRCH') reject(e) }
    }
    const cancel = () => stop('Import cancelled')
    const timer = setTimeout(() => stop('yt-dlp timed out'), timeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })
    proc.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk
      if (out.length > 16 * 1024 * 1024) stop('yt-dlp output too large')
    })
    proc.stderr.setEncoding('utf8').on('data', (chunk) => { err = (err + chunk).slice(-8192) })
    proc.on('error', (e) => { failure = `Could not run yt-dlp: ${e.message}` })
    proc.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      // The live filter is our only yt-dlp cancellation rule (exit 101).
      if (!failure && code === 101) failure = LIVE_STREAM_ERROR
      if (failure || code !== 0) {
        const lines = err.replace(ANSI_RE, '').trim().split('\n')
        reject(new Error(failure || lines.findLast((l) => /error/i.test(l)) || lines.at(-1) || `yt-dlp exited with code ${code}`))
      } else resolve(out.replace(ANSI_RE, '').trim())
    })
  })
}

export function ytdlpVersion() {
  return run([...guardArgs(), '--version'], { timeoutMs: 10_000 }).catch(() => null)
}

export async function download(url, options) {
  try {
    const filepath = await run(buildYtdlpArgs(url, options), options)
    if (filepath === '[playlist]' || filepath.includes('\n')) throw new Error(PLAYLIST_ERROR)
    if (!filepath || path.resolve(path.dirname(filepath)) !== path.resolve(options.outputDir)) throw new Error('Invalid download path')
    return { ok: true, filepath }
  } catch (err) { return { ok: false, error: err.message } }
}

export async function fetchInfo(url, signal) {
  try { return JSON.parse(await run(buildYtdlpArgs(url, { infoOnly: true }), { signal, timeoutMs: 2 * 60_000 })) } catch { return null }
}
