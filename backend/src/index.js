import { config } from './config.js'
import { initDb, getDb } from './db/index.js'
import { initScheduler } from './services/scheduler.js'
import { runScan } from './services/scanner.js'
import { createApp } from './app.js'
import { startTagger } from './services/ai/tagger.js'
import { startBackground } from './services/ai/background.js'
import { updateYtdlpIfDue } from './services/housekeeping.js'

initDb()
const scanning = initScheduler() > 0 // 0 = auto-scan disabled

const app = createApp()

// The Docker image sets YTDLP_AUTO_UPDATE=1; on a dev machine we never run pip.
const updateYtdlp = () => updateYtdlpIfDue(getDb()).catch(console.error)

app.listen(config.port, () => {
  console.log(`MotionBase running on http://localhost:${config.port}`)
  console.log(`  Media dir : ${config.mediaDir}`)
  console.log(`  Data dir  : ${config.dataDir}`)
  if (scanning) runScan().catch(console.error) // initial scan, not after the first interval
  startTagger()
  startBackground()
  if (process.env.YTDLP_AUTO_UPDATE === '1') {
    updateYtdlp()
    setInterval(updateYtdlp, 24 * 60 * 60 * 1000).unref()
  }
})
