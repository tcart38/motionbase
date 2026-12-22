import { test, expect } from '@playwright/test'

// A large library: cards skip layout and paint off-screen (content-visibility) yet stay in the DOM.
// Tag counts differ so card heights differ: a saved pixel offset would land on another row.
const files = Array.from({ length: 600 }, (_, i) => ({
  id: i + 1, filename: `item-${i + 1}.mp4`, file_type: 'video', duration: 5,
  tags: Array.from({ length: i % 7 === 0 ? 3 : 0 }, (_, t) => ({ id: t + 1, name: `a rather long tag name ${t}` })),
}))

async function mockLibrary(page) {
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
  await page.route(/\/api\/files\/\d+$/, (r) => r.fulfill({ json: files[Number(r.request().url().split('/').pop()) - 1] }))
}

const card = (page, n) => page.locator(`article[aria-label="item-${n}.mp4"]`)
const scroller = (page) => page.locator('#main-content div.overflow-y-auto').first()
const topOf = async (page, n) => (await card(page, n).boundingBox()).y

async function wheelTo(page, n) {
  await expect(card(page, 1)).toBeAttached()
  await expect(async () => {
    await page.mouse.move(700, 500)
    await page.mouse.wheel(0, 2500)
    await expect(card(page, n)).toBeAttached({ timeout: 300 })
  }).toPass({ intervals: [150], timeout: 40_000 })
}

// Scrolls several pages deep, leaves item-`n` part way down the screen and opens it.
async function openDeepCard(page, n = 333) {
  await wheelTo(page, n)
  await card(page, n).evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.waitForTimeout(300)
  const y = await topOf(page, n)
  await page.getByRole('link', { name: `Open item-${n}.mp4` }).click({ position: { x: 20, y: 60 } })
  await expect(page).toHaveURL(new RegExp(`/player/${n}`))
  return y
}

async function expectBack(page, n, y) {
  await expect(card(page, n)).toBeAttached({ timeout: 10_000 })
  await page.waitForTimeout(500)
  expect(Math.abs((await topOf(page, n)) - y)).toBeLessThan(20)
}

const ways = {
  'the browser Back button': (page) => page.goBack(),
  'the Back to library button': (page) => page.getByRole('button', { name: 'Back to library' }).click(),
}

for (const [name, back] of Object.entries(ways)) {
  test(`returning with ${name} shows the same card in the same place`, async ({ page }) => {
    test.setTimeout(60_000)
    await mockLibrary(page)
    await page.goto('/library')
    const y = await openDeepCard(page)
    await back(page)
    await expectBack(page, 333, y)
  })
}

test('returning after the cached pages are gone loads them again and restores the card', async ({ page }) => {
  test.setTimeout(60_000)
  await mockLibrary(page)
  await page.goto('/library')
  const y = await openDeepCard(page)
  await page.reload() // empties the query cache, as five minutes on the player does
  await page.getByRole('button', { name: 'Back to library' }).click()
  await expectBack(page, 333, y)
})

test('a position saved in one view is not applied to another', async ({ page }) => {
  test.setTimeout(60_000)
  await mockLibrary(page)
  await page.goto('/library')
  await openDeepCard(page)
  await page.goto('/library?favorites=1')
  await expect(card(page, 1)).toBeAttached()
  await page.waitForTimeout(500)
  expect(await scroller(page).evaluate((el) => el.scrollTop)).toBe(0)
})

test('returning to the Moments view restores the clip, including later pages', async ({ page }) => {
  test.setTimeout(60_000)
  await mockLibrary(page)
  await page.route(/\/api\/settings$/, (r) => r.fulfill({ json: { moments_enabled: 'true' } }))
  await page.route(/\/api\/moments\/search/, (r) => {
    const start = Number(new URL(r.request().url()).searchParams.get('cursor') || 0)
    return r.fulfill({
      json: {
        total_files: 60, total_moments: 60, next_cursor: start + 20 < 60 ? String(start + 20) : null,
        files: files.slice(start, start + 20).map((f) => ({ file_id: f.id, filename: f.filename, match_count: 1, moments: [] })),
      },
    })
  })
  await page.goto('/library?mview=moments&search=x')
  const clip = page.getByRole('button', { name: 'item-33.mp4' })
  await page.getByRole('button', { name: 'Show more clips' }).click()
  await clip.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const y = (await clip.boundingBox()).y
  await clip.click()
  await expect(page).toHaveURL(/\/player\/33/)
  await page.reload()
  await page.getByRole('button', { name: 'Back to library' }).click()
  await expect(clip).toBeAttached()
  await page.waitForTimeout(500)
  expect(Math.abs((await clip.boundingBox()).y - y)).toBeLessThan(20)
})


test('a 600-item Library scrolls to the end and its cards use content-visibility', async ({ page }) => {
  test.setTimeout(60_000)
  await mockLibrary(page)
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
