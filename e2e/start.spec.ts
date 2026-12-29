import { type Page } from '@playwright/test'
import { expect, test, testFile } from './fixtures'

const HELP = 'Web Files needs JavaScript and a recent version of Edge, Chrome, Firefox or Safari.'

const saysWhatIsNeeded = async (page: Page) => {
  await page.goto('./')
  await expect(page.getByText(HELP)).toBeVisible()
}

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false })
  test('says what is needed', async ({ page }) => saysWhatIsNeeded(page))
})

test('says what is needed when the script can’t be read', async ({ page, problems }) => {
  await page.route('**/assets/*.js', (route) => route.fulfill({ contentType: 'text/javascript', body: 'const = 1' }))
  await saysWhatIsNeeded(page)
  // The error itself is expected here.
  expect(problems.splice(0)).toHaveLength(1)
})

test('says what is needed when a function is missing at the start', async ({ page, problems }) => {
  await page.addInitScript(() => Object.assign(Array.prototype, { at: undefined }))
  await saysWhatIsNeeded(page)
  // The error itself is expected here.
  expect(problems.splice(0)).toHaveLength(1)
})

test('starts without that text', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByRole('button', { name: 'Open files', exact: true })).toBeVisible()
  await expect(page.getByText(HELP)).toHaveCount(0)
})

const card = (page: Page, name: string) => page.getByRole('main').getByRole('button', { name })

test('a file and a copy of a folder can be opened from the middle of the page', async ({ page }) => {
  await page.goto('./')
  await expect(card(page, 'Open files')).toContainText('Works on a copy')
  await expect(card(page, 'View folder')).toContainText('Works on a copy')
  const folderChooser = page.waitForEvent('filechooser')
  await card(page, 'View folder').press('Enter')
  expect((await folderChooser).isMultiple()).toBe(true)

  const chooser = page.waitForEvent('filechooser')
  await card(page, 'Open files').click()
  await (await chooser).setFiles(testFile('a.txt', 'text'))
  await expect(page.getByRole('textbox', { name: 'Contents of a.txt' })).toBeVisible()
})

test('a folder can be added from the middle of the page, and comes first the next time', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chrome and Edge can add a folder')
  await page.addInitScript(() => {
    const showDirectoryPicker = async () =>
      (await navigator.storage.getDirectory()).getDirectoryHandle('disk', { create: true })
    Object.assign(window, { showDirectoryPicker })
  })
  await page.goto('./')
  const work = card(page, 'Work in a folder or USB drive')
  await expect(work).toContainText('Changes the real files')
  await work.click()
  await expect(page.locator('#folder-title')).toHaveText('disk')

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Continue in' })).toBeVisible()
  const first = page.getByRole('main').getByRole('button').first()
  await expect(first).toContainText('disk')
  await first.click()
  await expect(page.locator('#folder-title')).toHaveText('disk')
})

test('explains why a folder can’t be added, without a button', async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, 'showDirectoryPicker'))
  await page.goto('./')
  await expect(page.getByText('This browser can’t work directly in a folder.')).toBeVisible()
  await expect(card(page, 'Work in a folder or USB drive')).toHaveCount(0)
})

test('the start screen fits at 320 pixels in every language', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto('./')
  for (const language of ['en', 'nl', 'fr', 'de']) {
    await page.getByRole('combobox').selectOption(language)
    for (const item of await page.getByRole('main').getByRole('listitem').all()) {
      const { x, width } = (await item.boundingBox())!
      expect(x, language).toBeGreaterThanOrEqual(0)
      expect(x + width, language).toBeLessThanOrEqual(320)
      expect(await item.evaluate((element) => element.scrollWidth - element.clientWidth), language).toBe(0)
    }
    const isWide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
    expect(isWide, language).toBe(false)
  }
})
