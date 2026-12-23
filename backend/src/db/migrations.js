import { existsSync } from 'fs'
import { applyBaseSchema, seed } from './schema.js'
import * as m001 from './migrations/001-folders-review-source.js'
import * as m002 from './migrations/002-agent-api.js'
import * as m003 from './migrations/003-trash.js'
import * as m004 from './migrations/004-accounts.js'
import * as m005 from './migrations/005-signups.js'
import * as m006 from './migrations/006-media-groups.js'
import * as m007 from './migrations/007-source-url.js'
import * as m008 from './migrations/008-source-metadata.js'
import * as m009 from './migrations/009-agent-control.js'
import * as m010 from './migrations/010-secrets.js'
import * as m011 from './migrations/011-media-revision.js'
import * as m012 from './migrations/012-import-jobs.js'
import * as m013 from './migrations/013-sort-indexes.js'
import * as m014 from './migrations/014-drop-length-tags.js'
import * as m015 from './migrations/015-moments.js'

import * as m016 from './migrations/016-catalog.js'
import * as m017 from './migrations/017-insights.js'
import * as m018 from './migrations/018-catalog-moments.js'
import * as m019 from './migrations/019-catalog-audit.js'
import * as m020 from './migrations/020-catalog-hardening.js'
import * as sourcePosted from './migrations/021-source-posted.js'
import * as catalogReviewed from './migrations/022-catalog-reviewed.js'
import * as inAppTagging from './migrations/023-in-app-tagging.js'

// Ordered, additive-only migrations. Each runs in its own transaction and bumps
// PRAGMA user_version. Never edit a released migration; append a new one.
export const migrations = [m001, m002, m003, m004, m005, m006, m007, m008, m009, m010, m011, m012, m013, m014, m015, m016, m017, m018, m019, m020, sourcePosted, catalogReviewed, inAppTagging]

export function runMigrations(db, { dbPath, backup = true } = {}) {
  const hadSchema = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='files'").get()

  applyBaseSchema(db)

  const current = db.pragma('user_version', { simple: true })
  const pending = migrations.filter((m) => m.version > current)

  if (pending.length > 0 && backup && hadSchema && dbPath && dbPath !== ':memory:' && existsSync(dbPath)) {
    const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)
    const target = `${dbPath}.pre-v${pending[0].version}-${stamp}.bak`
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  }

  for (const m of pending) {
    db.transaction(() => {
      m.up(db)
      db.pragma(`user_version = ${m.version}`)
    })()
  }

  seed(db)
}
