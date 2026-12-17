import { test, expect } from '@playwright/test'
import { API_URL } from '../playwright.config.js'

async function api(path, body, token, method = 'POST') {
  const response = await fetch(API_URL + '/api' + path, {
    method: body ? method : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const result = await response.json()
  expect(response.ok, result.error).toBeTruthy()
  return result
}

// An agent drafts a run the way the MCP tool does: a catalog-only token and POST /catalog/draft.
async function draft(name, index = 0) {
  const { token } = await api('/tokens', { name: 'Studio A. drafter-' + name, catalog_only: true })
  const { files } = await api('/files?limit=5&sort=id&order=asc')
  return api(
    '/agent/v1/catalog/draft',
    { name, scope: 'ids', file_ids: [files[index].id], exclude_completed: false },
    token,
  )
}

test('the AI Catalog shows how many videos wait and opens the new run form', async ({ page }) => {
  await page.route('**/api/catalog/backlog', (r) =>
    r.fulfill({ json: { videos: 7, total_duration: 9000, unknown_duration: 0, queued: 0, unqueued: 7, sample: [] } }),
  )
  await page.goto('/catalog')
  const notice = page.getByRole('status').filter({ hasText: 'not yet cataloged' })
  await expect(notice).toHaveText(/7 videos not yet cataloged \(about 2\.5 h\)/)
  await notice.getByRole('button', { name: 'Catalog them' }).click()
  await expect(page.getByRole('button', { name: 'Preview selection' })).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: 'not yet cataloged' })).toHaveCount(0)
})

test('the notice is hidden when nothing waits', async ({ page }) => {
  await page.route('**/api/catalog/backlog', (r) =>
    r.fulfill({ json: { videos: 0, total_duration: 0, unknown_duration: 0, queued: 0, unqueued: 0, sample: [] } }),
  )
  await page.goto('/catalog')
  await expect(page.getByRole('button', { name: 'New run' })).toBeVisible()
  await expect(page.getByText('not yet cataloged')).toHaveCount(0)
})

test('a draft run is badged, counted in the sidebar and approved with Resume', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const run = await draft('Agent draft one')
  await page.goto('/library')
  await expect(page.getByRole('link', { name: /AI Catalog/ })).toBeVisible()
  await expect(page.getByLabel('1 draft to approve')).toBeVisible()

  await page.getByRole('link', { name: /AI Catalog/ }).click()
  await expect(page.getByText('Draft', { exact: true })).toBeVisible()
  await expect(page.getByText(/Drafted by Studio A. drafter-Agent draft one/)).toBeVisible()
  await expect(page.getByText(/Paused ·/)).toHaveCount(0)
  await expect(page.getByText('Draft: created by')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toHaveCount(0)

  const resumed = page.waitForResponse((r) => r.url().endsWith('/api/catalog/' + run.id + '/resume'))
  await page.getByRole('button', { name: 'Approve and start' }).click()
  await expect(page.getByText(/Nothing has run yet/)).toBeVisible()
  await page.getByRole('button', { name: 'Approve and start' }).last().click()
  expect((await resumed).ok()).toBeTruthy()
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await expect(page.getByText('Draft', { exact: true })).toHaveCount(0)
  await expect(page.getByLabel(/draft.? to approve/)).toHaveCount(0)
})

test('a draft can be discarded with the undo flow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await draft('Agent draft two', 1)
  await page.goto('/catalog')
  await expect(page.getByText('Draft', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.getByRole('button', { name: 'Discard draft' }).click()
  await page.getByRole('button', { name: 'Confirm undo' }).click()
  await expect(page.getByText(/This run was undone/)).toBeVisible()
})
