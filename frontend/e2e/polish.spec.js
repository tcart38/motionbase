import { test, expect } from '@playwright/test'

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

for (const [route, request, recovered] of [
  ['inbox', /\/api\/files\?.*view=inbox/, 'Queue'],
  ['trash', /\/api\/files\?.*trash=1/, 'Trash is empty'],
  ['catalog', '**/api/catalog', 'New run'],
]) {
  test(`${route} retries a failed load`, async ({ page }) => {
    await page.route(request, (r) => r.fulfill({ status: 503, json: { error: 'Service unavailable' } }))
    await page.goto('/' + route)
    await expect(page.getByRole('alert')).toContainText('Service unavailable')
    await expect(page.getByText(/Inbox zero|Trash is empty|No matching videos/)).toHaveCount(0)
    await page.unroute(request)
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText(recovered, { exact: true }).first()).toBeVisible()
  })
}

test('Trash pages and both bulk actions cover the same 501 files', async ({ page }) => {
  const files = Array.from({ length: 501 }, (_, i) => ({ id: i + 1, filename: 'long-name-'.repeat(6) + i + '.mp4' }))
  await page.route(/\/api\/files\?.*trash=1/, (r) => {
    const n = Number(new URL(r.request().url()).searchParams.get('page'))
    return r.fulfill({ json: { files: files.slice((n - 1) * 200, n * 200), page: n, limit: 200, total: files.length } })
  })
  const restored = [], purged = []
  await page.route('**/api/files/trash', (r) => {
    const body = r.request().postDataJSON()
    if (!body.deleted) restored.push(...body.file_ids)
    return r.fulfill({ json: {} })
  })
  await page.route('**/api/files/purge', (r) => {
    const { file_ids } = r.request().postDataJSON()
    purged.push(...file_ids)
    return r.fulfill({ json: { purged: file_ids.length } })
  })
  await page.goto('/trash')
  const card = page.getByRole('main').getByRole('listitem').first()
  await expect(card.getByText(files[0].filename)).toBeInViewport({ ratio: 1 })
  for (const action of ['Restore', 'Delete']) {
    await expect(card.getByRole('button', { name: new RegExp(action) })).toBeInViewport({ ratio: 1 })
  }
  await page.getByText('Load more (200 of 501)').click()
  await expect(page.getByText(files[200].filename)).toBeAttached()
  await page.getByText('Restore all (501)').click()
  await expect.poll(() => restored).toEqual(files.map((f) => f.id))
  await page.getByText('Empty Trash (501)').click()
  await page.getByText('Delete forever', { exact: true }).click()
  await expect.poll(() => purged).toEqual(restored)
})

test('Inbox prefetches with the queue closed and labels single-choice tags', async ({ page }) => {
  const files = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, filename: 'image-' + i, file_type: 'image', tags: [] }))
  await page.route(/\/api\/files\?.*view=inbox/, (r) => r.fulfill({
    json: r.request().url().includes('cursor=more')
      ? { files: files.slice(6) } : { files: files.slice(0, 6), next_cursor: 'more', total: 7 },
  }))
  await page.route('**/api/categories', (r) => r.fulfill({ json: [{ id: 1, name: 'Mood', selection: 'single' }] }))
  await page.route('**/api/tags', (r) => r.fulfill({ json: [{ id: 1, category_id: 1, name: 'Happy' }] }))
  await page.goto('/inbox')
  await expect(page.getByText('AI suggestions')).toBeVisible()
  await expect(page.getByRole('group', { name: 'Mood' }).getByRole('button', { name: /Happy/, pressed: false })).toBeVisible()
  await page.getByLabel('Next file').click()
  await expect(page.getByText('2 of 7')).toBeVisible()
  await page.getByText('Queue', { exact: true }).click()
  await expect(page.getByRole('dialog').getByText('No tags yet').first()).toBeVisible()
  await page.getByRole('dialog').getByText('image-6').click()
  await expect(page.getByRole('heading', { name: 'image-6' })).toBeVisible()
})

