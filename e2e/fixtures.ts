import { test as base, expect, type Page } from '@playwright/test'

/** zip.js tries this first, is stopped by the security policy, and continues without it. */
const EXPECTED_MESSAGE = /data:application\/wasm/

/** Every test also fails on an error in the page, or a request to another site. */
export const test = base.extend<{ problems: string[] }>({
  problems: [
    async ({ page, baseURL }, use) => {
      const problems: string[] = []
      // A test can't use the save dialog of the system, so files are downloaded as in Firefox.
      await page.addInitScript(() => Object.assign(window, { showSaveFilePicker: undefined }))
      page.on('pageerror', (error) => problems.push(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error' && !EXPECTED_MESSAGE.test(message.text())) {
          problems.push(message.text())
        }
      })
      page.on('request', (request) => {
        const url = request.url()
        if (/^(https?|wss?):/.test(url) && !url.startsWith(baseURL!)) problems.push(`Request to ${url}`)
      })
      await use(problems)
      expect(problems).toEqual([])
    },
    { auto: true },
  ],
})

export interface TestFile {
  name: string
  mimeType: string
  buffer: Buffer
}

export const testFile = (name: string, content: string | Uint8Array): TestFile => ({
  name,
  mimeType: 'application/octet-stream',
  buffer: Buffer.from(content as string),
})

/** A .tar with these files, in this order. Its folders are only in the paths. */
export function makeTar(files: [path: string, content: string][]): Buffer {
  const blocks = files.flatMap(([path, content]) => {
    const body = Buffer.from(content)
    const header = Buffer.alloc(512)
    const octal = (value: number, length: number) => value.toString(8).padStart(length, '0')
    header.write(path)
    header.write('0000644', 100)
    header.write(octal(body.length, 11), 124)
    header.write(octal(0, 11), 136)
    header.write(' '.repeat(8) + '0', 148)
    header.write('ustar\x0000', 257)
    header.write(`${octal(header.reduce((sum, byte) => sum + byte, 0), 6)}\0`, 148)
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]
  })
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

/** Give paths for real files on this PC. */
export async function openFiles(page: Page, ...files: TestFile[] | string[]) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Open files' }).first().click()
  await (await chooser).setFiles(files)
}

export { expect }
