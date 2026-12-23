// @vitest-environment node
import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDisk, goneFile } from '@/lib/__tests__/fakeDisk'
import { fileEntry, type FileEntry } from '@/lib/folders'

const downloads = vi.hoisted(() => [] as File[])

vi.mock('@/lib/download', async (original) => ({
  ...(await original<typeof import('@/lib/download')>()),
  download: (file: File) => downloads.push(file),
}))
vi.mock('@/lib/storage', () => ({
  loadFolders: async () => [],
  saveFolder: async () => {},
  forgetFolder: async () => {},
}))

let disk: FakeDisk
let files: ReturnType<(typeof import('../useFiles'))['useFiles']>
let dialogs: ReturnType<(typeof import('../useDialogs'))['useDialogs']>

// The state belongs to the module, so each test loads its own.
beforeEach(async () => {
  downloads.length = 0
  disk = new FakeDisk()
  vi.stubGlobal('window', { showDirectoryPicker: async () => disk.root })
  vi.resetModules()
  files = (await import('../useFiles')).useFiles()
  dialogs = (await import('../useDialogs')).useDialogs()
})

const text = (name: string, content: string) => fileEntry(new File([content], name))

const entry = (name: string) => {
  const found = files.entries.value.find((item) => item.name === name)
  if (!found) throw new Error(`${name} is missing`)
  return found
}

/** The opened folder on disk. */
const level = () => files.path.value[0]!.folder

const names = () => files.entries.value.map(({ name }) => name).sort()

/** Waits for the next question and answers it. Null cancels. */
async function answer(value: string | null = '') {
  const question = await vi.waitFor(() => {
    if (!dialogs.question.value) throw new Error('No question')
    return dialogs.question.value
  })
  const problem = value === null ? null : await question.input?.check?.(value)
  if (!problem) question.answer(value)
  return { question, problem }
}

async function openDisk() {
  await files.goTo((await files.addDiskFolder())!)
}

async function makeZip(name: string, contents: Record<string, string>, options = {}) {
  const writer = new ZipWriter(new BlobWriter(), options)
  for (const [path, content] of Object.entries(contents)) await writer.add(path, new TextReader(content))
  return fileEntry(new File([await writer.close()], name))
}

describe('leaving with changes', () => {
  it('asks before text that was typed is lost', async () => {
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b')])
    await files.open(entry('a.txt'))
    files.editorChanged.value = true

    const staying = files.open(entry('b.txt'))
    await answer(null)
    await staying
    expect(files.opened.value?.name).toBe('a.txt')
    expect(files.editorChanged.value).toBe(true)

    const leaving = files.open(entry('b.txt'))
    await answer()
    await leaving
    expect(files.opened.value?.name).toBe('b.txt')
    expect(files.unsaved.value).toBe(false)
  })

  it('asks before the edits in a zip are lost', async () => {
    await files.openUploads([await makeZip('a.zip', { 'a.txt': 'a' })])
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['edited'], 'a.txt'))
    expect(files.archiveChanged.value).toBe(true)

    const staying = files.goUp(0)
    await answer(null)
    await staying
    expect(files.archive.value?.name).toBe('a.zip')

    const leaving = files.goUp(0)
    await answer()
    await leaving
    expect(files.archive.value).toBeNull()
    expect(files.unsaved.value).toBe(false)
  })

  it('warns until an edited upload is downloaded', async () => {
    await files.openUploads([text('a.txt', 'a')])
    await files.saveFile(new File(['edited'], 'a.txt'))
    expect(files.unsaved.value).toBe(true)
    await files.downloadItems([entry('a.txt')])
    expect(await downloads[0]!.text()).toBe('edited')
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })
})

describe('saving', () => {
  it('writes to the real file, and says when that fails', async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    expect(await files.saveFile(new File(['new'], 'a.txt'))).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'new' })

    files.editorChanged.value = true
    disk.fail('write', 'a.txt', 'QuotaExceededError')
    expect(await files.saveFile(new File(['newer'], 'a.txt'))).toBe(false)
    expect(disk.contents()).toEqual({ 'a.txt': 'new' })
    expect(files.notice.value?.kind).toBe('problem')
    expect(files.editorChanged.value).toBe(true)
  })

  it('changes nothing without access', async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    disk.permission = 'prompt'
    disk.answer = 'denied'
    expect(await files.saveFile(new File(['new'], 'a.txt'))).toBe(false)
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
  })

  it('keeps the password when a zip is saved twice', async () => {
    await files.openUploads([await makeZip('a.zip', { 'a.txt': 'a' }, { password: 'pass' })])
    for (const content of ['first', 'second']) {
      const opening = files.open(entry('a.txt'))
      if (content === 'first') {
        expect((await answer('wrong')).problem).not.toBeNull()
        await answer('pass')
      }
      await opening
      await files.saveFile(new File([content], 'a.txt'))
      await files.saveZip()
    }
    expect(downloads).toHaveLength(2)
    const [saved] = await new ZipReader(new BlobReader(downloads[1]!), { password: 'pass' }).getEntries()
    expect(saved!.encrypted).toBe(true)
    const contents = saved!.directory ? '' : await (await saved!.getData(new BlobWriter())).text()
    expect(contents).toBe('second')
  })
})

describe('saving a file that another program changed', () => {
  const save = (content: string) => files.saveFile(new File([content], 'a.txt'))
  const change = (content: string, month = 5) => disk.write('a.txt', content, Date.UTC(2026, month, 1))

  beforeEach(async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
  })

  it('changes nothing when cancelled', async () => {
    change('other')
    const saving = save('mine')
    expect((await answer(null)).question.title).toBe('a.txt changed on disk')
    expect(await saving).toBe(false)
    expect(disk.contents()).toEqual({ 'a.txt': 'other' })
    expect(files.editorChanged.value).toBe(true)
  })

  it('keeps both versions with a copy, and goes on with that', async () => {
    change('other')
    const saving = save('mine')
    await answer('copy')
    expect(await saving).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'other', 'a (2).txt': 'mine' })
    expect(files.opened.value?.name).toBe('a (2).txt')
    expect(files.notice.value?.text).toBe('Saved a (2).txt.')
    expect(await save('mine again')).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'other', 'a (2).txt': 'mine again' })
  })

  it('overwrites only after a question, and asks again for every new change', async () => {
    change('other')
    const saving = save('mine')
    await vi.waitFor(() => expect(dialogs.question.value).not.toBeNull())
    change('newer', 6)
    await answer()
    await answer()
    expect(await saving).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'mine' })
  })

  it('stops when the change comes while it is being written', async () => {
    disk.when('write', 'a.txt', () => change('other'))
    expect(await save('mine')).toBe(false)
    expect(disk.contents()).toEqual({ 'a.txt': 'other' })
    expect(files.notice.value?.text).toContain('Another program changed it')
  })

  it('does not ask when only the app saved it, or when it is gone', async () => {
    expect(await save('first')).toBe(true)
    expect(await save('second')).toBe(true)
    await level().remove('a.txt')
    expect(await save('third')).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'third' })
  })

  it('compares with the contents that were shown, not with an older list', async () => {
    change('other')
    const shown = entry('a.txt')
    if (shown.kind !== 'file') throw new Error('Not a file')
    files.showsContents(shown, await shown.read())
    expect(await save('mine')).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'mine' })
  })

  it('shows that the open file is outdated after a refresh', async () => {
    await files.refresh()
    expect(files.openedIsOutdated.value).toBe(false)
    change('other')
    await files.refresh()
    expect(files.openedIsOutdated.value).toBe(true)
    const saving = save('mine')
    await answer()
    await saving
    expect(files.openedIsOutdated.value).toBe(false)
  })
})