test('touch Library filters and card actions lead to a readable Player', async ({ page }) => {
  await page.goto('/library')
  await page.getByText('Filters (0)').tap()
  await page.getByLabel('Favorites only').tap()
  await page.keyboard.press('Escape')
  await expect(page.getByText('Filters (1)')).toBeVisible()
  await page.goto('/library')
  const card = page.getByRole('article').first()
  await expect(card.getByText('New')).toHaveCount(0)
  await expect(card.getByLabel('Added in the last week')).toBeVisible()
  await expect(card.getByText('0:01')).toHaveCSS('font-size', '11px')
  await card.getByRole('button', { name: /Actions for/ }).tap()
  await expect(page.getByRole('menuitem', { name: 'Play here' })).toBeVisible()
  await page.keyboard.press('Escape')
  await card.getByRole('link').tap()
  const title = page.locator('h1')
  await expect(title).toHaveText(/\.mp4$/)
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(page.getByLabel('Move to Trash')).toHaveCount(0)
  await page.getByLabel('File actions').tap()
  await expect(page.getByRole('menuitem', { name: 'Download' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Move to Trash' })).toBeVisible()
  // Back comes before the title in DOM order, so keyboard focus matches the visual order.
  const backFirst = await page.evaluate(() => {
    const back = document.querySelector('[aria-label="Back to library"]')
    return !!(back.compareDocumentPosition(document.querySelector('h1')) & Node.DOCUMENT_POSITION_FOLLOWING)
  })
  expect(backFirst).toBe(true)
})

test('Trash keeps the loaded list when loading more fails', async ({ page }) => {
  const files = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, filename: `trashed-${i}.mp4` }))
  let fail = true
  await page.route(/\/api\/files\?.*trash=1/, (r) => {
    const n = Number(new URL(r.request().url()).searchParams.get('page'))
    if (n === 2 && fail) return r.fulfill({ status: 500, json: { error: 'boom' } })
    return r.fulfill({ json: { files: files.slice((n - 1) * 200, n * 200), page: n, limit: 200, total: files.length } })
  })
  await page.goto('/trash')
  await page.getByLabel('Select trashed-0.mp4').click()
  await page.getByText('Load more (200 of 250)').click()
  await expect(page.getByRole('alert').filter({ hasText: 'Could not load more' })).toBeVisible()
  await expect(page.getByText('trashed-0.mp4')).toBeVisible()
  await expect(page.getByText('Restore 1', { exact: true })).toBeVisible()
  fail = false
  await page.getByText('Retry (200 of 250)').click()
  await expect(page.getByText('trashed-249.mp4')).toBeAttached()
})

test('sidebar keeps counts clear and focuses the destination heading', async ({ page }) => {
  await page.route('**/api/folders', (r) => r.fulfill({ json: { folders: [{ id: 1, name: 'Clips', total_count: 123 }] } }))
  await page.goto('/library')
  await page.getByLabel('Open menu').click()
  const sidebar = page.getByRole('dialog')
  const count = sidebar.getByText('123')
  await expect(count).toBeVisible()
  const box = await count.boundingBox()
  expect(box.x + box.width).toBeLessThanOrEqual((await sidebar.getByLabel('Actions for Clips').boundingBox()).x)
  await sidebar.getByRole('link', { name: /Settings/ }).click()
  await expect(sidebar).toBeHidden()
  await expect(page.locator('h1')).toBeFocused()
})

test('Agent API tabs fit above the instructions', async ({ page }) => {
  await page.goto('/settings?tab=agent')
  await expect(page.getByRole('tab', { name: 'Agent API' })).toBeInViewport({ ratio: 1 })
  const prompt = page.getByRole('tab', { name: 'Prompt' })
  await prompt.click()
  const box = await prompt.boundingBox()
  expect(box.y + box.height).toBeLessThanOrEqual((await page.getByRole('tabpanel').last().boundingBox()).y)
})

