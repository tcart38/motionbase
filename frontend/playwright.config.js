import path from 'node:path'
import os from 'node:os'
import { defineConfig } from '@playwright/test'

const root = path.join(os.tmpdir(), 'motionbase-e2e')
export const API_URL = 'http://127.0.0.1:3001'
export const MEDIA_DIR = path.join(root, 'media')
const DATA_DIR = path.join(root, 'data')

// Runs the real thing: the API on :3001 with an empty throwaway data dir, and the production build
// of the frontend served by `vite preview` (which proxies /api to :3001). Build first: `npm run build`.
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.js',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4173', trace: 'off' },
  webServer: [
    {
      // Start from an empty data dir every run.
      command: `node -e "require('fs').rmSync(process.env.E2E_ROOT,{recursive:true,force:true})" && node src/index.js`,
      cwd: '../backend',
      url: `${API_URL}/api/health`,
      reuseExistingServer: false,
      env: { E2E_ROOT: root, PORT: '3001', DATA_DIR, MEDIA_DIR, SCAN_INTERVAL: '100000', NODE_ENV: 'development' },
    },
    {
      command: 'npx vite preview --host 127.0.0.1 --port 4173 --strictPort',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: false,
    },
  ],
})
