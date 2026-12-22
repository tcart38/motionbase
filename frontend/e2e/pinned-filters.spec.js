import { test, expect } from '@playwright/test'

test.use({ viewport: { width: 1400, height: 900 } })

const names = ['Animation technique', 'Aspect Ratio', 'Audio synchronization', 'Brand', 'Camera movement', 'Visual style']
const categories = names.map((name, i) => ({ id: i + 1, name, selection: 'multi' }))
const tags = categories.map((c) => ({ id: c.id * 10, category_id: c.id, category_name: c.name, name: `${c.name} tag`, file_count: 1 }))

test.beforeEach(async ({ page }) => {
  await page.route('**/api/categories', (r) => r.fulfill({ json: categories }))
  await page.route('**/api/tags', (r) => r.fulfill({ json: tags }))
})

const bar = (page) => page.getByRole('group', { name: 'Filters' })
const more = (page) => page.getByRole('dialog', { name: 'More filters' })
const openMore = (page) => bar(page).getByRole('button', { name: 'More filters' }).click()
const expectBar = (page, labels) => expect.poll(() => bar(page).getByRole('button').allInnerTexts().then((t) => t.map((s) => s.trim())))
  .toEqual([...labels, 'More filters'])
const DEFAULT = [...names.slice(0, 4), 'Duration', 'Favorites']

test('shows a small default set; pin and unpin survive a reload', async ({ page }) => {
  await page.goto('/library')
  await expectBar(page, DEFAULT)

  await openMore(page)
  await more(page).getByRole('switch', { name: 'Always show Brand' }).click()
  await more(page).getByRole('switch', { name: 'Always show Visual style' }).click()
  await page.keyboard.press('Escape')
  const chosen = [...names.slice(0, 3), 'Visual style', 'Duration', 'Favorites']
  await expectBar(page, chosen)
  await page.reload()
  await expectBar(page, chosen)
})

test('an empty choice is respected, and bad or stale saved values are tolerated', async ({ page }) => {
  await page.goto('/library')
  await page.evaluate(() => localStorage.setItem('pinnedFilters', '[]'))
  await page.reload()
  await openMore(page) // categories have loaded once the dialog lists them
  await expect(more(page).getByRole('switch', { name: 'Always show Brand' })).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expectBar(page, [])

  await page.evaluate(() => localStorage.setItem('pinnedFilters', '{nope'))
  await page.reload()
  await expectBar(page, DEFAULT)

  await page.evaluate(() => localStorage.setItem('pinnedFilters', '[999, 6]'))
  await page.reload()
  await expectBar(page, ['Visual style'])
})

test('an unpinned filter can be used from More filters and stays in the bar while active', async ({ page }) => {
  await page.goto('/library')
  await openMore(page)
  await more(page).getByRole('button', { name: 'Camera movement' }).press('Enter') // keyboard
  await more(page).getByRole('checkbox', { name: /Camera movement tag/ }).click()
  await more(page).getByRole('checkbox', { name: 'AI-tagged' }).click()
  await expect(more(page).getByRole('switch', { name: 'Always show Camera movement' })).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expectBar(page, [...names.slice(0, 4), 'Camera movement\n1', 'Duration', 'Favorites', 'AI-tagged'])

  // Unticking the last tag keeps the popover open; closing it drops the unpinned button.
  await bar(page).getByRole('button', { name: 'Filter by Camera movement, 1 selected' }).click()
  const box = page.getByRole('checkbox', { name: /Camera movement tag/ })
  await box.click()
  await expect(box).not.toBeChecked()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Remove filter AI-tagged' }).click()
  await expectBar(page, DEFAULT)
})
