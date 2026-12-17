import { Router } from 'express'
import { writeFileSync, unlinkSync, existsSync } from 'fs'
import { config } from '../config.js'
import { requireAdmin } from '../middleware/session.js'
import { audit, userActor } from '../services/auth.js'
import { getDb } from '../db/index.js'

const router = Router()

router.get('/', (req, res) => {
  res.json({ hasCookies: existsSync(config.cookiesPath) })
})

router.post('/', requireAdmin, (req, res) => {
  const { content } = req.body
  if (!content || typeof content !== 'string') {
    return res.status(400).json({ error: 'content is required' })
  }
  try {
    writeFileSync(config.cookiesPath, content, { encoding: 'utf8', mode: 0o600 })
    audit(getDb(), userActor(req.user), 'settings_changed', { cookies: 'uploaded' })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

router.delete('/', requireAdmin, (req, res) => {
  try {
    if (existsSync(config.cookiesPath)) unlinkSync(config.cookiesPath)
    audit(getDb(), userActor(req.user), 'settings_changed', { cookies: 'removed' })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

export default router
