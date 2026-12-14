// Migration 10: a dedicated table for server secrets (the download-link signing key). Secrets used to live in the
// settings table, which GET /api/settings returned in full, so the key was readable by anyone who could open the app.
// The old key is deleted here and a fresh one is created on first use, which invalidates every link signed so far.
export const version = 10
export const name = 'secrets'

export function up(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secrets (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    DELETE FROM settings WHERE key = 'download_link_secret';
  `)
}