describe('saving a zip that another program changed', () => {
  it('overwrites nothing, and says how to keep the edits', async () => {
    const zip = await (await makeZip('a.zip', { 'a.txt': 'a' })).read()
    await openDisk()
    await level().put('a.zip', fileEntry(zip))
    await files.refresh()
    await files.open(entry('a.zip'))
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['first'], 'a.txt'))
    await files.saveZip()
    expect(files.notice.value).toMatchObject({ kind: 'done' })

    await files.open(entry('a.txt'))
    await files.saveFile(new File(['second'], 'a.txt'))
    disk.write('a.zip', 'other')
    await files.saveZip()
    expect(files.notice.value?.failures?.[0]).toMatchObject({ name: 'a.zip' })
    expect(files.notice.value?.failures?.[0]?.reason).toContain('download the files you edited')
    expect(disk.contents()).toEqual({ 'a.zip': 'other' })
    expect(files.archiveChanged.value).toBe(true)
  })
})

describe('withdrawing access during a copy', () => {
  it('ends the job, and keeps working copies with their edits', async () => {
    await files.openUploads([text('note.txt', 'note')])
    await files.saveFile(new File(['edited'], 'note.txt'))
    disk.write('big.bin', 'big')
    disk.write('sub/a.txt', 'a')
    await openDisk()
    disk.stall('big.bin')
    const sub = entry('sub')
    if (sub.kind !== 'directory') throw new Error('Not a folder')
    const copying = files.transfer('copy', [entry('big.bin')], await sub.open(), files.path.value[0]!)
    await vi.waitFor(() => expect(files.job.value).not.toBeNull())
    disk.permission = 'prompt'
    await copying
    expect(files.job.value).toBeNull()
    expect(files.notice.value).toMatchObject({ kind: 'problem' })
    expect(files.notice.value?.text).toMatch(/^The browser has no permission/)

    expect(files.unsaved.value).toBe(true)
    await files.goTo(files.locations.value.find(({ onDisk }) => !onDisk)!)
    await files.downloadItems([entry('note.txt')])
    expect(await downloads[0]!.text()).toBe('edited')
  })
})

describe('names that appear while a dialog is open', () => {
  /** Another program saves a file just before the question is answered. */
  async function answerAfter(name: string, typed: string) {
    await vi.waitFor(() => expect(dialogs.question.value).not.toBeNull())
    disk.write(name, 'other')
    dialogs.question.value!.answer(typed)
  }

  beforeEach(async () => {
    disk.write('a.txt', 'a')
    await openDisk()
  })

  it('are not replaced by a new zip', async () => {
    const zipping = files.createZip([entry('a.txt')])
    await answerAfter('a.zip', 'a.zip')
    await zipping
    expect(disk.contents()).toMatchObject({ 'a.zip': 'other' })
    expect(names()).toContain('a (2).zip')
    expect(files.notice.value?.text).toBe('Created a (2).zip.')
  })

  it('are not replaced by a new PDF', async () => {
    const saving = files.savePdfCopy('pages.pdf', async (name) => new File(['pdf'], name))
    await answerAfter('pages.pdf', 'pages.pdf')
    await saving
    expect(disk.contents()).toMatchObject({ 'pages.pdf': 'other', 'pages (2).pdf': 'pdf' })
    expect(files.notice.value?.text).toBe('Created pages (2).pdf.')
  })
})

