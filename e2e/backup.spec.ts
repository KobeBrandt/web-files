import type { Page } from '@playwright/test'
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js'
import { expect, openFiles, test, testFile } from './fixtures'

test.use({ answersBackup: false })

async function edit(page: Page, name: string, content: string) {
  await openFiles(page, testFile(name, 'old'))
  await page.locator('.editor .cm-content').fill(content)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
}

const question = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name })

/** Everything of the app in the browser, as text. `web-files` is the list of added folders. The offline copy of the site itself stays. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const found: string[] = Object.entries(localStorage).flat()
    const visit = async (folder: FileSystemDirectoryHandle) => {
      for await (const child of folder.values()) {
        found.push(child.name)
        if (child.kind === 'directory') await visit(child as FileSystemDirectoryHandle)
        else found.push(await (await (child as FileSystemFileHandle).getFile()).text())
      }
    }
    // A file can go away while this reads it.
    await visit(await navigator.storage.getDirectory()).catch(() => found.push('busy'))
    return [...found, ...(await indexedDB.databases()).map(({ name }) => name!)]
  })

/** Firefox can take seconds for one step in its private storage when the PC is busy. */
const STORAGE_TIMEOUT = 20_000

/** The contents are written first, and only count once the name is there too. */
async function expectKept(page: Page, name: string, content: string) {
  await expect
    .poll(
      async () => {
        const found = await stored(page)
        return found.includes(content) && found.some((text) => text.startsWith(`{"name":"${name}"`))
      },
      { timeout: STORAGE_TIMEOUT },
    )
    .toBe(true)
}

/** Remembers what the page makes in the storage, also when that is gone a moment later. */
async function recordMade(page: Page) {
  await page.addInitScript(() => {
    const made: string[] = []
    Object.assign(window, { made })
    const { getFileHandle, getDirectoryHandle } = FileSystemDirectoryHandle.prototype
    FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) {
      if (options?.create) made.push(name)
      return getFileHandle.call(this, name, options)
    }
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (name, options) {
      if (options?.create) made.push(name)
      return getDirectoryHandle.call(this, name, options)
    }
  })
  return () => page.evaluate(() => (window as unknown as { made: string[] }).made)
}

test('edited files of every tab come back after a crash', async ({ context, browserName }) => {
  // It loads the site three times.
  test.slow()
  const first = await context.newPage()
  await first.goto('./')
  await edit(first, 'answers.txt', 'my answers')
  await expect(question(first, 'Is this your own PC?')).toBeVisible()
  expect(await stored(first)).toEqual(['web-files'])
  await first.getByRole('button', { name: 'Yes, keep a backup in this browser' }).click()
  await expectKept(first, 'answers.txt', 'my answers')
  const second = await context.newPage()
  await second.goto('./')
  await edit(second, 'notes.txt', 'my notes')
  await expectKept(second, 'notes.txt', 'my notes')

  if (browserName === 'chromium') {
    // The address answers before the tab is really gone.
    const crash = first.waitForEvent('crash')
    await first.goto('chrome://crash').catch(() => {})
    await crash
  }
  await first.close()
  await second.close()

  // Opened after that, because tabs of one site can share a process.
  const page = await context.newPage()
  await page.goto('./')
  // The browser can keep a crashed tab for some seconds. Then its files come in a second question.
  const offered: string[] = []
  await expect(async () => {
    const dialog = question(page, /^Bring back/)
    if (await dialog.isVisible()) {
      offered.push(await dialog.innerText())
      await dialog.getByRole('button', { name: 'Bring back' }).click()
    }
    expect(offered.join()).toMatch(/answers\.txt/)
    expect(offered.join()).toMatch(/notes\.txt/)
  }).toPass({ timeout: 20_000 })
  await page.locator('[data-entry]').filter({ hasText: 'answers.txt' }).click()
  await expect(page.locator('.editor .cm-content')).toHaveContents('my answers')
  expect(await stored(page)).toContain('my answers')
})

