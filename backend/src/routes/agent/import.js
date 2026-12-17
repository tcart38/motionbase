import { Router } from 'express'
import { HttpError } from '../../services/errors.js'
import { startUrlImport, startFolderImport, retryJob, getJob, listJobs, parseImportList } from '../../services/import/importJobs.js'
import { wrap } from './shared.js'

const router = Router()

router.post('/import/urls', (req, res) => {
  res.status(202).json(startUrlImport(req.body, req.agent))
})

// Pasted text or CSV: { text, format?: auto|lines|csv, ...same options as /import/urls }
router.post('/import/list', (req, res) => {
  const { text, format, ...opts } = req.body || {}
  const { items, warnings } = parseImportList(text, format)
  res.status(202).json({ ...startUrlImport({ ...opts, items }, req.agent), parsed: items.length, warnings })
})

router.post('/import/folder', wrap(async (req, res) => {
  res.status(202).json(await startFolderImport(req.body?.path, req.agent, { mode: req.body?.mode }))
}))

router.get('/import/jobs', (req, res) => res.json({ jobs: listJobs() }))

router.get('/import/jobs/:id', (req, res) => {
  const job = getJob(req.params.id, { onlyProblems: req.query.only_problems === '1' || req.query.only_problems === 'true' })
  if (!job) throw new HttpError(404, 'No such job (only the newest 200 jobs are kept)')
  res.json(job)
})

// Re-run the interrupted items of a job (after a server restart) with the job's original options.
router.post('/import/jobs/:id/retry', (req, res) => {
  res.status(202).json(retryJob(req.params.id, { includeFailed: req.body?.include_failed === true }))
})

export default router