describe('deleting', () => {
  it('can be undone on disk', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    await files.remove([entry('a.txt')])
    expect(names()).toEqual(['Web Files - Deleted', 'b.txt'])
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'b.txt']))
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' })
  })

  it('can be undone for what was deleted when something else failed', async () => {
    for (const name of ['a', 'b', 'c']) disk.write(`${name}.txt`, name)
    await openDisk()
    disk.fail('getFile', 'b.txt', 'NotReadableError')
    await files.remove(files.entries.value.slice())
    const notice = files.notice.value!
    expect(notice.text).toContain('What was deleted is in “Web Files - Deleted”.')
    expect(notice.action?.label).toBe('Delete permanently')
    expect(notice.otherAction?.label).toBe('Undo')
    disk.repair()
    expect(Object.keys(disk.contents())).toHaveLength(3)
    expect(disk.contents()).toMatchObject({ 'b.txt': 'b' })
    notice.otherAction!.run()
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'b.txt', 'c.txt']))
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' })
  })

  it('has no Undo when nothing was deleted', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    disk.fail('getFile', 'a.txt', 'NotReadableError')
    await files.remove([entry('a.txt')])
    expect(files.notice.value).toMatchObject({ kind: 'problem', otherAction: undefined })
    expect(files.notice.value?.text).toBe('Some items could not be finished.')

    // A complete copy that is still at its old place too has nothing to undo.
    disk.repair()
    disk.fail('remove', 'a.txt', 'NoModificationAllowedError')
    await files.remove([entry('a.txt')])
    expect(files.notice.value).toMatchObject({ kind: 'problem', otherAction: undefined })
    expect(disk.contents()).toMatchObject({ 'a.txt': 'a' })
  })

  it('can be undone after Stop', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    disk.when('write', 'b.txt', () => files.job.value!.cancel())
    await files.remove(files.entries.value.slice())
    expect(disk.contents()).toMatchObject({ 'b.txt': 'b' })
    files.notice.value!.otherAction!.run()
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'b.txt']))
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' })
  })

  it('can be undone again after an Undo that failed', async () => {
    for (const name of ['a', 'b']) disk.write(`${name}.txt`, name)
    await openDisk()
    await files.remove(files.entries.value.slice())
    disk.fail('write', 'b.txt', 'QuotaExceededError')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(files.notice.value?.kind).toBe('problem'))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    expect(files.notice.value).toMatchObject({ failures: [{ name: 'b.txt' }], otherAction: { label: 'Undo' } })
    expect(files.notice.value!.text).toContain('Web Files - Deleted')

    disk.repair()
    files.notice.value!.otherAction!.run()
    await vi.waitFor(() => expect(names()).toEqual(['a.txt', 'b.txt']))
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' })
    expect(files.notice.value).toMatchObject({ kind: 'done', action: undefined })
  })

  it('is not undone twice when only the copy in the deleted files stays', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    await files.remove([entry('a.txt')])
    disk.fail('remove', 'a.txt', 'NoModificationAllowedError')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(files.notice.value?.kind).toBe('problem'))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    expect(disk.contents()).toMatchObject({ 'a.txt': 'a' })
    expect(files.notice.value!.otherAction).toBeUndefined()
  })

  it('of everything keeps the files that were deleted earlier, and can be undone', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    await files.remove([entry('a.txt')])
    const [earlier] = Object.keys(disk.contents()).filter((path) => path.endsWith('/a.txt'))
    await files.remove(files.entries.value.slice())
    expect(names()).toEqual(['Web Files - Deleted'])
    expect(disk.contents()).toHaveProperty([earlier!], 'a')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(names()).toEqual(['Web Files - Deleted', 'b.txt']))
    expect(disk.contents()).toEqual({ [earlier!]: 'a', 'b.txt': 'b' })
  })

  it('of only the deleted files is permanent, and says what that means', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    await files.remove([entry('a.txt')])
    const emptying = files.remove([entry('Web Files - Deleted')])
    const { question } = await answer()
    await emptying
    expect(question.body).toContain('deleted earlier')
    expect(disk.contents()).toEqual({})
    expect(files.notice.value).toMatchObject({ kind: 'done', action: undefined })
  })

  it('of everything with Shift is permanent for the deleted files too', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    await files.remove([entry('a.txt')])
    const deleting = files.remove(files.entries.value.slice(), true)
    await answer()
    await deleting
    expect(disk.contents()).toEqual({})
  })

  it('for good on a full disk leaves no copies behind', async () => {
    disk.write('Photos/1.jpg', '1')
    disk.write('Photos/2.jpg', '2')
    disk.fail('write', '2.jpg', 'QuotaExceededError')
    await openDisk()
    await files.remove([entry('Photos')])
    expect(disk.contents()).toEqual({ 'Photos/1.jpg': '1', 'Photos/2.jpg': '2' })
    files.notice.value!.action!.run()
    await answer()
    await vi.waitFor(() => expect(disk.contents()).toEqual({}))
  })

  it('for good is not offered for a file that another program changed', async () => {
    const change = () => disk.write('a.txt', 'NEW', Date.UTC(2026, 6, 1))
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    disk.when('write', 'a.txt', change)
    await files.remove([entry('a.txt')])
    expect(files.notice.value).toMatchObject({ kind: 'problem', failures: [{ name: 'a.txt' }] })
    expect(files.notice.value?.action).toBeUndefined()

    disk.write('a.txt', 'a')
    await files.refresh()
    disk.when('write', 'a.txt', change)
    disk.fail('write', 'b.txt', 'QuotaExceededError')
    await files.remove([entry('a.txt'), entry('b.txt')])
    files.notice.value!.action!.run()
    expect((await answer()).question.title).toBe('Delete b.txt?')
    await vi.waitFor(() => expect(disk.contents()).toEqual({ 'a.txt': 'NEW' }))
  })

  it('names a new zip that could not be removed after Stop', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    disk.fail('create', 'a.zip', 'NotReadableError')
    disk.fail('remove', 'a.zip', 'NoModificationAllowedError')
    const zipping = files.createZip([entry('a.txt')])
    await answer('a.zip')
    files.job.value?.cancel()
    await zipping
    expect(files.notice.value).toMatchObject({ kind: 'problem', failures: [{ name: 'a.zip' }] })
  })

  it('for good only happens after a question', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    const cancelled = files.remove([entry('a.txt')], true)
    expect((await answer(null)).question.danger).toBe(true)
    await cancelled
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
    const confirmed = files.remove([entry('a.txt')], true)
    await answer()
    await confirmed
    expect(disk.contents()).toEqual({})
  })

  it('only offers to delete the rest for good when that is what failed', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    disk.fail('write', 'b.txt', 'QuotaExceededError')
    await openDisk()
    await files.remove(files.entries.value.slice())
    files.notice.value!.action!.run()
    expect((await answer()).question.title).toContain('b.txt')
    await vi.waitFor(() => expect(disk.contents()).not.toHaveProperty('b.txt'))
    expect(Object.values(disk.contents())).toEqual(['a'])
  })
})

describe('a file whose original is gone', () => {
  const open = async () => {
    await files.openUploads([text('a.txt', 'a'), fileEntry(goneFile('b.txt')), text('c.txt', 'c')])
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['edited'], 'a.txt'))
  }

  it('is named when a zip can not be downloaded, and the others still can', async () => {
    await open()
    await files.downloadItems(files.entries.value.slice())
    expect(downloads).toEqual([])
    expect(files.notice.value).toMatchObject({
      kind: 'problem',
      failures: [{ name: 'b.txt', reason: expect.stringContaining('no longer exists') }],
      action: { label: 'Download the others' },
    })

    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads).toHaveLength(1))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    const contents = await new ZipReader(new BlobReader(downloads[0]!)).getEntries()
    expect(contents.map(({ filename }) => filename).sort()).toEqual(['a.txt', 'c.txt'])
    expect(files.notice.value).toMatchObject({ kind: 'problem', failures: [{ name: 'b.txt' }], action: undefined })
    expect(files.notice.value!.text).toContain('without these files')
    expect(files.unsaved.value).toBe(true)
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('still counts as not downloaded when it was left out', async () => {
    await open()
    const renaming = files.rename(entry('b.txt'))
    await answer('B2.txt')
    await renaming
    await files.downloadItems(files.entries.value.slice())
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads).toHaveLength(1))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(true)
  })

  it('gives no empty zip when nothing else is left', async () => {
    await files.openUploads([fileEntry(goneFile('b.txt')), fileEntry(goneFile('c.txt'))])
    await files.downloadItems(files.entries.value.slice())
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(files.notice.value?.failures).toHaveLength(2))
    expect(downloads).toEqual([])
  })

  it('is named when making a zip, and when downloading it alone', async () => {
    await open()
    const making = files.createZip(files.entries.value.slice())
    await answer('new.zip')
    await making
    expect(files.notice.value).toMatchObject({
      text: expect.stringContaining('can’t be read'),
      failures: [{ name: 'b.txt' }],
    })
    expect(names()).not.toContain('new.zip')

    await files.downloadItems([entry('b.txt')])
    expect(downloads).toEqual([])
    expect(files.notice.value).toMatchObject({ failures: [{ name: 'b.txt' }], action: undefined })
  })
})

