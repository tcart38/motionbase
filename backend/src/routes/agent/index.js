import { Router } from 'express'
import { agentCatalog } from '../catalog.js'
import { agentAuth } from '../../middleware/agentAuth.js'
import { buildOpenApi } from '../../agent/openapi.js'
import { BASE, version } from './shared.js'
import misc from './misc.js'
import files from './files.js'
import match from './match.js'
import moments from './moments.js'
import frames from './frames.js'
import taxonomy from './taxonomy.js'
import queue from './queue.js'
import imports from './import.js'

const router = Router()

// ---- public discovery -------------------------------------------------------

router.get('/', (req, res) => {
  res.json({
    name: 'MotionBase Agent API',
    version,
    base_url: BASE,
    auth: 'Authorization: Bearer mb_... (create a token in Settings > Agent API)',
    openapi: `${BASE}/openapi.json`,
    docs: 'docs/AGENT_API.md in the repository',
    endpoints: [
      'GET /start-here', 'GET /catalog', 'GET /catalog/backlog', 'POST /catalog/draft', 'POST /catalog/start', 'GET /catalog/{id}/report', 'POST /catalog/next', 'POST /catalog/renew', 'POST /catalog/submit', 'POST /catalog/sequence',
      'GET /status', 'GET /taxonomy', 'GET /files/{id}/moments', 'GET /moments/search', 'POST|GET /files/{id}/analysis-proposals',
      'GET /files', 'GET /files/{id}', 'PATCH /files/{id}',
      'GET /duplicates', 'POST /match',
      'POST /files/delete', 'POST /files/merge', 'POST /files/{id}/rename', 'POST /files/bulk-update', 'GET /files/{id}/transcript',
      'POST /taxonomy/edit', 'POST /folders/edit', 'GET|PUT /style-guide', 'POST /queue/next-batch',
      'POST /activity/{id}/undo', 'GET /health', 'POST /export', 'POST /import/list',
      'POST /files/{id}/download-url',
      'GET /files/{id}/frames', 'GET /files/{id}/frames/{i}.jpg',
      'GET /files/{id}/contact-sheet.jpg', 'GET /files/{id}/thumbnail.jpg',
      'POST /files/bulk', 'POST /files/apply', 'POST /files/review',
      'POST /queue/claim', 'POST /queue/release',
      'POST /import/urls', 'POST /import/folder', 'GET /import/jobs', 'GET /import/jobs/{id}',
      'POST /categories', 'POST /tags', 'POST /folders', 'GET /activity',
    ],
  })
})

router.get('/openapi.json', (req, res) => res.json(buildOpenApi(version)))

router.use(agentAuth)
router.use('/catalog', agentCatalog)
router.use((req,res,next) => {
  if (!req.agent.catalogOnly || (req.method === 'GET' && ['/taxonomy','/status','/style-guide','/start-here'].includes(req.path))) return next()
  res.status(403).json({error:'Catalog-only token. Use motionbase_catalog_next and motionbase_catalog_submit.'})
})

for (const r of [misc, files, match, moments, frames, taxonomy, queue, imports]) router.use(r)

export default router
