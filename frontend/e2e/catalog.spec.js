import { test, expect } from '@playwright/test'
import { API_URL } from '../playwright.config.js'

// All data and credentials come from Playwright's isolated server and synthetic clips.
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

test('selection preview includes filters, exact clips and reproducible pilot options', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/library?search=bravo&duration_max=10')
  await page.getByRole('button', { name: 'Catalog filtered videos' }).click()
  const preview = async () => {
    const response = page.waitForResponse('**/api/catalog/preview')
    await page.getByRole('button', { name: 'Preview selection' }).click()
    return (await response).request().postDataJSON()
  }
  expect(await preview()).toMatchObject({ scope: 'filtered', filters: { search: 'bravo', durationMax: '10' } })
  await expect(page.getByText(/1 selected · 1 matching/)).toBeVisible()
  await page.goBack()
  await page.getByRole('button', { name: 'View', exact: true }).click()
  await page.getByRole('button', { name: 'Selection mode' }).click()
  await page.getByRole('checkbox', { name: /Select bravo/ }).click()
  await page.getByRole('button', { name: 'Catalog selected videos' }).click()
  const selected = await preview()
  expect(selected.exclude_completed).toBe(true)
  await expect(page.getByText(/style guide is empty/)).toBeVisible()
  await page.getByText('Additional filters').click()
  await expect(page.getByText(/whole-library snapshot/)).toBeVisible()
  await page.getByText('Cost and budget checkpoints').click()
  await expect(page.getByText(/Codex subscription/)).toBeVisible()
  expect(selected.scope).toBe('ids')
  expect(selected.file_ids).toHaveLength(1)
  await page.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'New run' }).click()
  expect(await preview()).toMatchObject({
    seed: 'pilot-20',
    limit: 20,
    stratify: ['duration', 'aspect', 'source', 'category'],
    exclude_completed: true,
    quality: { approve_new: true, require_attribution: true },
  })
  await page.getByLabel('Seed for repeatable sampling').fill('another-seed')
  await expect(page.getByRole('button', { name: 'Create run' })).toHaveCount(0)
  expect((await preview()).seed).toBe('another-seed')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('catalog review unifies Moment audition, description editing, reconciliation and selective undo', async ({
  page,
}) => {
  await api('/settings', { moments_enabled: true }, null, 'PUT')
  await page.goto('/library?search=bravo')
  await page.getByRole('button', { name: 'Catalog filtered videos' }).click()
  await page.getByRole('button', { name: 'Preview selection' }).click()
  const creation = page.waitForResponse((r) => r.url().endsWith('/api/catalog') && r.request().method() === 'POST')
  await page.getByRole('button', { name: 'Create run' }).click()
  const run = await (await creation).json()
  expect(run.total).toBe(1)
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  await page.getByLabel('Run budget (tokens)').fill('5000')
  await page.getByRole('button', { name: 'Confirm resume' }).click()
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  const { token } = await api('/tokens', { name: 'Catalog fixture', catalog_only: true })
  const video = await api('/agent/v1/catalog/next', { run_id: run.id, owner: 'test' }, token)
  expect(new URL(video.url).origin).toEqual(API_URL)
  await (await fetch(video.url)).arrayBuffer()
  const category = (await api('/catalog')).categories.find((c) => c.name === 'Technique')
  const decision = {
    model: 'fixture',
    lease: video.lease,
    outcome: 'review',
    watched_full_video: true,
    evidence: '00:00 bars move slowly across the frame to the end.',
    ai_description: 'Synthetic moving color bars',
    tokens: 250,
    cost_usd: 0.03,
    coverage: {
      duration_ms: 1000,
      has_audio: false,
      audio_status: 'absent',
      source: 'cli',
      status: 'complete',
      windows: [
        {
          start_ms: 0,
          end_ms: 1000,
          frames: true,
          audio: false,
          fps: 4,
          pages: 1,
          frame_count: 4,
          pagination_complete: true,
        },
      ],
    },
    tags: [{ category_id: category.id, name: 'Gradient cycle', confidence: 0.92 }],
    moments: [
      {
        start_ms: 100,
        end_ms: 800,
        title: 'Color sweep',
        description: 'Saturation shifts',
        evidence: 'Colors change',
        confidence: 0.8,
        tags: ['Technique/Gradient cycle'],
      },
    ],
  }
  const submit = '/agent/v1/catalog/submit'
  const { preview_hash } = await api(submit, { ...decision, dry_run: true }, token)
  await api(submit, { ...decision, dry_run: false, preview_hash }, token)
  await page.reload()
  await page.getByLabel('Filter results').selectOption('moments')
  await expect(page.getByText(/Coverage · complete/)).toBeVisible()
  await page.getByLabel('Decision for Gradient cycle').selectOption('accept')
  await page.getByRole('button', { name: 'Save decisions' }).click()
  await page.getByRole('button', { name: 'Edit description' }).click()
  await page.getByLabel('AI description').fill('Human edit of color bars')
  await page.getByRole('button', { name: 'Save description' }).click()
  await expect(page.getByText(/Human edit of color bars/)).toBeVisible()
  await page.getByRole('button', { name: 'Review Moments' }).click()
  const panel = page.getByRole('region', { name: 'Suggestions from agents' })
  await expect(panel.getByText('Catalog run #' + run.id)).toBeVisible()
  await expect(panel.getByLabel('Tag Gradient cycle')).toBeChecked()
  await expect.poll(() => page.locator('video').evaluate((v) => v.duration)).toBeGreaterThan(0)
  await panel.getByRole('button', { name: 'Audition Color sweep' }).click()
  await expect.poll(() => page.locator('video').evaluate((v) => v.currentTime)).toBeCloseTo(0.8, 1)
  await panel.getByRole('button', { name: /Accept selected/ }).click()
  await expect(page.getByText('No pending decisions for this clip.')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByText('Completion report', { exact: true }).click()
  await expect(page.getByText(/Snapshot reconciled/)).toBeVisible()
  await expect(page.getByRole('link', { name: /Export full report/ })).toHaveAttribute(
    'href',
    '/api/catalog/' + run.id + '/export',
  )
  await page.getByRole('button', { name: 'Undo run' }).click()
  await expect(page.getByText('Keep Moments and decisions (1)')).toBeVisible()
  await expect(page.getByText('Keep AI descriptions (1)')).toBeVisible()
  await page.getByRole('button', { name: 'Confirm undo' }).click()
  await expect(page.getByText(/This run was undone/)).toBeVisible()
  expect((await api('/files/' + video.file_id)).ai_description).toBe('Human edit of color bars')
})

test('bulk approval previews names and remaining hours before publishing descriptions', async ({ page }) => {
  const run = await api('/catalog', { name: 'Review confidence', quality: { approve_new: true } })
  const { token } = await api('/tokens', { name: 'Bulk fixture', catalog_only: true })
  const video = await api('/agent/v1/catalog/next', { run_id: run.id }, token)
  await (await fetch(video.url)).arrayBuffer()
  const category = (await api('/catalog')).categories.find((c) => c.name === 'Technique')
  await api(
    '/agent/v1/catalog/submit',
    {
      lease: video.lease,
      model: 'fixture',
      outcome: 'done',
      watched_full_video: true,
      dry_run: false,
      ai_description: 'Iridescent color bars',
      evidence: 'From the opening frame',
      usage: { elapsed_ms: 7200000, total_tokens: 100 },
      tags: [{ category_id: category.id, name: 'Prism', confidence: 0.91 }],
    },
    token,
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/catalog')
  await expect(page.getByText(/About 2.0 hours/)).toBeVisible()
  await page.getByText(/Bulk approval ·/).click()
  await page.getByRole('button', { name: 'Preview approval' }).click()
  await expect(page.getByText('Technique / Prism · 1 clip')).toBeVisible()
  expect((await api('/files?search=Iridescent')).total).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.getByRole('button', { name: 'Approve 1 eligible clip' }).click()
  await expect(page.getByRole('button', { name: 'Edit description' })).toBeVisible()
  expect((await api('/files?search=Iridescent')).total).toBe(1)
  await api('/catalog/' + run.id + '/undo', { confirm: true })
})
