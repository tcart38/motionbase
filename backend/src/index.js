import { config } from './config.js'
import { initDb } from './db/index.js'
import { initScheduler } from './services/scheduler.js'
import { runScan } from './services/scanner.js'
import { createApp } from './app.js'

initDb()
const scanning = initScheduler() > 0 // 0 = auto-scan disabled

const app = createApp()

app.listen(config.port, () => {
  console.log(`MotionBase running on http://localhost:${config.port}`)
  console.log(`  Media dir : ${config.mediaDir}`)
  console.log(`  Data dir  : ${config.dataDir}`)
  if (scanning) runScan().catch(console.error) // initial scan, not after the first interval
})