test('palette keeps server-only matches and admin destinations', async ({ page }) => {
  await page.route(/\/api\/files\?.*search=Waterfall/, (r) => r.fulfill({ json: { files: [{ id: 1, filename: 'notes-match.mp4' }] } }))
  await page.goto('/library')
  await expect(page.locator('h1')).toBeVisible()
  await page.keyboard.press('Control+k')
  for (const name of [/Trash/, /AI Catalog/]) await expect(page.getByRole('option', { name })).toBeVisible()
  await page.getByPlaceholder('Type a command or search…').fill('Waterfall')
  await page.getByText('notes-match.mp4').click()
  await expect(page).toHaveURL(/player\/1/)
})

test('non-admin palette omits AI Catalog', async ({ page }) => {
  await page.route('**/api/auth/status', (r) => r.fulfill({ json: { enabled: true, user: { id: 1, display_name: 'Reviewer', role: 'user' } } }))
  await page.goto('/library')
  await expect(page.locator('h1')).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('option', { name: /Trash/ })).toBeVisible()
  await expect(page.getByRole('option', { name: /AI Catalog/ })).toHaveCount(0)
})

test.describe('keyboard shortcuts', () => {
  test.use({ viewport: { width: 1400, height: 900 }, hasTouch: false })

  test('g c opens the AI Catalog', async ({ page }) => {
    await page.goto('/library')
    await expect(page.getByRole('link', { name: 'Library' }).first()).toBeVisible()
    await page.keyboard.press('g')
    await page.keyboard.press('c')
    await expect(page).toHaveURL(/\/catalog$/)
  })

  test('Inbox keys work on the page but not while typing in Notes', async ({ page }) => {
    const files = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, filename: 'image-' + i, file_type: 'image', tags: [] }))
    await page.route(/\/api\/files\?.*view=inbox/, (r) => r.fulfill({ json: { files, total: 3 } }))
    await page.route(/\/api\/files\/\d+$/, (r) => r.request().method() === 'PATCH' ? r.fulfill({ json: files[1] }) : r.continue())
    await page.goto('/inbox')
    await expect(page.getByText('1 of 3')).toBeVisible()
    await page.keyboard.press('j')
    await expect(page.getByText('2 of 3')).toBeVisible()
    await page.getByRole('textbox', { name: 'Notes' }).click()
    await page.keyboard.type('jjj')
    await expect(page.getByRole('textbox', { name: 'Notes' })).toHaveValue('jjj')
    await expect(page.getByText('2 of 3')).toBeVisible()
  })

  test('holding j keeps stepping through the Inbox queue', async ({ page }) => {
    const files = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, filename: 'image-' + i, file_type: 'image', tags: [] }))
    await page.route(/\/api\/files\?.*view=inbox/, (r) => r.fulfill({ json: { files, total: 4 } }))
    await page.goto('/inbox')
    await expect(page.getByText('1 of 4')).toBeVisible()
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', repeat: true, bubbles: true })))
    }
    await expect(page.getByText('3 of 4')).toBeVisible()
  })
})

test('a video in the Trash plays without being restored', async ({ page, request }) => {
  const { files: [file] } = await (await request.get('/api/files?limit=1')).json()
  const trash = (deleted) => request.post('/api/files/trash', { data: { file_ids: [file.id], deleted } })
  expect((await trash(true)).ok()).toBe(true)
  try {
    await page.goto('/trash')
    const card = page.getByRole('main').getByRole('listitem').filter({ hasText: file.filename })
    await card.getByRole('button', { name: `Play ${file.filename}` }).click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.locator('video').evaluate((v) => v.readyState)).toBeGreaterThanOrEqual(2)
    await expect(dialog.getByRole('button', { name: 'Open page' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(card).toBeVisible()
    await expect(card.getByRole('checkbox')).not.toBeChecked()
  } finally {
    await trash(false)
  }
})
