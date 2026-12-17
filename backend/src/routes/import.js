import { Router } from 'express'
import { startUrlImport, getJob } from '../services/import/importJobs.js'
import { HttpError } from '../services/errors.js'
import { actorFromReq } from '../services/history.js'

// Browser "Import from URL": a one-URL import job, polled by the page. Same job system (and safety checks) as the agent API.
const router = Router()

router.post('/', (req, res) => {
  const { url, import_all, media } = req.body || {}
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new HttpError(400, 'A valid http/https URL is required')
  res.status(202).json(startUrlImport({ urls: [url], multi_video: import_all === true ? 'import_all' : 'error', media }, null, actorFromReq(req)))
})

router.get('/jobs/:id', (req, res) => {
  const job = getJob(req.params.id, { webUserId: actorFromReq(req).user_id })
  if (!job) throw new HttpError(404, 'No such import')
  res.json(job)
})

export default router
