// Migration 10: persistent import jobs. Jobs and their per-item status survive a restart; a job that was
// queued or running when the server stopped is marked "interrupted" on the next start and can be retried.
// Per-job options live in params_json and per-item fields (file_id, duplicate_of, notes, ...) in data_json,
// so the in-memory job shape and the stored shape stay the same. Additive.
export const version = 10
export const name = 'import-jobs'

export function up(db) {
  db.exec(`
    CREATE TABLE import_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      params_json TEXT NOT NULL DEFAULT '{}',
      agent_json TEXT,
      scan_json TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX idx_import_jobs_created ON import_jobs(created_at, id);
    CREATE TABLE import_job_items (
      job_id TEXT NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      input TEXT NOT NULL,
      status TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (job_id, idx)
    );
  `)
}
