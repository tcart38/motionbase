// Migration 15: Moments, time ranges inside a clip that people (and later agents) can name, tag and search.
// Additive. Whole-clip labels stay in file_tags; a moment only carries what is true of its own range.
//  - moments: start_ms/end_ms against media time, overlapping ranges allowed, soft-deleted via deleted_at,
//    `revision` for stale-write checks, `media_rev` = files.media_rev when it was made (a changed file flags it stale)
//  - moment_tags: existing tags attached to a moment, with provenance and review state
//  - media_analysis_runs / analysis_proposals: the AI side (drafts that never mark a file reviewed); created now so
//    the schema is stable, used by the later proposal endpoints
export const version = 15
export const name = 'moments'

export function up(db) {
  db.exec(`
    CREATE TABLE media_analysis_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      media_rev INTEGER NOT NULL DEFAULT 1,
      provider TEXT,
      model TEXT,
      prompt_version TEXT,
      schema_version TEXT,
      taxonomy_version TEXT,
      input_modes TEXT,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'done', 'failed')),
      actor_label TEXT,
      token_id INTEGER,
      error_code TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX idx_runs_file ON media_analysis_runs(file_id);

    CREATE TABLE moments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      run_id INTEGER REFERENCES media_analysis_runs(id) ON DELETE SET NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      sound_cue TEXT,
      review_state TEXT NOT NULL DEFAULT 'accepted' CHECK (review_state IN ('draft', 'accepted', 'rejected')),
      media_rev INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER,
      created_by_label TEXT,
      reviewed_by_label TEXT,
      reviewed_at TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (start_ms >= 0 AND end_ms > start_ms)
    );
    CREATE INDEX idx_moments_file_start ON moments(file_id, start_ms);
    CREATE INDEX idx_moments_state ON moments(review_state, deleted_at);

    CREATE TABLE moment_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      moment_id INTEGER NOT NULL REFERENCES moments(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      provenance TEXT NOT NULL DEFAULT 'user' CHECK (provenance IN ('user', 'agent')),
      confidence REAL,
      evidence TEXT,
      review_state TEXT NOT NULL DEFAULT 'accepted' CHECK (review_state IN ('draft', 'accepted', 'rejected')),
      UNIQUE (moment_id, tag_id)
    );
    CREATE INDEX idx_moment_tags_tag ON moment_tags(tag_id, moment_id);

    CREATE TABLE analysis_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES media_analysis_runs(id) ON DELETE CASCADE,
      moment_id INTEGER REFERENCES moments(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('moment', 'tag', 'field', 'measurement')),
      field TEXT,
      tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
      value_json TEXT,
      evidence_start_ms INTEGER,
      evidence_end_ms INTEGER,
      unit TEXT,
      method TEXT,
      fingerprint TEXT,
      decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'accepted', 'rejected')),
      decided_by_label TEXT,
      decided_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_proposals_state ON analysis_proposals(decision, run_id);
    CREATE INDEX idx_proposals_fingerprint ON analysis_proposals(fingerprint);
  `)
}
