import { type Page } from '@playwright/test'
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js'
import { PDFDocument } from 'pdf-lib'
import { expect, openFiles, test, testFile } from './fixtures'

/** Letters as names, and one time, so the order is known. */
const files = (...names: string[]) => names.map((name) => testFile(name, 'text'))

const row = (page: Page, name: string) => page.locator('[data-entry]').filter({ hasText: name })

const press = async (page: Page, ...keys: string[]) => {
  for (const key of keys) await page.keyboard.press(key)
}

async function openList(page: Page, ...names: string[]) {
  await openFiles(page, ...files(...names))
  await page.getByRole('button', { name: 'Name', exact: true }).press('Enter')
  await row(page, names[0]!).focus()
}

const makePdf = async () => {
  const document = await PDFDocument.create()
  for (let page = 0; page < 3; page++) document.addPage([200, 200])
  return testFile('form.pdf', await document.save())
}

test.beforeEach(async ({ page }) => {
  await page.goto('./')
})

test('deletes files one by one with the keyboard', async ({ page }) => {
  await openList(page, 'a.txt', 'b.txt', 'c.txt')
  await press(page, 'Delete')
  await expect(row(page, 'b.txt')).toBeFocused()
  await press(page, 'ArrowDown', 'Delete')
  await expect(row(page, 'b.txt')).toBeFocused()
  await press(page, 'Delete')
  await expect(page.getByText('This folder is empty.')).toBeVisible()
  await expect(page.locator('.list')).toBeFocused()

  await page.locator('.toast').getByRole('button', { name: 'Undo' }).press('Enter')
  await expect(row(page, 'b.txt')).toBeFocused()
})

test('keeps focus on a file that is renamed', async ({ page }) => {
  await openList(page, 'a.txt', 'b.txt', 'c.txt')
  await press(page, 'F2')
  await page.getByRole('textbox', { name: 'New name' }).fill('z.txt')
  await press(page, 'Enter')
  await expect(row(page, 'z.txt')).toBeFocused()
  await press(page, 'F2')
  await page.getByRole('textbox', { name: 'New name' }).press('Escape')
  await expect(row(page, 'z.txt')).toBeFocused()

  await press(page, 'Enter')
  await page.getByRole('region', { name: /^z\.txt/ }).getByRole('button', { name: 'Rename' }).press('Enter')
  await page.getByRole('textbox', { name: 'New name' }).fill('y.txt')
  await press(page, 'Enter')
  // The file is still open, so the focus stays with it.
  const file = page.getByRole('region', { name: /^y\.txt/ })
  await expect(file.locator(':focus')).toHaveCount(1)
  await file.getByRole('button', { name: 'Close file' }).press('Enter')
  await expect(row(page, 'y.txt')).toBeFocused()
})

