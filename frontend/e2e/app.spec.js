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
    // The Library only lists reviewed files; the filter bar shows every category regardless.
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
    await page.goto('/inbox')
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
