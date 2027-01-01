import { readFile } from 'node:fs/promises'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { expect, openFiles, test, testFile } from './fixtures'

const text = (page: Page) => page.locator('.editor .cm-content')
const button = (page: Page, name: string) => page.locator('.editor').getByRole('button', { name, exact: true })
const activeLine = (page: Page) => page.locator('.editor .cm-activeLineGutter')
const lines = (count: number) => Array.from({ length: count }, (_, line) => `line ${line + 1}`).join('\n')

test.beforeEach(({ page }) => page.goto('./'))

test('goes to a line with the keyboard', async ({ page }) => {
  await openFiles(page, testFile('server.log', lines(2000)))
  await text(page).focus()
  await page.keyboard.press('Control+g')
  const field = page.getByRole('spinbutton', { name: 'Line number (1 to 2,000)' })
  await expect(field).toBeFocused()
  await page.keyboard.type('2001')
  await page.keyboard.press('Enter')
  await expect(field).toBeFocused()
  await field.fill('1214')
  await page.keyboard.press('Enter')
  await expect(field).toHaveCount(0)
  await expect(text(page)).toBeFocused()
  await expect(activeLine(page)).toHaveText('1214')
  await expect(activeLine(page)).toBeInViewport()
  await page.keyboard.type('here: ')
  await expect(text(page)).toHaveContents(/line 1213\nhere: line 1214\n/)
  // Closes without going anywhere.
  await page.keyboard.press('Control+g')
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(text(page)).toBeFocused()
})