describe('a USB stick that is pulled out', () => {
  /** What is on the stick after it was pulled out while the app wrote this file. */
  async function interruptUndo() {
    disk.write('big.bin', 'big')
    await openDisk()
    await files.remove([entry('big.bin')])
    disk.fail('write', 'big.bin', 'NotFoundError')
    disk.fail('remove', 'big.bin', 'NotFoundError')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(files.notice.value?.kind).toBe('problem'), { timeout: 3000 })
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    disk.write('big.bin.crswap', 'b')
    disk.repair()
  }

  it('gives the full file back with Undo, and never removes the empty one by itself', async () => {
    await interruptUndo()
    expect(disk.contents()).toMatchObject({ 'big.bin': '' })
    files.notice.value!.otherAction!.run()
    await vi.waitFor(() => expect(names()).toContain('big (2).bin'))
    expect(disk.contents()).toEqual({ 'big.bin': '', 'big.bin.crswap': 'b', 'big (2).bin': 'big' })
    expect(files.notice.value?.text).toContain('The new name is “big (2).bin”')
  })

  it('names the incomplete file when the folder is opened again, and removes it after a question', async () => {
    await interruptUndo()
    await files.goTo(files.current.value!)
    expect(files.incomplete.value.map(({ name }) => name)).toEqual(['big.bin'])

    const staying = files.removeIncomplete()
    const { question } = await answer(null)
    await staying
    expect(question.list).toEqual([{ name: 'big.bin', text: '' }])
    expect(disk.contents()).toMatchObject({ 'big.bin': '', 'big.bin.crswap': 'b' })

    const removing = files.removeIncomplete()
    await answer()
    await removing
    expect(names()).toEqual(['Web Files - Deleted'])
    expect(files.incomplete.value).toEqual([])
    // The full file is still there.
    expect(Object.values(disk.contents())).toEqual(['big'])
  })

  it('shows nothing about it in another folder', async () => {
    disk.write('big.bin', '')
    disk.write('big.bin.crswap', 'b')
    disk.write('sub/a.txt', '')
    await openDisk()
    expect(files.incomplete.value).toHaveLength(1)
    await files.open(entry('sub'))
    expect(files.incomplete.value).toEqual([])
  })
})

describe('Undo for something that is closed', () => {
  it('is gone with the working copy, after a question about the edits it could bring back', async () => {
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b')])
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['edited'], 'a.txt'))
    await files.remove([entry('a.txt')])

    const staying = files.removeLocation(files.current.value!)
    await answer(null)
    await staying
    expect(files.notice.value?.action?.label).toBe('Undo')

    const closing = files.removeLocation(files.current.value!)
    await answer()
    await closing
    expect(files.locations.value).toEqual([])
    expect(files.notice.value).toBeNull()
    expect(files.unsaved.value).toBe(false)
  })

  it('is gone with the edits in a zip', async () => {
    await files.openUploads([await makeZip('a.zip', { 'm.txt': 'm', 'n.txt': 'n' })])
    await files.remove([entry('m.txt')])
    const leaving = files.goUp(0)
    await answer()
    await leaving
    expect(files.notice.value).toBeNull()
  })

  it('still works from another folder', async () => {
    disk.write('a.txt', 'a')
    disk.write('sub/b.txt', 'b')
    await openDisk()
    await files.remove([entry('a.txt')])
    await files.open(entry('sub'))
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(files.notice.value?.text).toBe('Restored a.txt.'))
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'sub/b.txt': 'b' })
  })
})

