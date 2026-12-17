import 'dotenv/config'
import path from 'path'

// Values are read lazily (on every access) so tests and embedders can change
// process.env before calling initDb()/createApp().
const str = (key, def) => process.env[key] || def
const int = (key, def) => parseInt(process.env[key] || String(def), 10)

export const config = {
  get port() { return int('PORT', 3001) },
  get mediaDir() { return str('MEDIA_DIR', '/media') },
  get dataDir() { return str('DATA_DIR', '/data') },
  get dbPath() { return path.join(this.dataDir, 'motionbase.db') },
  // Server-side export jobs write here (never inside MEDIA_DIR). Override with EXPORT_DIR.
  get exportDir() { return process.env.EXPORT_DIR || path.join(this.dataDir, 'exports') },
  get thumbnailsDir() { return path.join(this.dataDir, 'thumbnails') },
  get framesDir() { return path.join(this.dataDir, 'frames') },
  get maxUploadBytes() {
    const bytes = Number(process.env.MAX_UPLOAD_BYTES)
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 2 * 1024 ** 3
  },
  get allowPrivateImports() { return ['1', 'true'].includes(process.env.ALLOW_PRIVATE_IMPORTS?.toLowerCase()) },
  get cookiesPath() { return path.join(this.dataDir, 'cookies.txt') },
  // After a scan, draft a catalog run (never started) once this many videos are uncataloged. 0 or unset: off.
  get catalogAutoDraftMin() { return Math.max(0, int('CATALOG_AUTO_DRAFT_MIN', 0) || 0) },
  get scanInterval() { return int('SCAN_INTERVAL', 30) },
  get isProd() { return process.env.NODE_ENV === 'production' },
  get frameConcurrency() { return Math.max(1, int('FRAME_CONCURRENCY', 2)) },
  get trustProxy() {
    const value = str('TRUST_PROXY', '').trim()
    if (value.toLowerCase() === 'true') return 1
    return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
  },
  // Folders the agent API / MCP may import from (besides MEDIA_DIR). IMPORT_DIR defaults to /import; add more
  // with IMPORT_ALLOWED_DIRS (comma-separated). Mount your videos there, read-only is fine.
  get importDirs() {
    return [process.env.IMPORT_DIR || '/import', ...String(process.env.IMPORT_ALLOWED_DIRS || '').split(',')]
      .map((d) => d.trim()).filter(Boolean)
  },
  // Address clients outside the server use to reach MotionBase (e.g. https://motionbase.example.com). Used to build
  // download links; when unset it is taken from the request's Host header.
  get publicUrl() { return String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '') },
  get agentApiToken() { return process.env.AGENT_API_TOKEN || '' },
}
