import { readFile } from 'node:fs/promises'
import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { chooseAction, expect, openFiles, test, testFile } from './fixtures'
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js'

async function makeZip(files: Record<string, string>, password?: string) {
  const writer = new ZipWriter(new BlobWriter(), { password })
  for (const [path, contents] of Object.entries(files)) await writer.add(path, new TextReader(contents))
  return new Uint8Array(await (await writer.close()).arrayBuffer())
}

const FILES = { 'a.txt': 'same', 'dir/b.txt': 'bytes', 'dir/c.txt': 'c' }
const CHANGED = { 'a.txt': 'same', 'dir/b.txt': 'bytez', 'extra.txt': 'x' }
const compare = (page: Page) => page.getByRole('dialog', { name: /^Compare / })
const part = (page: Page, title: string) => compare(page).locator('section').filter({ has: page.getByRole('heading', { name: title }) })
const tick = (page: Page, name: string) => page.locator('[data-row]').filter({ hasText: name }).getByRole('checkbox').check()

test.beforeEach(({ page }) => page.goto('./'))

test('compares two zips, also with a password', async ({ page }) => {
  await openFiles(page, testFile('one.zip', await makeZip(FILES)), testFile('two.zip', await makeZip(CHANGED, 'secret')))
  await tick(page, 'one.zip')
  await tick(page, 'two.zip')
  await chooseAction(page, 'Compare')
  await compare(page).getByRole('button', { name: 'Compare' }).click()
  const password = page.getByRole('dialog', { name: 'two.zip has a password' })
  await password.getByRole('textbox').fill('secret')
  await password.getByRole('button', { name: 'Unlock' }).click()
  await expect(compare(page)).toContainText('1 file is equal.')
  await expect(compare(page)).toContainText('The browser hides some files')
  await expect(part(page, 'Only in one.zip').getByRole('listitem')).toHaveText(['dir/c.txt'])
  await expect(part(page, 'Only in two.zip').getByRole('listitem')).toHaveText(['extra.txt'])
  await expect(part(page, 'Different').getByRole('listitem')).toHaveText(['dir/b.txt'])
  // What is copied into a zip that isn't open would get lost.
  await expect(compare(page).getByRole('button', { name: /Copy the missing/ })).toHaveCount(0)
  const { violations } = await new AxeBuilder({ page }).analyze()
  expect(violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)])).toEqual([])
})

test('compares only names and sizes when that is asked', async ({ page }) => {
  await openFiles(page, testFile('one.zip', await makeZip(FILES)), testFile('two.zip', await makeZip({ ...FILES, 'dir/b.txt': 'bytez' })))
  await tick(page, 'one.zip')
  await tick(page, 'two.zip')
  await chooseAction(page, 'Compare')
  await compare(page).getByRole('checkbox').check()
  await compare(page).getByRole('button', { name: 'Compare' }).click()
  await expect(compare(page)).toContainText('All 3 files have the same names and sizes. Their contents were not compared.')
})

test('makes a checksum list, and checks a changed file with it', async ({ page }) => {
  await openFiles(page, testFile('one.zip', await makeZip(FILES)), testFile('other.txt', 'x'))
  await tick(page, 'one.zip')
  await chooseAction(page, 'Compare')
  await compare(page).getByRole('button', { name: 'Make a checksum list' }).click()
  await expect(page.getByText('Created one.zip.sha256.')).toBeVisible()
  await page.locator('[data-row]').filter({ hasText: 'one.zip.sha256' }).getByRole('checkbox').check()
  await page.locator('[data-row]').filter({ hasText: /^(?!.*sha256).*one\.zip/ }).getByRole('checkbox').uncheck()
  const downloading = page.waitForEvent('download')
  await page.locator('.bar').getByRole('button', { name: 'Download', exact: true }).click()
  expect(await readFile(await (await downloading).path(), 'utf8')).toMatch(/^[0-9a-f]{64} \*one\.zip\n$/)
  await chooseAction(page, 'Compare')
  await expect(compare(page)).toContainText('The file in the list is correct.')
})