describe('moving, renaming and extracting', () => {
  it('moves items to another folder', async () => {
    disk.write('a.txt', 'a')
    disk.write('sub/b.txt', 'b')
    await openDisk()
    const target = entry('sub')
    if (target.kind !== 'directory') throw new Error('Not a folder')
    await files.transfer('move', [entry('a.txt')], await target.open(), files.path.value[0]!)
    expect(disk.contents()).toEqual({ 'sub/b.txt': 'b', 'sub/a.txt': 'a' })
  })

  it('refuses a name that is taken, also in another case', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    await openDisk()
    const renaming = files.rename(entry('a.txt'))
    expect((await answer('B.TXT')).problem).not.toBeNull()
    await answer('c.txt')
    await renaming
    expect(disk.contents()).toEqual({ 'b.txt': 'b', 'c.txt': 'a' })
  })

  it('names the folder that was really made when extracting', async () => {
    disk.write('a/old.txt', 'old')
    await openDisk()
    await files.extract(await makeZip('a.zip', { 'new.txt': 'new' }), level(), files.path.value[0]!)
    expect(disk.contents()).toHaveProperty('a (2)/new.txt')
    expect(files.notice.value?.text).toBe('Extracted to “a (2)”.')
  })

  it('says which names changed inside a folder', async () => {
    await openDisk()
    const top = files.path.value[0]!
    await files.extract(await makeZip('a.zip', { README: '1', readme: '2' }), top.folder, top)
    expect(disk.contents()).toEqual({ 'a/README': '1', 'a/readme (2)': '2' })
    expect(files.notice.value?.text).toBe('Extracted to “a”. 1 name was changed: “a/readme (2)”.')
    const zip = await makeZip('b.zip', { 'x/README': '1', 'x/readme': '2', 'x/ReadMe': '3' })
    await files.extract(zip, top.folder, top)
    expect(files.notice.value?.text).toBe('Extracted to “b”. 2 names were changed, such as “b/x/readme (2)”.')
  })

  it('refuses a space at the start of a name in an added folder', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    const renaming = files.rename(entry('a.txt'))
    expect((await answer(' b.txt')).problem).toBe('A name can’t start with a space or ~.')
    await answer(null)
    await renaming
    const making = files.createFolder()
    expect((await answer(' sub')).problem).toBe('A name can’t start with a space or ~.')
    await answer(null)
    await making
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
  })

  it('counts items without a readable name, and leaves them out of a zip', async () => {
    disk.write('docs/a.txt', 'a')
    disk.write('docs/', 'one')
    disk.write('', 'another')
    await openDisk()
    expect(names()).toEqual(['docs'])
    expect(files.unnamed.value).toBe(1)
    const making = files.createZip([entry('docs')])
    await answer('docs')
    await making
    expect(names()).toEqual(['docs', 'docs.zip'])
    expect(files.notice.value).toMatchObject({ kind: 'problem', text: 'Created docs.zip.' })
    expect(files.notice.value?.failures).toMatchObject([{ name: 'docs' }])
    await files.downloadItems([entry('docs')])
    expect(downloads).toHaveLength(1)
    expect(files.notice.value?.failures).toMatchObject([{ name: 'docs' }])
    expect(files.notice.value?.action).toBeUndefined()
    await files.open(entry('docs.zip'))
    await files.open(entry('docs'))
    expect(names()).toEqual(['a.txt'])
    expect(files.unnamed.value).toBe(0)
  })

  it('allows names that only differ in case inside a zip', async () => {
    await files.openUploads([await makeZip('a.zip', { README: '1', 'other.txt': '2' })])
    const renaming = files.rename(entry('other.txt'))
    expect((await answer('README')).problem).not.toBeNull()
    await answer('readme')
    await renaming
    expect((await files.here.value!.names()).sort()).toEqual(['README', 'readme'])
  })

  it('names the new name of one item that is added, copied, moved or put back', async () => {
    disk.write('a.txt', 'a')
    disk.write('sub/a.txt', 'old')
    await openDisk()
    const [top, sub] = [files.path.value[0]!, entry('sub')]
    if (sub.kind !== 'directory') throw new Error('Not a folder')
    const shown = () => files.notice.value?.text

    await files.addEntries([text('a.txt', 'added')])
    expect(shown()).toBe('Added a.txt. The new name is “a (2).txt”.')
    await files.transfer('copy', [entry('a.txt')], await sub.open(), top)
    expect(shown()).toBe('Copied a.txt to “sub”. The new name is “a (2).txt”.')
    await files.transfer('move', [entry('a.txt')], await sub.open(), top)
    expect(shown()).toBe('Moved a.txt to “sub”. The new name is “a (3).txt”.')

    await files.remove([entry('sub')])
    disk.write('sub/other.txt', 'other')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(shown()).toBe('Restored sub. The new name is “sub (2)”.'))
    await files.transfer('copy', files.entries.value.slice(), await level().createFolder('new'), top)
    expect(shown()).not.toContain('new name')
  })

  it('warns before suspicious files are put on the disk', async () => {
    await openDisk()
    const [level] = files.path.value
    await files.openUploads([await makeZip('a.zip', { 'invoice.pdf.exe': 'x' })])
    const refused = files.extract(null, level!.folder, level!)
    expect((await answer(null)).question.list?.[0]?.name).toBe('invoice.pdf.exe')
    await refused
    expect(disk.contents()).toEqual({})
    const accepted = files.extract(null, level!.folder, level!)
    await answer()
    await accepted
    expect(disk.contents()).toEqual({ 'a/invoice.pdf.exe': 'x' })
  })
})

