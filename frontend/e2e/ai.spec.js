import http from 'node:http'
import { test, expect } from '@playwright/test'
import { API_URL } from '../playwright.config.js'

// A stand-in for a local AI server (OpenAI format). Nothing leaves this machine.
let ai, address, category
const api = async (path, method = 'GET', body) => {
  const r = await fetch(API_URL + '/api' + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  const data = await r.json()
  expect(r.ok, data.error).toBeTruthy()
  return data
}
const find = async (search) => (await api('/files?search=' + search)).files[0]
const names = (file) => file.tags.map((t) => t.name)

test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1400, height: 900 } })

test.beforeAll(async () => {
  category = (await api('/categories')).find((c) => c.name === 'Technique').id
  ai = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'fake-vision' }] }))
      const answer = body.includes('single colour') ? { color: 'red' } : {
        title: 'Colour Bars Loop', evidence: '0:00 bars are visible and move until the end.',
        ai_description: 'Synthetic colour bars move slowly across the frame while a counter runs in the corner.', moments: [],
        tags: [{ category_id: category, name: 'Tag number 1', confidence: 0.95, evidence: '0:00' }, { category_id: category, name: 'Prism', confidence: 0.9, evidence: '0:01 split colours' }],
      }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
    })
  })
  await new Promise((r) => ai.listen(0, '127.0.0.1', r))
  address = `http://127.0.0.1:${ai.address().port}`
})
test.afterAll(async () => {
  await api('/ai/config', 'PUT', { engine: 'off' })
  ai.close()
})

test('a local AI server is set up and tested in Settings', async ({ page }) => {
  await page.goto('/settings?tab=ai')
  await page.getByRole('radio', { name: /API key or your own AI server/ }).click()
  await page.getByLabel('AI service').selectOption('local')
  await page.getByLabel('Server address').fill(address)
  await page.getByLabel('Model', { exact: true }).fill('fake-vision')
  await page.locator('form').filter({ hasText: 'AI service' }).getByRole('button', { name: 'Save' }).click()
  await page.getByRole('button', { name: 'Test connection' }).click()
  await expect(page.getByText(/The model answers and can see pictures/)).toBeVisible()
  await page.getByRole('button', { name: 'List models' }).click()
  await expect(page.getByText('1 models found.', { exact: false })).toBeVisible()
})

