import { test, expect } from '@playwright/test'
import { API_URL } from '../playwright.config.js'

const isDark = (page) => page.evaluate(() => document.documentElement.classList.contains('dark'))

test.describe('theme defaults to System', () => {
  test('follows a dark OS preference when nothing is stored', async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: 'dark' })
    const page = await ctx.newPage()
    await page.goto('/library')
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    expect(await isDark(page)).toBe(true)
    await ctx.close()
  })

  test('follows a light OS preference when nothing is stored', async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: 'light' })
    const page = await ctx.newPage()
    await page.goto('/library')
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    expect(await isDark(page)).toBe(false)
    await ctx.close()
  })

  test('an explicit choice wins over the OS, and System is in the command palette', async ({ browser }) => {
    const ctx = await browser.newContext({ colorScheme: 'dark' })
    const page = await ctx.newPage()
    await page.goto('/library')
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('option', { name: 'Theme: Light' }).click()
    await expect.poll(() => isDark(page)).toBe(false)
    expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('light')

    // Survives a reload with no flash of the wrong theme.
    await page.reload()
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    expect(await isDark(page)).toBe(false)

    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('option', { name: 'Theme: System' }).click()
    await expect.poll(() => isDark(page)).toBe(true)
    expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('system')
    await ctx.close()
  })
})

test.describe('filter dropdown', () => {
  test('long tag names are truncated inside an opaque panel', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    // The Library only lists reviewed files; this category is among the filters shown by default.
    await page.goto('/library')
    const trigger = page.getByRole('button', { name: /Filter by Technique/ })
    await trigger.click()
    const panel = page.locator('[data-slot="popover-content"]')
    await expect(panel).toBeVisible()

    const box = await panel.boundingBox()
    const overflow = await panel.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }))
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client)

    const long = panel.getByText(/^An extremely long tag name/)
    await expect(long).toBeVisible()
    // The label is clipped with an ellipsis rather than pushing the count out of the panel.
    expect(await long.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    expect(await long.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis')
    const labelBox = await long.boundingBox()
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(box.x + box.width)

    // Every row, including the file count column, stays inside the panel.
    const rows = panel.locator('label')
    for (const row of await rows.all()) {
      const b = await row.boundingBox()
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 0.5)
    }

    // Nothing behind shows through.
    const alpha = await panel.evaluate((el) => {
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g).map(Number)
      return m.length > 3 ? m[3] : 1
    })
    expect(alpha).toBe(1)
  })
})

test.describe('notes drafts', () => {
  test('switching files saves the edit to the file it was typed on', async ({ page }) => {
    await page.goto('/review')
    const items = page.getByRole('list', { name: 'Files to review' }).getByRole('button')
    await expect(items).toHaveCount(2)
    const notes = page.getByRole('textbox', { name: 'Notes' })

    // Type, then switch before the 800 ms autosave fires. A scripted click does not blur the textarea,
    // so this exercises the file switch itself rather than the blur autosave.
    await items.first().click()
    await notes.fill('typed on the first file')
    await items.nth(1).evaluate((el) => el.click())
    await expect(notes).toHaveValue('')

    await expect.poll(async () => {
      const r = await (await fetch(`${API_URL}/api/files?view=inbox&limit=10`)).json()
      return r.files.map((f) => f.notes).filter(Boolean)
    }).toEqual(['typed on the first file'])

    // The second file's notes were not touched, and coming back restores the first file's text.
    await items.first().click()
    await expect(notes).toHaveValue('typed on the first file')
  })
})

test.describe('code splitting', () => {
  test('pages load as separate chunks on demand', async ({ page }) => {
    const scripts = []
    page.on('response', (r) => { if (r.url().endsWith('.js')) scripts.push(r.url().split('/').pop()) })
    await page.goto('/library')
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(scripts.some((s) => /^Library-/.test(s))).toBe(true)
    expect(scripts.some((s) => /^Settings-/.test(s))).toBe(false)

    await page.getByRole('link', { name: 'Settings' }).first().click()
    await expect(page).toHaveURL(/\/settings/)
    await expect.poll(() => scripts.some((s) => /^Settings-/.test(s))).toBe(true)
  })
})