test('Delete leaves nothing of the file behind', async ({ page, context }) => {
  // It loads the site twice.
  test.slow()
  const tab = await context.newPage()
  await tab.goto('./')
  await edit(tab, 'answers.txt', 'my answers')
  await tab.getByRole('button', { name: 'Yes, keep a backup in this browser' }).click()
  await expectKept(tab, 'answers.txt', 'my answers')
  await tab.close()
  await page.goto('./')
  await question(page, 'Bring back 1 edited file?').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => stored(page), { timeout: STORAGE_TIMEOUT }).toEqual(['web-files-backup', 'yes', 'web-files'])
})

test('what comes out of a zip with a password is not kept, and the app says so', async ({ page, context }) => {
  const writer = new ZipWriter(new BlobWriter(), { password: 'hunter2' })
  await writer.add('grades.txt', new TextReader('secret grades'))
  const zip = Buffer.from(await (await writer.close()).arrayBuffer())
  const made = await recordMade(page)
  await page.goto('./')
  await edit(page, 'answers.txt', 'my answers')
  await page.getByRole('button', { name: 'Yes, keep a backup in this browser' }).click()
  await expectKept(page, 'answers.txt', 'my answers')
  const before = await made()
  // Two folders, the contents, and the name with the date.
  expect(before).toHaveLength(4)

  await openFiles(page, testFile('locked.zip', zip))
  await page.getByRole('button', { name: 'Extract all' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Opened files' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Extract to Opened files' }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('hunter2')
  await page.getByRole('dialog').getByRole('button', { name: 'Unlock' }).click()
  const warning = page.getByText(/There is no backup of grades\.txt, .*password/)
  await expect(warning).toBeVisible()

  await page.getByRole('navigation', { name: 'Path' }).getByRole('button', { name: 'Opened files' }).click()
  await page.locator('[data-entry]').filter({ hasText: /locked(?!\.zip)/ }).click()
  await page.locator('[data-entry]').filter({ hasText: 'grades.txt' }).click()
  await page.locator('.editor .cm-content').fill('secret grades, edited')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Saved grades.txt in the working copy.')).toBeVisible()
  await expect(warning).toBeVisible()
  const kept = await stored(page)
  expect(kept).toContain('my answers')
  expect(kept.join('\n')).not.toMatch(/grades|secret|hunter2/)
  expect(await made()).toEqual(before)

  await page.close()
  const next = await context.newPage()
  await next.goto('./')
  const dialog = question(next, 'Bring back 1 edited file?')
  await expect(dialog).toContainText('answers.txt')
  await expect(dialog).not.toContainText('grades')
})

test('the question also comes when the browser is slow with its storage', async ({ page }) => {
  await page.addInitScript(() => {
    const { getDirectory } = StorageManager.prototype
    StorageManager.prototype.getDirectory = async function () {
      await new Promise((resolve) => setTimeout(resolve, 4000))
      return getDirectory.call(this)
    }
  })
  await page.goto('./')
  await edit(page, 'answers.txt', 'my answers')
  await expect(page.getByText('Saved answers.txt in the working copy.')).toBeVisible()
  await expect(question(page, 'Is this your own PC?')).toBeVisible({ timeout: 10_000 })
})

test('on a shared PC nothing of a file is kept', async ({ page }) => {
  const made = await recordMade(page)
  await page.goto('./')
  await edit(page, 'answers.txt', 'my answers')
  await page.getByRole('button', { name: 'No, shared PC' }).click()
  await page.locator('.editor .cm-content').fill('more')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Saved answers.txt in the working copy.')).toBeVisible()
  expect(await stored(page)).toEqual(['web-files-backup', 'no', 'web-files'])
  // Not for a moment either.
  expect(await made()).toEqual([])
})

test('"Clear everything" leaves no names or contents', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('combobox').selectOption('nl')
  await page.getByRole('combobox').selectOption('en')
  await edit(page, 'answers.txt', 'my answers')
  await page.getByRole('button', { name: 'Yes, keep a backup in this browser' }).click()
  await expectKept(page, 'answers.txt', 'my answers')
  await page.getByRole('button', { name: 'Clear everything' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('answers.txt')
  await dialog.getByRole('button', { name: 'Clear everything' }).click()
  await expect(page.getByText('Everything is cleared.')).toBeVisible()
  expect(await stored(page)).toEqual([])
  await page.reload()
  await expect(page.getByText('Open a file, a zip or a folder')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})