test('tag one video, accept its suggestions with E, take that back with Z, then undo the tagging', async ({ page }) => {
  const before = await find('bravo')
  await page.goto('/player/' + before.id)
  await page.getByRole('button', { name: 'Tag with AI' }).click()
  await expect(page.getByRole('region', { name: 'Suggested by AI' }).getByText('Prism')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Colour Bars Loop.mp4' })).toBeVisible()
  expect(names(await find('Colour'))).toContain('Tag number 1')

  await page.goto('/review')
  await page.getByRole('list', { name: 'Files to review' }).getByRole('button', { name: /Colour Bars Loop.*AI suggests tags/ }).click()
  await expect(page.getByRole('region', { name: 'Suggested by AI' }).getByRole('checkbox')).toBeChecked()
  await page.keyboard.press('e')
  await expect(page.getByText('Suggestions accepted')).toBeVisible()
  const accepted = await find('Colour')
  expect(names(accepted)).toEqual(expect.arrayContaining(['Tag number 1', 'Prism']))
  expect(accepted.reviewed_at).toBeTruthy()

  await page.keyboard.press('z')
  await expect.poll(async () => names(await find('Colour'))).not.toContain('Prism')
  expect((await find('Colour')).reviewed_at).toBeNull()

  await page.getByRole('tab', { name: 'Tagged', exact: true }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).last().click()
  await expect(page.getByRole('alertdialog')).toContainText('1 file name changed back')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Undo' }).click()
  await expect.poll(async () => (await find('bravo'))?.filename).toBe('bravo-clip.mp4')

  await page.goto('/player/' + before.id)
  await page.getByRole('tab', { name: 'Info' }).click()
  const accept = page.getByRole('list', { name: 'File history' }).getByRole('listitem').filter({ hasText: 'Accepted AI tags' })
  await expect(accept).toHaveCount(1)
  await expect(accept).toContainText('You')
  await expect(accept).toContainText('Prism')
  await expect(page.getByText(/no account|catalog review|Reviewed by AI/)).toHaveCount(0)
})

test('a worker is signed in and switched to Claude from Settings', async ({ page }) => {
  const { token } = await api('/tokens', 'POST', { name: 'e2e worker', catalog_only: true })
  let state = { signed_in: { codex: true, claude: false }, login: null }
  const commands = []
  const beat = async () => {
    const r = await fetch(API_URL + '/api/agent/v1/catalog/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ owner: 'box', service: true, runner: 'codex', model: 'gpt-x', effort: 'high', ...state }) })
    const reply = await r.json()
    if (reply.command) commands.push(reply.command)
    return reply
  }
  await beat()
  await api('/ai/config', 'PUT', { engine: 'worker' })
  await page.goto('/settings?tab=ai')
  await expect(page.getByRole('radio', { name: /^Codex/ })).toBeChecked()

  await page.getByRole('button', { name: 'Sign in to Codex again' }).click()
  state.login = { ai: 'codex', state: 'waiting', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' }
  await beat(); await beat()
  await expect(page.getByLabel('Sign-in code')).toHaveText('ABCD-12345')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByLabel('Sign-in code')).toHaveCount(0)
  state.login = null
  await beat()

  await page.getByRole('button', { name: 'Sign in to Claude' }).click()
  state.login = { ai: 'claude', state: 'waiting', url: 'https://claude.ai/oauth/authorize?x=1' }
  await beat(); await beat()
  await expect(page.locator('a[href="https://claude.ai/oauth/authorize?x=1"]')).toBeVisible()
  await page.getByLabel('Paste the code it gives you.').fill('abc#def')
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText('Checking the code…')).toBeVisible()
  await beat()
  expect(commands).toEqual([{ type: 'sign-in', ai: 'codex' }, { type: 'cancel' }, { type: 'sign-in', ai: 'claude' }, { type: 'code', code: 'abc#def' }])
  state = { signed_in: { codex: true, claude: true }, login: { ai: 'claude', state: 'done' } }
  await beat()
  await expect(page.getByRole('button', { name: 'Sign in to Claude again' })).toBeVisible()
  await page.getByRole('radio', { name: /^Claude/ }).click()
  await expect(page.getByRole('radio', { name: /^Claude/ })).toBeChecked()
  await expect(page.getByLabel('Claude model')).toBeVisible()
  expect((await beat()).runner).toBe('claude')
  await api('/ai/config', 'PUT', { engine: 'off' })
})

test('“Never tag” keeps AI away from a video until it is allowed again', async ({ page }) => {
  const { id } = await find('alpha')
  await page.goto('/player/' + id)
  await page.getByRole('button', { name: 'File actions' }).click()
  await page.getByRole('menuitem', { name: 'Never tag with AI' }).click()
  await expect(page.getByText('No AI', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Tag with AI' })).toHaveCount(0)
  await page.getByRole('button', { name: 'File actions' }).click()
  await page.getByRole('menuitem', { name: 'Allow AI to tag this' }).click()
  await expect(page.getByRole('button', { name: 'Tag with AI' })).toBeVisible()
})

test('the transcript shows what is said and jumps there', async ({ page }) => {
  const { id } = await find('alpha')
  await page.route(`**/api/files/${id}/transcript`, (r) => r.fulfill({ json: { status: 'ok', text: 'Hello there', segments: [{ start: 0, end: 0.4, text: 'Hello' }, { start: 0.5, end: 0.9, text: 'there' }] } }))
  await page.goto('/player/' + id)
  await page.getByRole('tab', { name: 'Transcript' }).click()
  await expect.poll(() => page.locator('video').evaluate((v) => v.readyState)).toBeGreaterThan(0)
  await page.locator('video').evaluate((v) => { v.pause(); v.loop = false })
  await page.getByRole('button', { name: /0:00 there/ }).click()
  await expect.poll(() => page.locator('video').evaluate((v) => v.currentTime)).toBeGreaterThanOrEqual(0.49)

  const row = page.getByTitle('Speech: Hello (0:00)')
  await expect(row).toBeVisible()
  await page.getByRole('button', { name: 'Layers' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Speech' }).click()
  await expect(row).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Layers' })).toBeVisible()
  await expect(row).toHaveCount(0)
})