test('says what is wrong with the files in a list', async ({ page }) => {
  const hello = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
  await openFiles(page, testFile('good.txt', 'hello'), testFile('bad.txt', 'hullo'), testFile('SHA256SUMS', `${hello}  good.txt\n${hello}  bad.txt\n${hello}  gone.txt\n`))
  await tick(page, 'SHA256SUMS')
  await chooseAction(page, 'Compare')
  await expect(part(page, 'In the list, but not in the folder').getByRole('listitem')).toHaveText(['gone.txt'])
  await expect(part(page, 'Different').getByRole('listitem')).toHaveText(['bad.txt'])
  await expect(compare(page)).toContainText('1 file is equal.')
})

test.describe('folders on a disk', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Only Chrome and Edge can add a folder')

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => Object.assign(window, { showDirectoryPicker: () => navigator.storage.getDirectory() }))
    await page.goto('./')
    await page.evaluate(async (files) => {
      for (const [path, contents] of Object.entries(files)) {
        const names = path.split('/')
        const name = names.pop()!
        let folder = await navigator.storage.getDirectory()
        for (const part of names) folder = await folder.getDirectoryHandle(part, { create: true })
        const writable = await (await folder.getFileHandle(name, { create: true })).createWritable()
        await writable.write(contents)
        await writable.close()
      }
    }, { 'photos/a.txt': 'a', 'photos/trip/b.txt': 'b', 'photos/trip/c.txt': 'c', 'usb/a.txt': 'a', 'usb/trip/b.txt': 'B' })
    await page.getByRole('button', { name: 'Add folder' }).first().click()
    await expect(page.locator('[data-row]')).toHaveCount(2)
    await tick(page, 'photos')
    await chooseAction(page, 'Compare')
  })

  async function chooseFolder(page: Page, name: string) {
    await compare(page).getByRole('button', { name: /Choose a folder or zip|photos|usb/ }).click()
    const choosing = page.getByRole('dialog', { name: 'Compare with' })
    await choosing.getByRole('listitem').getByRole('button').first().click()
    await choosing.getByRole('button', { name }).click()
    await choosing.getByRole('button', { name: 'Compare with this' }).click()
  }

  test('copies the missing files to the same subfolder', async ({ page }) => {
    await chooseFolder(page, 'usb')
    await compare(page).getByRole('button', { name: 'Compare', exact: true }).click()
    await expect(part(page, 'Different').getByRole('listitem')).toHaveText(['trip/b.txt'])
    await part(page, 'Only in photos').getByRole('button', { name: 'Copy the missing files to usb' }).click()
    await expect(page.getByText('Copied c.txt to “usb”.')).toBeVisible()
    const read = (path: string) =>
      page.evaluate(async (names) => {
        let folder = await navigator.storage.getDirectory()
        for (const name of names.slice(0, -1)) folder = await folder.getDirectoryHandle(name)
        return (await (await folder.getFileHandle(names.at(-1)!)).getFile()).text()
      }, path.split('/'))
    expect(await read('usb/trip/c.txt')).toBe('c')
    expect(await read('usb/trip/b.txt')).toBe('B')
  })

  test('says that the other folder is gone, and which files were not copied', async ({ page }) => {
    await chooseFolder(page, 'usb')
    await compare(page).getByRole('button', { name: 'Compare', exact: true }).click()
    const copy = part(page, 'Only in photos').getByRole('button', { name: 'Copy the missing files to usb' })
    await expect(copy).toBeVisible()
    await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('usb', { recursive: true }))
    await copy.click()
    await expect(page.getByText('“usb” is gone or can’t be reached. Check that the disk is connected.')).toBeVisible()
    await expect(page.getByRole('listitem').filter({ hasText: 'Not done.' })).toContainText('c.txt')
  })

  test('does not compare a folder with itself', async ({ page }) => {
    await chooseFolder(page, 'photos')
    await compare(page).getByRole('button', { name: 'Compare', exact: true }).click()
    await expect(compare(page)).toContainText('This is the same folder.')
  })
})
