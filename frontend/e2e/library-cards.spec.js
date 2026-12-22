import { test, expect } from '@playwright/test'

// Every card is the same height, and rows the same distance apart, whatever a file carries.
const tags = (...names) => names.map((name, i) => ({ id: i + 1, name, category_name: 'Subject', source: i ? 'user' : 'agent' }))
const LONG = ['a very long descriptive tag name', 'another extremely long tag', 'golden hour cinematography', 'handheld', 'interview', 'city']
const kinds = [
  { tags: [] },
  { tags: tags('4k', 'sky') },
  { tags: tags(...LONG) },
  { tags: [], group_id: 1, group_size: 3, group_title: 'Group' },
  { tags: [], uploader: { display_name: 'Ada Lovelace' } },
  { tags: [], upload_source: 'scan' },
]
const files = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1, filename: `item-${i + 1}.mp4`, file_type: 'video', duration: 5,
  // The first two rows hold no group or uploader next to the rows that do.
  ...kinds[i < 10 ? i % 3 : i % kinds.length],
}))

for (const [name, viewport, grid] of [
  ['M', { width: 1280, height: 900 }, 2],
  ['XS', { width: 1280, height: 900 }, 0],
  ['XL', { width: 1440, height: 900 }, 4],
  ['phone', { width: 390, height: 800 }, 2],
]) {
  test(`library cards are all the same height (${name})`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.route(/\/api\/files\?.*keyset=1/, (r) => r.fulfill({ json: { files, total: files.length, next_cursor: null, limit: 60 } }))
    await page.goto(`/library?grid=${grid}`)
    const cards = page.locator('article')
    await expect(cards).toHaveCount(files.length)
    // Lay every card out, not just the ones on screen (content-visibility).
    await page.addStyleTag({ content: '* { content-visibility: visible !important }' })
    const boxes = await cards.evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect()
      const row = el.querySelector('[data-testid=card-tags]')
      const more = [...(row?.children ?? [])].filter((c) => c.offsetWidth)
      return {
        y: r.y, height: r.height,
        clipped: !!row && row.scrollWidth > row.clientWidth,
        shown: more.filter((c) => c.textContent && !/^\s*(AI|\+\d+)$/.test(c.textContent)).length,
        plus: Number(more.map((c) => c.textContent).find((t) => t.startsWith('+'))?.slice(1) ?? 0),
      }
    }))
    expect(new Set(boxes.map((b) => Math.round(b.height))).size).toBe(1)
    const tops = [...new Set(boxes.map((b) => Math.round(b.y)))]
    const pitch = tops.slice(1).map((y, i) => y - tops[i])
    expect(Math.max(...pitch) - Math.min(...pitch)).toBeLessThanOrEqual(1) // subpixel rounding
    // Badges are never cut off, and "+N" accounts for exactly the tags not shown.
    boxes.forEach((b, i) => {
      expect(b.clipped).toBe(false)
      expect(b.shown + b.plus).toBe(files[i].tags.length)
    })
  })
}
