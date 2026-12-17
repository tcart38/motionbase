import { test, expect } from '@playwright/test'

// A large library: cards skip layout and paint off-screen (content-visibility) yet stay in the DOM.
const files = Array.from({ length: 600 }, (_, i) => ({
  id: i + 1, filename: `item-${i + 1}.mp4`, file_type: 'video', duration: 5, tags: [],
}))

test('a 600-item Library scrolls to the end and its cards use content-visibility', async ({ page }) => {
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.route(/\/api\/files\?.*keyset=1/, (r) => {
    const q = new URL(r.request().url()).searchParams
    const start = Number(q.get('cursor') || 0)
    const limit = Number(q.get('limit'))
    return r.fulfill({
      json: {
        files: files.slice(start, start + limit),
        ...(q.get('cursor') ? {} : { total: files.length }),
        next_cursor: start + limit < files.length ? String(start + limit) : null,
        limit,
      },
    })
  })
  await page.goto('/library')
  const last = page.locator('article[aria-label="item-600.mp4"]')
  await expect(page.locator('article[aria-label="item-1.mp4"]')).toBeAttached()
  await expect(async () => {
    await page.mouse.move(700, 500)
    await page.mouse.wheel(0, 2500)
    await expect(last).toBeAttached({ timeout: 300 })
  }).toPass({ intervals: [150], timeout: 40_000 })
  await expect(page.locator('article')).toHaveCount(600)
  const wrapper = page.locator('article[aria-label="item-1.mp4"]').locator('xpath=..')
  await expect(wrapper).toHaveCSS('content-visibility', 'auto')
})
