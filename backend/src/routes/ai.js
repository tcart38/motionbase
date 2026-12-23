import { Router } from 'express'
import { getDb } from '../db/index.js'
import { requireAdmin } from '../middleware/session.js'
import { audit, userActor } from '../services/auth.js'
import { HttpError } from '../services/errors.js'
import { getStyleGuide, setStyleGuide } from '../services/agentOps.js'
import { getApiKey, getConfig, notReady, publicConfig, setConfig } from '../services/ai/config.js'
import { ProviderError, ask, listModels } from '../services/ai/providers.js'
import { cancel, counts, history, listQueue, resumeRuns, tagFiltered, tagNow, tagWaiting } from '../services/ai/queue.js'
import { clearBlock, engineState, stopCurrent } from '../services/ai/tagger.js'
import { controlWorker, workers } from '../services/ai/workers.js'
import { backgroundStatus } from '../services/ai/background.js'
import { ffmpegRaw } from '../services/frames.js'

const router = Router()

// Shown on the review page to everyone signed in: counts and whether the queue is moving. No settings, no keys.
router.get('/status', (req, res) => {
  const db = getDb()
  const c = getConfig(db)
  const { blocked, current } = engineState()
  const online = workers().filter((w) => w.online)
  const file = current && db.prepare('SELECT id,filename FROM files WHERE id=?').get(current)
  const stopped = db.prepare("SELECT pause_reason FROM catalog_runs WHERE app=1 AND state='paused' ORDER BY id DESC LIMIT 1").get()
  const signedOut = online.length && online.every((w) => w.service && !w.signed_in[w.runner])
  const problem = c.engine === 'off' ? null
    : notReady(db, c) ?? (c.engine === 'api' ? blocked?.message : !online.length ? 'The worker container is not connected.' : signedOut ? 'The worker is not signed in to its AI. Sign in under Settings → AI.' : null) ??
      (stopped && 'Stopped: ' + (stopped.pause_reason || 'too many problems in a row') + '.') ?? null
  res.json({ engine: c.engine, paused: c.paused, auto_tag: c.auto_tag, problem, retry_at: c.engine === 'api' ? blocked?.until ?? null : null, current: file ?? null, counts: counts(db) })
})

router.use(requireAdmin)

router.get('/config', async (req, res, next) => {
  try {
    const db = getDb()
    res.json({ ...publicConfig(db), workers: workers(), background_status: await backgroundStatus(db) })
  } catch (err) { next(err) }
})

router.put('/config', (req, res) => {
  const db = getDb()
  const result = setConfig(db, req.body)
  if (req.body.paused === false) resumeRuns(db)
  if (result.paused || result.engine !== 'api') stopCurrent()
  clearBlock()
  const { api_key, ...rest } = req.body
  audit(db, userActor(req.user), 'settings_changed', { ai: { ...rest, ...(api_key !== undefined && { api_key: api_key ? 'changed' : 'removed' }) } })
  res.json(result)
})

// { use, sign-in } take { ai }, { code } takes the code pasted from the sign-in page. The code is never logged.
router.post('/workers/:name/:action', (req, res) => {
  const { name, action } = req.params
  controlWorker(getDb(), name, action, req.body)
  if (action === 'use' || action === 'sign-in') audit(getDb(), userActor(req.user), 'settings_changed', { ai: { worker: name, [action]: req.body.ai } })
  res.json({ workers: workers() })
})

router.get('/models', async (req, res, next) => {
  try { res.json({ models: (await listModels(getConfig(getDb()), getApiKey(getDb()))).slice(0, 500) }) }
  catch (err) { next(err instanceof ProviderError ? new HttpError(422, err.message) : err) }
})

// One tiny picture, so the test also proves that the model can see. Costs a fraction of a cent.
router.post('/test', async (req, res, next) => {
  try {
    const db = getDb()
    const c = getConfig(db)
    const problem = notReady(db, { ...c, engine: 'api' })
    if (problem) throw new HttpError(422, problem)
    const jpeg = await ffmpegRaw(['-f', 'lavfi', '-i', 'color=c=red:s=256x256:d=1', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'])
    const started = Date.now()
    const { answer } = await ask(c, getApiKey(db), {
      prompt: 'What single colour fills this picture? Answer as JSON: {"color": "<english colour name>"}', images: [{ ms: 0, jpeg }],
      schema: { type: 'object', additionalProperties: false, required: ['color'], properties: { color: { type: 'string' } } }, signal: AbortSignal.timeout(180000),
    })
    const sees = /red|crimson|scarlet/i.test(String(answer.color))
    res.json({ ok: sees, seconds: Math.round((Date.now() - started) / 100) / 10, message: sees ? 'Connected. The model answers and can see pictures.' : 'The model answers but could not see the test picture. Choose a model that accepts images.' })
  } catch (err) {
    if (err.name === 'TimeoutError') return next(new HttpError(422, 'The model did not answer within 3 minutes.'))
    next(err instanceof ProviderError ? new HttpError(422, err.message) : err)
  }
})

router.get('/queue', (req, res) => res.json(listQueue(getDb())))
router.get('/history', (req, res) => res.json({ batches: history(getDb(), Number(req.query.before) || null) }))
router.post('/tag', (req, res) => {
  const { waiting, filters, file_ids } = req.body
  res.json(waiting ? tagWaiting(getDb(), waiting) : filters ? tagFiltered(getDb(), filters) : tagNow(getDb(), file_ids))
})
router.post('/cancel', (req, res) => {
  const result = cancel(getDb(), req.body.file_ids)
  if (req.body.file_ids.includes(engineState().current)) stopCurrent()
  res.json(result)
})

router.get('/style-guide', (req, res) => res.json({ text: getStyleGuide(getDb()) }))
router.put('/style-guide', (req, res) => {
  setStyleGuide(getDb(), { name: req.user?.display_name ?? 'You' }, { text: req.body.text })
  res.json({ text: getStyleGuide(getDb()) })
})

export default router