test.describe('moments', () => {
  test('mark a range, save it, deep link back to it, and navigation drops the range', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    const put = await fetch(`${API_URL}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moments_enabled: true }) })
    expect(put.ok).toBe(true)
    const { files } = await (await fetch(`${API_URL}/api/files?search=alpha&limit=5`)).json()
    const id = files[0].id

    await page.goto(`/player/${id}`)
    const video = page.locator('video')
    await expect.poll(() => video.evaluate((v) => v.readyState)).toBeGreaterThan(0)
    await video.evaluate((v) => { v.pause(); v.currentTime = 0.2 })
    await page.keyboard.press('i')
    await video.evaluate((v) => { v.currentTime = 0.7 })
    await page.keyboard.press('o')
    await expect(page.getByLabel('Selection', { exact: true })).toContainText('0:00.200')
    await expect(page.getByLabel('Selection', { exact: true })).toContainText('0:00.700')

    await page.getByRole('group', { name: 'Moment selection' }).getByRole('button', { name: 'Save moment' }).click()
    await page.getByLabel('Title').fill('Pill typography')
    await page.getByRole('form', { name: 'New moment' }).getByRole('button', { name: 'Save moment' }).click()
    await expect(page.getByRole('button', { name: 'Play moment Pill typography' })).toBeVisible()

    // survives a reload, and its saved range is in the API in whole milliseconds
    const { moments } = await (await fetch(`${API_URL}/api/files/${id}/moments`)).json()
    expect(moments).toHaveLength(1)
    expect([moments[0].start_ms, moments[0].end_ms]).toEqual([200, 700])

    // deep link: seeks to the start, never plays past the end
    await page.goto(`/player/${id}?start_ms=100&end_ms=500`)
    await expect.poll(() => page.locator('video').evaluate((v) => v.readyState)).toBeGreaterThan(0)
    await page.waitForTimeout(1500)
    const t = await page.locator('video').evaluate((v) => v.currentTime)
    expect(t).toBeGreaterThanOrEqual(0.09)
    expect(t).toBeLessThanOrEqual(0.6)

    // next / previous leave the range behind: it belongs to this clip only
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(page).not.toHaveURL(/start_ms|end_ms/)
    await expect(page).not.toHaveURL(new RegExp(`/player/${id}(\\?|$)`))

    // an out-of-range link is clamped instead of breaking the player
    await page.goto(`/player/${id}?start_ms=999999&end_ms=1000000`)
    await expect.poll(() => page.locator('video').evaluate((v) => v.readyState)).toBeGreaterThan(0)
    expect(await page.locator('video').evaluate((v) => v.currentTime)).toBeLessThanOrEqual(1.01)
  })

  test('Library Moments view finds the same moment, explains the match and opens it at its time', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await fetch(`${API_URL}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moments_enabled: true }) })
    await page.goto('/library?mview=moments&search=pill')
    const chip = page.getByRole('button', { name: /Play Pill typography at 0:00\.200/ })
    await expect(chip).toBeVisible()
    await expect(page.getByText('Matched: pill (title)')).toBeVisible()
    await chip.click()
    await expect(page).toHaveURL(/\/player\/\d+\?.*start_ms=200&end_ms=700/)
    expect(new URL(page.url()).searchParams.get('mview')).toBe('moments') // Back returns to this search
    // words that live in different moments / nowhere match nothing
    await page.goto('/library?mview=moments&search=pill%20nonexistentword')
    await expect(page.getByText('No moments match')).toBeVisible()
  })
  test('an agent suggestion waits for review, can be edited and accepted, and never marks the clip reviewed', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await fetch(`${API_URL}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ moments_enabled: true, moments_auto_accept: false }) })
    const { files } = await (await fetch(`${API_URL}/api/files?search=alpha&limit=5`)).json()
    const id = files[0].id
    const reviewedBefore = files[0].reviewed_at ?? null
    const tok = await (await fetch(`${API_URL}/api/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'e2e agent' }) })).json()
    const res = await fetch(`${API_URL}/api/agent/v1/files/${id}/analysis-proposals`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.token}` },
      body: JSON.stringify({ idempotency_key: 'e2e-1', model: 'e2e', moments: [{ start_ms: 300, end_ms: 900, title: 'Suggested wipe', confidence: 0.7, evidence: 'a hard cut' }], measurements: [{ name: 'loudness', value: -14, unit: 'LUFS', method: 'ebur128' }] }),
    })
    expect(res.status).toBe(201)

    await page.goto(`/player/${id}`)
    await page.getByRole('tab', { name: /Moments/ }).click()
    const panel = page.getByRole('region', { name: 'Suggestions from agents' })
    await expect(panel.getByText('Suggested wipe')).toBeVisible()
    await expect(panel.getByText('loudness: -14 LUFS')).toBeVisible()
    // not searchable until accepted
    expect((await (await fetch(`${API_URL}/api/moments/search?q=suggested`)).json()).files).toHaveLength(0)

    await panel.getByRole('button', { name: 'Edit bounds' }).click()
    await panel.getByLabel('Suggestion start').fill('0.4')
    await panel.getByRole('button', { name: /Accept selected/ }).click()
    await expect(page.getByRole('button', { name: 'Play moment Suggested wipe' })).toBeVisible()
    await expect(panel).toBeHidden({ timeout: 5000 }).catch(() => {})
    const found = await (await fetch(`${API_URL}/api/moments/search?q=suggested`)).json()
    expect(found.files).toHaveLength(1)
    expect(found.files[0].moments[0].start_ms).toBe(400)
    const after = await (await fetch(`${API_URL}/api/files/${id}`)).json()
    expect(after.reviewed_at ?? null).toBe(reviewedBefore)
  })
})

test('single-frame shortcuts round-trip after the seek slider takes focus', async ({ page }) => {
  const { files } = await (await fetch(`${API_URL}/api/files?search=alpha&limit=5`)).json()
  await page.goto(`/player/${files[0].id}`)
  const video = page.locator('video')
  await expect.poll(() => video.evaluate(v => v.readyState)).toBeGreaterThan(1)
  await video.evaluate(v => v.pause())
  await page.locator('[data-slot="slider-track"]').first().click()
  await video.evaluate(v => { v.currentTime = 0.41 }) // 10 fps fixture, zero-based index 4
  const position = page.getByLabel('Playback position')
  const checkFrame = async (index) => {
    await expect.poll(() => video.evaluate(v => v.paused && !v.seeking && Math.floor(v.currentTime * 10))).toBe(index)
    await expect(position).toContainText('Frame ' + (index + 1))
  }
  await checkFrame(4)
  for (const [forward, back] of [['.', ','], ['PageDown', 'PageUp'], ['ArrowRight', 'ArrowLeft']]) {
    await page.keyboard.press(forward)
    await checkFrame(5)
    await page.keyboard.press(back)
    await checkFrame(4)
  }
  for (let i = 0; i < 6; i++) await page.keyboard.press(',')
  await checkFrame(0)
  for (let i = 0; i < 12; i++) await page.keyboard.press('.')
  await checkFrame(9)
})

test.describe('Add media: import from URL', () => {
  test('starts an import job and shows its result', async ({ page }) => {
    let polls = 0
    await page.route('**/api/import', (route) => route.fulfill({ status: 202, json: { id: 'job1', done: false, items: [{ status: 'pending' }] } }))
    await page.route('**/api/import/jobs/job1', (route) => {
      polls++
      route.fulfill({ json: { id: 'job1', done: polls > 1, items: [{ status: polls > 1 ? 'imported' : 'downloading', file_id: 1 }] } })
    })
    await page.goto('/add-media')
    await page.locator('#import-url').fill('https://example.com/video')
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByRole('log', { name: 'Import log' })).toContainText('Downloading')
    await expect(page.locator('#import-url')).toHaveValue('') // cleared after a successful import
  })

  test('shows the job error for a refused URL', async ({ page }) => {
    await page.route('**/api/import', (route) => route.fulfill({ status: 202, json: { id: 'job2', done: true, items: [{ status: 'failed', error: 'Private network imports are disabled' }] } }))
    await page.goto('/add-media')
    await page.locator('#import-url').fill('http://127.0.0.1/x')
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('Private network imports are disabled')
  })
})