for (const width of [1366, 640]) {
  test(`goes back to the row of a closed file at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 600 })
    await openList(page, 'a.txt', 'b.txt', 'c.txt')
    await press(page, 'ArrowDown', 'Enter')
    await expect(page.getByRole('textbox', { name: 'Contents of b.txt' })).toBeVisible()
    if (width === 640) await expect(page.getByRole('heading', { name: /^b\.txt/ })).toBeFocused()
    await page.getByRole('button', { name: width === 640 ? 'Back to Opened files' : 'Close file' }).press('Enter')
    await expect(row(page, 'b.txt')).toBeFocused()
  })
}

test('keeps focus after moving, copying, extracting and clearing the selection', async ({ page }) => {
  await openList(page, 'a.txt', 'b.txt', 'c.txt')
  await page.getByRole('button', { name: 'New folder' }).press('Enter')
  await page.getByRole('textbox', { name: 'Name' }).fill('Folder')
  await press(page, 'Enter')
  await expect(page.getByText('Created Folder.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New folder' })).toBeFocused()

  await page.getByRole('checkbox', { name: 'Select b.txt' }).press('Space')
  await page.getByRole('button', { name: 'Clear selection' }).press('Enter')
  await expect(row(page, 'b.txt')).toBeFocused()

  const send = async (action: string, confirm: string) => {
    await page.getByRole('checkbox', { name: 'Select b.txt' }).press('Space')
    await page.getByRole('button', { name: action }).press('Enter')
    const dialog = page.getByRole('dialog')
    const place = dialog.getByRole('button', { name: 'Opened files' })
    if (await place.count()) await place.first().press('Enter')
    await dialog.getByRole('button', { name: 'Folder', exact: true }).press('Enter')
    await dialog.getByRole('button', { name: confirm }).press('Enter')
  }
  await send('Copy to', 'Copy to Folder')
  await expect(page.getByText('Copied b.txt to “Folder”.')).toBeVisible()
  await expect(row(page, 'b.txt')).toBeFocused()

  await page.getByRole('checkbox', { name: 'Select b.txt' }).press('Space')
  await page.getByRole('button', { name: 'Create zip' }).press('Enter')
  await page.getByRole('dialog').getByRole('textbox').press('Enter')
  await expect(page.getByText('Created b.zip.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create zip' })).toBeFocused()
  await page.getByRole('button', { name: 'Clear selection' }).press('Enter')
  // The new zip was selected.
  await expect(row(page, 'b.zip')).toBeFocused()

  await send('Move to', 'Move to Folder')
  await expect(page.getByText('Moved b.txt to “Folder”.')).toBeVisible()
  await expect(row(page, 'b.zip')).toBeFocused()

  await page.getByRole('checkbox', { name: 'Select b.zip' }).press('Space')
  await page.getByRole('button', { name: 'Extract' }).press('Enter')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Opened files' }).first().press('Enter')
  await dialog.getByRole('button', { name: 'Extract to Opened files' }).press('Enter')
  await expect(page.getByText('Extracted to “b”.')).toBeVisible()
  // A folder can't be extracted, so that button is gone.
  await expect(page.locator('[data-entry][title=b]')).toBeFocused()

  await row(page, 'b.zip').press('Enter')
  await expect(row(page, 'b.txt')).toBeFocused()
})

test('keeps focus after opening files and removing a location', async ({ page }) => {
  await openFiles(page, ...files('a.txt', 'b.txt'))
  await expect(page.getByRole('button', { name: 'Open files' }).first()).toBeFocused()
  await page.getByRole('button', { name: 'Remove Opened files from this list' }).press('Enter')
  await expect(page.getByRole('button', { name: 'Open files' }).first()).toBeFocused()
})

test('keeps focus after saving a text file', async ({ page }) => {
  await openFiles(page, ...files('a.txt'))
  await page.getByRole('textbox', { name: 'Contents of a.txt' }).fill('new')
  await page.getByRole('button', { name: 'Save', exact: true }).press('Enter')
  await expect(page.getByText('Saved a.txt in the working copy.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Find and replace' })).toBeFocused()
})

test('does not take focus back after a click on an empty place', async ({ page }) => {
  await openList(page, 'a.txt')
  await page.mouse.click(700, 650)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForTimeout(200)
  expect(await page.evaluate(() => document.activeElement?.matches('[data-entry]'))).toBe(false)
})

test('keeps focus in the PDF editor', async ({ page }) => {
  await openFiles(page, await makePdf())
  await page.getByRole('button', { name: 'Edit pages' }).press('Enter')
  const first = page.getByRole('button', { name: /^Page 1\b/ })
  await first.press('Enter')
  await page.getByRole('button', { name: 'Delete pages' }).press('Enter')
  await expect(page.getByRole('button', { name: /^Page 3/ })).toHaveCount(0)
  await expect(first).toBeFocused()

  await first.press('Enter')
  const add = page.getByRole('button', { name: 'Add text or signature' })
  await add.press('Enter')
  await expect(page.getByRole('button', { name: 'Add text' })).toBeFocused()

  await page.getByRole('button', { name: 'Add signature' }).press('Enter')
  const pad = (await page.locator('.pad canvas').boundingBox())!
  await page.mouse.move(pad.x + 20, pad.y + 20)
  await page.mouse.down()
  await page.mouse.move(pad.x + 80, pad.y + 40)
  await page.mouse.up()
  await page.getByRole('button', { name: 'Place on page' }).press('Enter')
  const signature = page.getByRole('button', { name: 'Signature', exact: true })
  await expect(signature).toBeFocused()
  const before = (await signature.boundingBox())!.x
  await press(page, 'ArrowLeft')
  expect((await signature.boundingBox())!.x).toBeLessThan(before)

  await page.getByRole('button', { name: 'Back to all pages' }).press('Enter')
  await expect(add).toBeFocused()
  await page.getByRole('button', { name: 'Save', exact: true }).press('Enter')
  await expect(page.getByText('Saved form.pdf in the working copy.')).toBeVisible()
  await expect(page.getByRole('heading', { name: /^form\.pdf/ })).toBeFocused()
})

test('keeps focus in the image editor', async ({ page }) => {
  const photo = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 60
    return canvas.toDataURL('image/png').split(',')[1]!
  })
  await openFiles(page, testFile('photo.png', Buffer.from(photo, 'base64')))
  for (const [tool, side] of [['Crop', 'Width'], ['Resize', 'Width']] as const) {
    await page.getByRole('button', { name: tool }).press('Enter')
    await page.getByRole('spinbutton', { name: side }).fill('30')
    await page.getByRole('button', { name: 'Apply' }).press('Enter')
    await expect(page.getByRole('button', { name: tool })).toBeFocused()
  }
  await page.getByRole('button', { name: 'Save', exact: true }).press('Enter')
  await expect(page.getByText('Saved photo.png in the working copy.')).toBeVisible()
  await expect(page.getByRole('heading', { name: /^photo\.png/ })).toBeFocused()
})

test('keeps focus on the checksum button, and announces the result', async ({ page }) => {
  await openFiles(page, ...files('a.txt'))
  // The contents move the checksum down when they appear, so a click before that can miss.
  await expect(page.getByRole('textbox', { name: 'Contents of a.txt' })).toHaveContents('text')
  await page.getByText('Check that a download is intact').click()
  const button = page.getByRole('button', { name: 'Show the code of this file (SHA-256)' })
  await button.press('Enter')
  await expect(page.locator('[aria-live=polite]').filter({ hasText: '982d9e3eb996f559e633f4d194def3761d909f5a3b647d1a851fead67c32c9d1' })).toBeVisible()
  await expect(button).toBeFocused()
})

test('goes back to the folder or zip you came from', async ({ page }) => {
  const zip = async (name: string) => {
    const writer = new ZipWriter(new BlobWriter())
    await writer.add('inside/deep.txt', new TextReader('text'))
    return testFile(name, new Uint8Array(await (await writer.close()).arrayBuffer()))
  }
  await openFiles(page, ...files('a.txt', 'z.txt'), await zip('box.zip'))
  const createFolder = async (name: string) => {
    await page.getByRole('button', { name: 'New folder' }).press('Enter')
    await page.getByRole('textbox', { name: 'Name' }).fill(name)
    await press(page, 'Enter')
    await expect(page.getByText(`Created ${name}.`)).toBeVisible()
  }
  await createFolder('First')
  await createFolder('New')

  await row(page, 'New').press('Enter')
  await expect(page.getByText('This folder is empty.')).toBeVisible()
  await press(page, 'Backspace')
  await expect(row(page, 'New')).toBeFocused()

  await row(page, 'box.zip').press('Enter')
  await row(page, 'inside').press('Enter')
  await expect(row(page, 'deep.txt')).toBeFocused()
  await press(page, 'Backspace')
  await expect(row(page, 'inside')).toBeFocused()
  await row(page, 'inside').press('Enter')
  await expect(row(page, 'deep.txt')).toBeFocused()
  await page.getByRole('navigation', { name: 'Path' }).getByRole('button', { name: 'Opened files' }).press('Enter')
  await expect(row(page, 'box.zip')).toBeFocused()
})

test('finds the zip you came from in a long list', async ({ page }) => {
  const writer = new ZipWriter(new BlobWriter())
  await writer.add('deep.txt', new TextReader('text'))
  const zip = new Uint8Array(await (await writer.close()).arrayBuffer())
  const names = Array.from({ length: 320 }, (_, index) => `${index + 100}.txt`)
  await openFiles(page, ...files(...names), testFile('zz.zip', zip))
  await page.getByRole('button', { name: 'Name', exact: true }).press('Enter')
  await page.getByRole('button', { name: /^Show more/ }).press('Enter')
  await row(page, 'zz.zip').press('Enter')
  await expect(row(page, 'deep.txt')).toBeFocused()
  await press(page, 'Backspace')
  await expect(row(page, 'zz.zip')).toBeFocused()
  await expect(row(page, 'zz.zip')).toBeInViewport()
})

for (const view of ['List', 'Thumbnails']) {
  test(`the opened file is a few tabs away from 350 files in ${view}`, async ({ page }) => {
    const names = Array.from({ length: 350 }, (_, index) => `${index + 100}.txt`)
    await openFiles(page, ...files(...names))
    await page.getByRole('button', { name: view, exact: true }).click()
    await page.locator('[data-entry]').first().focus()
    await press(page, 'ArrowDown', 'Enter')
    // Reading this many files takes a while on a busy PC.
    await expect(page.locator('.editor .cm-content')).toBeVisible({ timeout: 15_000 })
    const isInFile = () => page.evaluate(() => !!document.activeElement?.closest('section'))
    let tabs = 0
    while (!(await isInFile()) && tabs < 10) {
      await press(page, 'Tab')
      tabs++
    }
    expect(tabs).toBeLessThanOrEqual(3)
    for (let back = 0; back < tabs; back++) await press(page, 'Shift+Tab')
    await expect(page.locator('.opened [data-entry]')).toBeFocused()
  })
}

test('F6 goes from the opened file to its row, and stays a key of the browser elsewhere', async ({ page }) => {
  /** Whether the app keeps the key from the browser. */
  const pressF6 = async (options: { shiftKey?: boolean } = {}) =>
    page.evaluate((init) => {
      const event = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true, ...init })
      return !document.activeElement!.dispatchEvent(event)
    }, options)
  await openFiles(page, ...files('a.txt', 'b.txt', 'c.txt'))
  await row(page, 'b.txt').press('Enter')
  const editor = page.getByRole('textbox', { name: 'Contents of b.txt' })
  await expect(editor).toBeVisible()
  await row(page, 'a.txt').focus()
  expect(await pressF6()).toBe(false)
  await expect(row(page, 'a.txt')).toBeFocused()

  await editor.fill('new')
  expect(await pressF6({ shiftKey: true })).toBe(false)
  await expect(editor).toBeFocused()
  await page.keyboard.press('F6')
  await expect(row(page, 'b.txt')).toBeFocused()
  await expect(editor).toHaveContents('new')

  await page.setViewportSize({ width: 1000, height: 700 })
  await editor.focus()
  expect(await pressF6()).toBe(false)
  await expect(editor).toBeFocused()

  await page.setViewportSize({ width: 1366, height: 700 })
  await page.getByRole('searchbox').fill('a.txt')
  await editor.focus()
  expect(await pressF6()).toBe(false)
  await expect(editor).toBeFocused()
})

test('Space ticks the focused file and does not open it', async ({ page }) => {
  await openList(page, 'a.txt', 'b.txt')
  await press(page, 'ArrowDown', 'Space')
  const box = page.getByRole('checkbox', { name: 'Select b.txt' })
  await expect(box).toBeChecked()
  await expect(page.getByRole('status').filter({ hasText: '1 selected' })).toBeAttached()
  await expect(row(page, 'b.txt')).toBeFocused()
  await press(page, 'Space')
  await expect(box).not.toBeChecked()
  await expect(page.locator('section')).toHaveCount(0)
})

test('focus moves into an opened file and back at 1023 px', async ({ page }) => {
  await page.setViewportSize({ width: 1023, height: 700 })
  await openList(page, 'a.txt', 'b.txt')
  await press(page, 'ArrowDown', 'Enter')
  await expect(page.getByRole('heading', { name: /^b\.txt/ })).toBeFocused()
  await page.getByRole('button', { name: 'Back to Opened files' }).press('Enter')
  await expect(row(page, 'b.txt')).toBeFocused()
})