test('wraps lines or not, also in the next file', async ({ page }) => {
  const long = 'word '.repeat(500)
  await openFiles(page, testFile('a.txt', long), testFile('b.txt', long))
  const isWider = () => page.locator('.editor .cm-scroller').evaluate((part) => part.scrollWidth > part.clientWidth + 1)
  await page.getByRole('button', { name: 'a.txt', exact: true }).click()
  await expect(button(page, 'Wrap lines')).toHaveAttribute('aria-pressed', 'true')
  expect(await isWider()).toBe(false)
  await button(page, 'Wrap lines').press('Space')
  await expect.poll(isWider).toBe(true)
  await page.getByRole('button', { name: 'b.txt', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Contents of b.txt' })).toBeVisible()
  await expect(button(page, 'Wrap lines')).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(isWider).toBe(true)
})

test('Tab leaves the text in both directions, without changing it', async ({ page }) => {
  await openFiles(page, testFile('a.txt', 'text'))
  await text(page).focus()
  await page.keyboard.press('Tab')
  await expect(button(page, 'Find and replace')).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(text(page)).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(text(page)).not.toBeFocused()
  await expect(text(page)).toHaveContents('text')
})

test('Enter keeps the indent out, as in the file', async ({ page }) => {
  await openFiles(page, testFile('a.txt', '    text'))
  await text(page).press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('next')
  await expect(text(page)).toHaveContents('    text\nnext')
})

test('has no accessibility problems in light and dark', async ({ page }) => {
  await openFiles(page, testFile('a.txt', lines(300)))
  for (const colorScheme of ['light', 'dark'] as const) {
    // Otherwise the buttons fade to their new color, and the check sometimes measures one halfway.
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    for (const panel of ['Go to line', 'Find and replace']) {
      await button(page, panel).click()
      const { violations } = await new AxeBuilder({ page }).analyze()
      expect(violations.map(({ id }) => id)).toEqual([])
    }
  }
})

test('keeps the bytes of lines that were not changed', async ({ page }) => {
  await openFiles(page, testFile('mixed.txt', '\ufeffone\ntwo\r\nthree\n\tfour  \n'))
  await button(page, 'Go to line').click()
  await page.getByRole('spinbutton').fill('2')
  await page.keyboard.press('Enter')
  await page.keyboard.type('x')
  await button(page, 'Save').click()
  await expect(page.locator('.editor').getByText('Not saved yet')).toHaveCount(0)
  const download = page.waitForEvent('download')
  await page.locator('section').getByRole('button', { name: 'Download', exact: true }).click()
  expect(await readFile(await (await download).path(), 'utf8')).toBe('\ufeffone\nxtwo\nthree\n\tfour  \n')
})

const largeText = () => {
  const line = 'word '.repeat(200) + '\n'
  return line.repeat(Math.ceil((10 * 1024 * 1024) / line.length) + 1)
}

test('does not wrap the truncated view of a large file', async ({ page }) => {
  await openFiles(page, testFile('large.txt', largeText()))
  await expect(text(page)).toBeVisible()
  await expect(button(page, 'Wrap lines')).toHaveAttribute('aria-pressed', 'false')

  const scroller = page.locator('.editor .cm-scroller')
  await expect.poll(() => scroller.evaluate((part) => part.scrollWidth > part.clientWidth + 1)).toBe(true)
  const scroll = await scroller.evaluate(async (part) => {
    const heights = [part.scrollHeight]
    let furthest = 0
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
      part.scrollTop = (part.scrollHeight - part.clientHeight) * fraction
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      heights.push(part.scrollHeight)
      furthest = Math.max(furthest, part.scrollTop)
    }
    return { heights, furthest }
  })
  expect(scroll.furthest).toBeGreaterThan(0)
  expect(new Set(scroll.heights).size).toBe(1)
})

test('wraps a large file when asked, without changing other files', async ({ page }) => {
  await openFiles(page, testFile('large.txt', largeText()), testFile('small.txt', 'word '.repeat(500)))
  const open = async (name: string) => {
    await page.getByRole('button', { name, exact: true }).click()
    await expect(page.getByRole('textbox', { name: `Contents of ${name}` })).toBeVisible()
  }
  const wrap = button(page, 'Wrap lines')
  const isWider = () => page.locator('.editor .cm-scroller').evaluate((part) => part.scrollWidth > part.clientWidth + 1)
  await open('large.txt')
  await expect.poll(isWider).toBe(true)
  await wrap.press('Space')
  await expect(wrap).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(isWider).toBe(false)
  await wrap.press('Space')
  await expect(wrap).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(isWider).toBe(true)
  await open('small.txt')
  await expect(wrap).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(isWider).toBe(false)
  // And the other way around.
  await wrap.press('Space')
  await expect(wrap).toHaveAttribute('aria-pressed', 'false')
  await open('large.txt')
  await wrap.press('Space')
  await expect(wrap).toHaveAttribute('aria-pressed', 'true')
  await open('small.txt')
  await expect(wrap).toHaveAttribute('aria-pressed', 'false')
  await open('large.txt')
  await expect(wrap).toHaveAttribute('aria-pressed', 'false')
})

test('stops counting matches at a maximum', async ({ page }) => {
  await openFiles(page, testFile('a.txt', 'a a a a a a a a a a\n'.repeat(11_000)))
  await button(page, 'Find and replace').click()
  await page.getByLabel('Find', { exact: true }).fill('a')
  await expect(page.getByText('More than 100,000 matches')).toBeVisible()
})

test('a log of 10 MB opens within a second, and typing stays quick', async ({ page }) => {
  const line = '2026-12-26 10:15:00 INFO  The server answered request 214 in 12 ms\n'
  await openFiles(page, testFile('server.log', line.repeat(Math.floor((10 * 1024 * 1024) / line.length))))
  await expect(text(page)).toBeVisible()
  await page.getByRole('button', { name: 'Close file' }).click()
  // Timed in the page, because sending the file to the browser takes long too.
  const opened = await page.evaluate(async () => {
    const start = performance.now()
    document.querySelector<HTMLElement>('[data-entry]')!.click()
    while (!document.querySelector('.editor .area')?.shadowRoot?.querySelector('.cm-line')) {
      await new Promise((done) => setTimeout(done, 5))
    }
    await new Promise((painted) => requestAnimationFrame(() => setTimeout(painted)))
    return performance.now() - start
  })
  await button(page, 'Go to line').click()
  await page.getByRole('spinbutton').fill('80000')
  await page.keyboard.press('Enter')
  await page.evaluate(() => {
    const times: number[] = []
    Object.assign(window, { times })
    window.addEventListener('keydown', () => {
      const start = performance.now()
      requestAnimationFrame(() => setTimeout(() => times.push(performance.now() - start)))
    }, true)
  })
  await page.keyboard.type('The quick brown fox jumps over it', { delay: 60 })
  const times = await page.evaluate(() => (window as unknown as { times: number[] }).times.sort((a, b) => a - b))
  const median = times[Math.floor(times.length / 2)]!
  test.info().annotations.push({ type: 'speed', description: `opens in ${opened.toFixed()} ms, letter ${median.toFixed()} ms, slowest ${times.at(-1)!.toFixed()} ms` })
  expect(opened).toBeLessThan(1000)
  expect(median).toBeLessThan(50)
  await expect(text(page)).toHaveContents(/\nThe quick brown fox jumps over it2026/)
})