describe('edits that are not downloaded yet', () => {
  /** Opens a working copy with an edited a.txt and an empty folder "sub". */
  async function openEdited() {
    await files.openUploads([text('a.txt', 'a')])
    await files.saveFile(new File(['edited'], 'a.txt'))
    await makeFolder('sub')
  }

  async function makeFolder(name: string) {
    const making = files.createFolder()
    await answer(name)
    await making
  }

  async function move(items: string[], folder: string) {
    const target = entry(folder)
    if (target.kind !== 'directory') throw new Error('Not a folder')
    await files.transfer('move', items.map(entry), await target.open(), files.path.value[0]!)
  }

  async function renameTo(from: string, to: string) {
    const renaming = files.rename(entry(from))
    await answer(to)
    await renaming
  }

  /** Closes the working copy, and tells whether that asked first. */
  async function asksToClose() {
    const closing = files.removeLocation(files.current.value!)
    const asked = await vi
      .waitFor(() => expect(dialogs.question.value).not.toBeNull(), { timeout: 100 })
      .then(() => true, () => false)
    if (asked) dialogs.question.value!.answer(null)
    await closing
    return asked
  }

  it('are safe after moving the file and downloading it', async () => {
    await openEdited()
    await move(['a.txt'], 'sub')
    expect(files.unsaved.value).toBe(true)
    await files.open(entry('sub'))
    await files.downloadItems([entry('a.txt')])
    expect(await downloads[0]!.text()).toBe('edited')
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
    expect(await asksToClose()).toBe(false)
  })

  it('are safe after downloading the folder they were moved to', async () => {
    await openEdited()
    await move(['a.txt'], 'sub')
    await files.downloadItems([entry('sub')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('still count when another file with the old name is deleted', async () => {
    await openEdited()
    await move(['a.txt'], 'sub')
    await files.openUploads([text('a.txt', 'a')])
    await files.remove([entry('a.txt')])
    expect(files.unsaved.value).toBe(true)
    expect(await asksToClose()).toBe(true)
  })

  it('stay right when only a part could be moved', async () => {
    await openEdited()
    await files.openUploads([text('b.txt', 'b')])
    await files.saveFile(new File(['edited b'], 'b.txt'))
    // A folder can't go inside itself, so only a.txt moves.
    await move(['sub', 'a.txt'], 'sub')
    expect(files.notice.value?.failures).toHaveLength(1)
    await files.downloadItems([entry('sub')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(true)
    await files.downloadItems([entry('b.txt')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('stay right after renaming the file or its folder', async () => {
    await openEdited()
    await renameTo('a.txt', 'A.txt')
    await move(['A.txt'], 'sub')
    await renameTo('sub', 'other')
    expect(files.unsaved.value).toBe(true)
    await files.downloadItems([entry('other')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('stop counting after deleting, and count again after undo under a new name', async () => {
    await openEdited()
    await files.remove([entry('a.txt')])
    expect(files.unsaved.value).toBe(false)
    const undo = files.notice.value!.action!.run
    await files.openUploads([text('a.txt', 'another')])
    undo()
    await vi.waitFor(() => expect(names()).toEqual(['a (2).txt', 'a.txt', 'sub']))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    expect(files.unsaved.value).toBe(true)
    await files.downloadItems([entry('a.txt')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(true)
    await files.downloadItems([entry('a (2).txt')])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('stop counting when the working copy is closed', async () => {
    await openEdited()
    const closing = files.removeLocation(files.current.value!)
    await answer()
    await closing
    expect(files.locations.value).toEqual([])
    expect(files.unsaved.value).toBe(false)
  })
})

describe('other changes that are not downloaded yet', () => {
  const [plain, other] = [text('a.txt', 'a'), text('b.txt', 'b')]

  async function createFolder(name: string) {
    const making = files.createFolder()
    await answer(name)
    await making
  }

  async function folderAt(name: string) {
    const found = entry(name)
    if (found.kind !== 'directory') throw new Error('Not a folder')
    return found.open()
  }

  /** Expects a warning until this item is downloaded. */
  async function expectToKeep(name: string) {
    expect(files.unsaved.value).toBe(true)
    const closing = files.removeLocation(files.current.value!)
    await answer(null)
    await closing
    await files.downloadItems([entry(name)])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  }

  it('#6 warns when a working copy has a new zip', async () => {
    await files.openUploads([plain, other])
    const zipping = files.createZip([entry('a.txt')])
    await answer('new.zip')
    await zipping
    expect(names()).toContain('new.zip')
    await expectToKeep('new.zip')
  })

  it('counts extracted files', async () => {
    await files.openUploads([await makeZip('a.zip', { 'a.txt': 'a', 'sub/b.txt': 'b' }), plain])
    await files.extract(entry('a.zip') as FileEntry, files.here.value!, files.path.value[0]!)
    await expectToKeep('a')
  })

  it('counts what is copied out of a zip', async () => {
    await files.openUploads([await makeZip('a.zip', { 'in.txt': 'in' })])
    const level = files.path.value[0]!
    await files.transfer('copy', [entry('in.txt')], level.folder, level)
    await files.goUp(0)
    await expectToKeep('in.txt')
  })

  it('counts renamed files', async () => {
    await files.openUploads([plain, other])
    const renaming = files.rename(entry('a.txt'))
    await answer('A.txt')
    await renaming
    await expectToKeep('A.txt')
  })

  it('counts moved files, and only those', async () => {
    await files.openUploads([plain, other])
    await createFolder('sub')
    await files.transfer('move', [entry('a.txt')], await folderAt('sub'), files.path.value[0]!)
    await files.downloadItems([entry('b.txt')])
    await files.confirmDownloads()
    await expectToKeep('sub')
  })

  it('counts a copy of an unchanged file, until the copy itself is downloaded', async () => {
    await files.openUploads([plain, other])
    await createFolder('sub')
    await files.transfer('copy', [entry('a.txt')], await folderAt('sub'), files.path.value[0]!)
    // The contents are not new, so it is not shown as edited.
    expect(files.editedHere.value.size).toBe(0)
    await files.downloadItems([entry('a.txt')])
    await expectToKeep('sub')
  })

  it('does not count a copy from or to this PC', async () => {
    disk.write('c.txt', 'c')
    await openDisk()
    const onDisk = files.path.value[0]!
    await files.openUploads([plain, other])
    const copies = files.path.value[0]!
    await files.transfer('copy', [entry('a.txt')], onDisk.folder, onDisk)
    expect(files.unsaved.value).toBe(false)
    await files.goTo(files.locations.value.find(({ onDisk }) => onDisk)!)
    await files.transfer('copy', [entry('c.txt')], copies.folder, copies)
    expect(files.unsaved.value).toBe(false)
  })

  it('is settled by downloading everything', async () => {
    await files.openUploads([plain, other])
    await createFolder('sub')
    await files.transfer('move', [entry('a.txt')], await folderAt('sub'), files.path.value[0]!)
    const zipping = files.createZip([entry('b.txt')])
    await answer('new.zip')
    await zipping
    await files.downloadItems(files.entries.value)
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('does not warn after only viewing, deleting or making an empty folder', async () => {
    await files.openUploads([plain, other])
    await files.open(entry('a.txt'))
    expect(files.unsaved.value).toBe(false)
    await createFolder('sub')
    expect(files.unsaved.value).toBe(false)
    await files.remove([entry('a.txt')])
    expect(files.unsaved.value).toBe(false)
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(names()).toContain('a.txt'))
    expect(files.unsaved.value).toBe(false)
  })

  it('does not count changes on this PC', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    const renaming = files.rename(entry('a.txt'))
    await answer('c.txt')
    await renaming
    expect(files.unsaved.value).toBe(false)
  })
})

describe('a download that may not have arrived', () => {
  async function openEdited(name = 'a.txt') {
    await files.openUploads([text(name, 'old')])
    await files.saveFile(new File(['edited'], name))
  }

  it('keeps the warning until the person says that it is there', async () => {
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    expect(downloads).toHaveLength(1)
    expect(files.notice.value).toBeNull()
    expect(files.downloadsToCheck.value).toEqual(['a.txt'])
    expect(files.unsaved.value).toBe(true)

    const closing = files.removeLocation(files.current.value!)
    expect((await answer(null)).question.body).toContain('Close only when a.txt')
    await closing

    await files.confirmDownloads()
    expect(files.downloadsToCheck.value).toEqual([])
    expect(files.unsaved.value).toBe(false)
  })

  it('keeps the warning and explains when it is not there', async () => {
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    files.denyDownloads()
    expect(files.notice.value?.kind).toBe('problem')
    expect(files.notice.value?.text).toContain('Add folder')
    expect(files.downloadsToCheck.value).toEqual([])
    expect(files.unsaved.value).toBe(true)
  })

  it('works for several files', async () => {
    await openEdited('a.txt')
    await openEdited('b.txt')
    await files.downloadItems(files.entries.value)
    expect(files.downloadsToCheck.value).toEqual(['Opened files.zip'])
    expect(files.unsaved.value).toBe(true)
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('works for "Save and download zip"', async () => {
    await files.openUploads([await makeZip('a.zip', { 'in.txt': 'old' })])
    await files.open(entry('in.txt'))
    await files.saveFile(new File(['edited'], 'in.txt'))
    await files.saveZip()
    expect(files.notice.value).toBeNull()
    expect(files.downloadsToCheck.value).toEqual(['a.zip'])
    expect(files.unsaved.value).toBe(true)
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(false)
  })

  it('does not settle a version that was saved after the download', async () => {
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    await files.saveFile(new File(['newer'], 'a.txt'))
    expect(files.downloadsToCheck.value).toEqual([])
    await files.confirmDownloads()
    expect(files.unsaved.value).toBe(true)
  })

  it('asks about every download that has no answer yet', async () => {
    await openEdited('a.txt')
    await openEdited('b.txt')
    await files.downloadItems([entry('a.txt')])
    await files.downloadItems([entry('b.txt')])
    expect(files.downloadsToCheck.value).toEqual(['a.txt', 'b.txt'])
  })

  it('asks nothing when there is nothing to lose', async () => {
    await files.openUploads([text('a.txt', 'a')])
    await files.downloadItems([entry('a.txt')])
    expect(files.downloadsToCheck.value).toEqual([])
    expect(files.notice.value?.text).toBe('Downloading a.txt.')
  })
})

describe('saving with the dialog of the browser', () => {
  /** Lets the dialog pick a file on the disk, or fail. Like the browser, it empties that file. */
  function offerDialog(error?: string) {
    const picker = vi.fn(async ({ suggestedName }: { suggestedName: string }) => {
      if (error) throw new DOMException('No dialog', error)
      disk.write(suggestedName, '')
      return disk.root.getFileHandle(suggestedName)
    })
    Object.assign(window, { showSaveFilePicker: picker })
    return picker
  }

  async function openEdited(name = 'a.txt') {
    await files.openUploads([text(name, 'old')])
    await files.saveFile(new File(['edited'], name))
  }

  async function openEditedZip() {
    await files.openUploads([await makeZip('a.zip', { 'in.txt': 'old' })])
    await files.open(entry('in.txt'))
    await files.saveFile(new File(['edited'], 'in.txt'))
  }

  it('knows that the file was saved, so it asks nothing', async () => {
    const picker = offerDialog()
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    expect(picker).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: 'a.txt' }))
    expect(disk.contents()).toEqual({ 'a.txt': 'edited' })
    expect(downloads).toEqual([])
    expect(files.notice.value).toMatchObject({ kind: 'done', text: 'Saved a.txt.' })
    expect(files.downloadsToCheck.value).toEqual([])
    expect(files.unsaved.value).toBe(false)
  })

  it('opens one dialog for several files', async () => {
    const picker = offerDialog()
    await openEdited('a.txt')
    await openEdited('b.txt')
    await files.downloadEdited()
    expect(picker).toHaveBeenCalledOnce()
    expect(Object.keys(disk.contents())).toEqual(['Opened files.zip'])
    expect(files.unsaved.value).toBe(false)
  })

  it('changes nothing after cancelling', async () => {
    offerDialog('AbortError')
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    expect(files.notice.value).toBeNull()
    expect(downloads).toEqual([])
    expect(files.downloadsToCheck.value).toEqual([])
    expect(files.unsaved.value).toBe(true)
  })

  it('saves a zip, and leaves it as it was after cancelling', async () => {
    offerDialog('AbortError')
    await openEditedZip()
    await files.saveZip()
    expect(files.archiveChanged.value).toBe(true)
    expect(files.notice.value).toBeNull()

    offerDialog()
    await files.saveZip()
    expect(files.archiveChanged.value).toBe(false)
    expect(files.unsaved.value).toBe(false)
    expect(disk.contents()['a.zip']).toContain('PK')
  })

  it.each(['write', 'close'] as const)('says so when the %s fails, and keeps the warning', async (step) => {
    offerDialog()
    disk.fail(step, 'a.txt', 'QuotaExceededError')
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    expect(files.notice.value).toMatchObject({ kind: 'problem', text: expect.stringContaining('a.txt') })
    expect(files.unsaved.value).toBe(true)
    expect(downloads).toEqual([])
  })

  it('downloads and asks when the browser blocks the dialog or the writing', async () => {
    offerDialog('SecurityError')
    await openEdited()
    await files.downloadItems([entry('a.txt')])
    offerDialog()
    disk.fail('create', 'a.txt', 'NotAllowedError')
    await files.downloadItems([entry('a.txt')])
    expect(downloads).toHaveLength(2)
    expect(files.downloadsToCheck.value).toEqual(['a.txt'])
    expect(files.unsaved.value).toBe(true)
  })

  it('reads everything before the dialog, because that can empty the original', async () => {
    const order: string[] = []
    const picker = offerDialog()
    picker.mockImplementationOnce(async () => {
      order.push('dialog')
      throw new DOMException('Cancelled', 'AbortError')
    })
    const reading = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(async () => {
      order.push('read')
      return new ArrayBuffer(0)
    })
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b')])
    order.length = 0
    await files.downloadItems([entry('a.txt')])
    reading.mockRestore()
    expect(order).toEqual(['read', 'dialog'])
  })

  it('asks for a new click when preparing took too long', async () => {
    const picker = offerDialog()
    vi.stubGlobal('navigator', { userActivation: { isActive: false } })
    await openEdited()
    const saving = files.downloadItems([entry('a.txt')])
    await vi.waitFor(() => expect(dialogs.question.value).not.toBeNull())
    expect(picker).not.toHaveBeenCalled()
    expect((await answer()).question.title).toBe('a.txt is ready')
    await saving
    vi.unstubAllGlobals()
    expect(disk.contents()).toEqual({ 'a.txt': 'edited' })
  })

  it('warns about suspicious files before the dialog opens', async () => {
    const picker = offerDialog()
    await files.openUploads([await makeZip('a.zip', { 'invoice.pdf.exe': 'x' })])
    const refused = files.downloadItems([entry('invoice.pdf.exe')])
    await answer(null)
    await refused
    expect(picker).not.toHaveBeenCalled()
  })
})

describe('replacing an original', () => {
  /** Like a file on this PC: it can't be read after another file took its place. */
  function original(file: File) {
    let isReplaced = false
    const { arrayBuffer } = File.prototype
    file.arrayBuffer = async () => {
      if (isReplaced) throw new DOMException('Changed', 'NotReadableError')
      return arrayBuffer.call(file)
    }
    return { file: fileEntry(file), replace: () => (isReplaced = true) }
  }

  const contentsOf = async (name: string) => {
    const file = await (entry(name) as FileEntry).read()
    return new TextDecoder().decode(await file.arrayBuffer())
  }

  async function renameTo(from: string, to: string) {
    const renaming = files.rename(entry(from))
    await answer(to)
    await renaming
  }

  it('keeps a renamed file that was not downloaded yet', async () => {
    const { file, replace } = original(new File(['old'], 'a.txt'))
    await files.openUploads([file, text('b.txt', 'b')])
    await renameTo('a.txt', 'backup.txt')
    const showSaveFilePicker = vi.fn(async () => {
      replace()
      throw new DOMException('Cancelled', 'AbortError')
    })
    Object.assign(window, { showSaveFilePicker })
    await files.downloadItems([entry('b.txt')])
    expect(showSaveFilePicker).toHaveBeenCalledOnce()
    expect(await contentsOf('backup.txt')).toBe('old')
  })

  it.each(['large', 'unreadable'])('downloads without the dialog when other work is too %s to keep', async (why) => {
    const { file, replace } = original(new File(['old'], 'a.txt'))
    const size = why === 'large' ? 600 * 1024 * 1024 : 3
    await files.openUploads([{ ...file, size }, text('b.txt', 'b')])
    await renameTo('a.txt', 'backup.txt')
    if (why === 'unreadable') replace()
    const showSaveFilePicker = vi.fn()
    Object.assign(window, { showSaveFilePicker })
    await files.downloadItems([entry('b.txt')])
    expect(showSaveFilePicker).not.toHaveBeenCalled()
    expect(downloads.map(({ name }) => name)).toEqual(['b.txt'])
  })

  it('does not read files without changes', async () => {
    const reading = vi.fn(async () => new File(['a'], 'a.txt'))
    await files.openUploads([{ ...text('a.txt', 'a'), read: reading }, text('b.txt', 'b')])
    Object.assign(window, { showSaveFilePicker: vi.fn() })
    await files.downloadItems([entry('b.txt')])
    expect(reading).not.toHaveBeenCalled()
  })

  it('explains why a zip can not be saved, and keeps its edits', async () => {
    await files.openUploads([await makeZip('a.zip', { 'in.txt': 'old', 'other.txt': 'other' })])
    await files.open(entry('in.txt'))
    await files.saveFile(new File(['edited'], 'in.txt'))
    Object.assign(entry('other.txt'), {
      read: async () => {
        throw new DOMException('Changed', 'NotReadableError')
      },
    })
    await files.saveZip()
    expect(files.notice.value?.failures?.[0]?.reason).toContain('The original on this PC may have been')
    expect(files.archiveChanged.value).toBe(true)
    await files.downloadItems([entry('in.txt')])
    expect(await downloads[0]!.text()).toBe('edited')
  })
})

describe('showing what is not downloaded', () => {
  async function saveIn(name: string, content = 'edited') {
    await files.open(entry(name))
    await files.saveFile(new File([content], name))
    await files.closeFile()
  }

  /** a.txt and sub/a.txt are edited, b.txt is not. */
  async function openTree() {
    const file = (path: string) =>
      Object.defineProperty(new File(['old'], path.split('/').at(-1)!), 'webkitRelativePath', { value: path })
    await files.openFolderCopy(['Docs/a.txt', 'Docs/b.txt', 'Docs/sub/a.txt'].map(file))
    await saveIn('a.txt', 'top')
    await files.open(entry('sub'))
    await saveIn('a.txt', 'below')
    await files.goUp(0)
  }

  it('marks edited files and the folders they are in', async () => {
    await openTree()
    expect([...files.editedHere.value].sort()).toEqual(['a.txt', 'sub'])
    expect(files.editedIn(files.current.value)).toHaveLength(2)
    await files.open(entry('sub'))
    expect([...files.editedHere.value]).toEqual(['a.txt'])
  })

  it('downloads every edited file with its folder, and nothing else', async () => {
    await openTree()
    await files.downloadEdited()
    expect(downloads.map(({ name }) => name)).toEqual(['Docs.zip'])
    const zipped = await new ZipReader(new BlobReader(downloads[0]!)).getEntries()
    const paths = zipped.filter(({ directory }) => !directory).map(({ filename }) => filename)
    expect(paths.sort()).toEqual(['a.txt', 'sub/a.txt'])
    expect(files.editedHere.value.size).toBe(2)
    await files.confirmDownloads()
    expect(files.editedHere.value.size).toBe(0)
    expect(files.editedIn(files.current.value)).toEqual([])
  })

  it('downloads one edited file as itself, also from a folder', async () => {
    await openTree()
    await files.downloadItems([entry('a.txt')])
    await files.confirmDownloads()
    await files.downloadEdited()
    expect(downloads[1]!.name).toBe('a.txt')
    expect(await downloads[1]!.text()).toBe('below')
  })

  it('follows the file after renaming, moving, deleting and undo', async () => {
    await openTree()
    const renaming = files.rename(entry('a.txt'))
    await answer('c.txt')
    await renaming
    expect([...files.editedHere.value].sort()).toEqual(['c.txt', 'sub'])
    const sub = entry('sub')
    if (sub.kind !== 'directory') throw new Error('Not a folder')
    await files.transfer('move', [entry('c.txt'), entry('b.txt')], await sub.open(), files.path.value[0]!)
    expect([...files.editedHere.value]).toEqual(['sub'])
    await files.open(entry('sub'))
    // b.txt only moved, so its contents are not new.
    expect([...files.editedHere.value].sort()).toEqual(['a.txt', 'c.txt'])
    await files.remove([entry('c.txt')])
    expect([...files.editedHere.value]).toEqual(['a.txt'])
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect([...files.editedHere.value].sort()).toEqual(['a.txt', 'c.txt']))
  })

  it('is settled by a copy to a folder on this PC, unless that fails', async () => {
    await openDisk()
    const level = files.path.value[0]!
    await openTree()
    await files.transfer('copy', [entry('sub')], level.folder, level)
    expect(disk.contents()).toEqual({ 'sub/a.txt': 'below' })
    expect([...files.editedHere.value]).toEqual(['a.txt'])
    disk.fail('write', 'a.txt', 'QuotaExceededError')
    await files.transfer('copy', [entry('a.txt')], level.folder, level)
    expect([...files.editedHere.value]).toEqual(['a.txt'])
    expect(files.unsaved.value).toBe(true)
  })

  it('is not used for files on this PC', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    await saveIn('a.txt')
    expect(files.editedHere.value.size).toBe(0)
    expect(files.editedIn(files.current.value)).toEqual([])
  })
})
