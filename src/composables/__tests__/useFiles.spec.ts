// @vitest-environment node
import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeDisk, goneFile } from '@/lib/__tests__/fakeDisk'
import { filesIn } from '@/lib/edits'
import { fileEntry, type FileEntry, type Folder, MemoryFolder } from '@/lib/folders'
import { TRASH } from '@/lib/trash'
import { OLD_ZIPS, oldZipFile } from '@/lib/__tests__/oldZips'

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

interface FakeArchive {
  password: string
  hidesNames?: boolean
  files: Record<string, string>
  links?: number
  failed?: { path: string; problem: string }[]
}

const unpacked = vi.hoisted(() => ({ archive: null as unknown, ready: Promise.resolve(), started: 0, ended: 0 }))

/** Answers like 7-Zip, for the archive in `unpacked`. */
vi.mock('@/lib/sevenZip.worker?worker&inline', () => ({
  default: class {
    onmessage?: (event: { data: unknown }) => void
    constructor() {
      unpacked.started++
    }
    postMessage(request: { password: string }) {
      const { password, hidesNames, files, links = 0, failed = [] } = unpacked.archive as FakeArchive
      const contents = Object.entries(files).map(([name, content]) => ({
        path: [name],
        file: new File([content], name),
      }))
      const data =
        request.password === password
          ? { status: 'done', files: contents, folders: [], links, failed }
          : { status: 'password', hidesNames }
      unpacked.ready.then(() => this.onmessage?.({ data }))
    }
    terminate() {
      unpacked.ended++
    }
  },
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
  // Reading an archive first can take longer than the usual second on a busy PC.
  const question = await vi.waitFor(() => {
    if (!dialogs.question.value) throw new Error('No question')
    return dialogs.question.value
  }, 4000)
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

describe('system files of other computers', () => {
  const MAC = { 'work/a.jpg': 'a', 'work/.DS_Store': 'x', '__MACOSX/work/._a.jpg': 'x' }
  const pathsIn = async (folder: Folder) =>
    (await filesIn(await folder.list())).map(({ file, path }) => [...path, file.name].join('/')).sort()

  it('are left out when extracting, and shown in the archive', async () => {
    await files.openUploads([await makeZip('mac.zip', MAC)])
    await vi.waitFor(() => expect(files.systemFiles.value).toHaveLength(2))
    const target = new MemoryFolder('target')
    await files.extract(null, target, files.path.value[0]!)
    expect(await pathsIn(target)).toEqual(['mac/work/a.jpg'])
    expect(await target.descend(['mac']).names()).toEqual(['work'])
    expect(files.notice.value?.text).toBe('Extracted to “mac”. Left out 2 system files.')
  })

  it('are left out of a new zip and a download, but not of a move', async () => {
    disk.write('work/a.jpg', 'a')
    disk.write('work/Thumbs.db', 'x')
    disk.write('sub/b.txt', 'b')
    await openDisk()
    const zipping = files.createZip([entry('work')])
    await answer('new.zip')
    await zipping
    expect(files.notice.value?.text).toBe('Created new.zip. Left out 1 system file.')
    await files.downloadItems([entry('work')])
    expect(files.notice.value?.text).toBe('Downloading work. Left out 1 system file.')
    await files.open(entry('new.zip'))
    expect(await pathsIn(files.here.value!)).toEqual(['work/a.jpg'])

    await files.goUp(0)
    const sub = entry('sub')
    if (sub.kind !== 'directory') throw new Error('Not a folder')
    await files.transfer('move', [entry('work')], await sub.open(), files.path.value[0]!)
    expect(disk.contents()).toMatchObject({ 'sub/work/a.jpg': 'a', 'sub/work/Thumbs.db': 'x' })
  })
})

describe('a zip in parts', () => {
  const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789'
  /** Text that hardly gets smaller in a zip. */
  const noise = (length: number) =>
    Array.from({ length }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('')

  async function zipInParts(items: string[], partSize: number) {
    const zipping = files.createZip(items.map(entry))
    const question = await vi.waitFor(() => dialogs.question.value ?? Promise.reject(new Error('No question')))
    question.zip!.partSize = partSize
    const sizes = await question.zip!.loadSizes()
    question.answer('Photos')
    await zipping
    return sizes
  }

  it('gets numbered names, and a large file becomes pieces that can be joined', async () => {
    const film = noise(9000)
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) disk.write(name, noise(4000))
    disk.write('film.mp4', film)
    await openDisk()
    const sizes = await zipInParts(['a.jpg', 'b.jpg', 'c.jpg', 'film.mp4'], 4000)
    expect(sizes).toContainEqual({ name: 'film.mp4', size: 9000 })
    expect(files.notice.value?.text).toMatch(/^Created 3 zips\. Cut into pieces: film\.mp4\./)
    expect(names()).toEqual(expect.arrayContaining(['Photos 1 of 3.zip', 'Photos 3 of 3.zip', 'film.mp4.001', 'film.mp4.003']))
    expect(names()).not.toContain('Photos.zip')

    await disk.root.removeEntry('film.mp4')
    await files.refresh()
    await files.joinPieces(entry('film.mp4.002'))
    expect(files.notice.value?.text).toBe('Joined the pieces into film.mp4.')
    expect(disk.contents()).toMatchObject({ 'film.mp4': film })
  })

  it('stays one zip when it fits', async () => {
    disk.write('a.jpg', noise(1000))
    await openDisk()
    await zipInParts(['a.jpg'], 4000)
    expect(files.notice.value?.text).toBe('Created Photos.zip.')
  })

  it('tells to join the pieces first when one of them is opened', async () => {
    disk.write('movie.zip.001', 'PK')
    disk.write('movie.part1.rar', 'Rar!')
    await openDisk()
    await files.open(entry('movie.zip.001'))
    expect(files.notice.value?.text).toContain('This is a piece of a larger file. Select it, and choose “Join pieces” first.')
    await files.open(entry('movie.part1.rar'))
    expect(files.notice.value?.text).toContain('This is part 1 of a split archive.')
  })

  it('is not joined when a piece is missing or not complete', async () => {
    disk.write('film.mp4.001', 'abc')
    disk.write('film.mp4.003', 'a')
    await openDisk()
    await files.joinPieces(entry('film.mp4.001'))
    expect(files.notice.value?.text).toBe('Not all pieces are here. Missing: film.mp4.002.')
    disk.write('film.mp4.002', 'ab')
    await files.refresh()
    await files.joinPieces(entry('film.mp4.001'))
    expect(names()).not.toContain('film.mp4')
    disk.write('film.mp4.002', 'abc')
    disk.write('film.mp4.003', 'abc')
    await files.refresh()
    await files.joinPieces(entry('film.mp4.001'))
    expect(files.notice.value?.text).toMatch(/^Joined the pieces into film\.mp4\. The last piece is as large/)
  })
})

describe('leaving out suspicious files', () => {
  const openRisky = async () =>
    files.openUploads([
      await makeZip('risk.zip', { 'invoice.pdf.exe': 'x', 'a.txt': 'a', 'sub/b.txt': 'b', 'sub/run.exe': 'x', 'only/tool.exe': 'x' }),
    ])
  const pathsIn = async (folder: Folder) =>
    (await filesIn(await folder.list())).map(({ file, path }) => [...path, file.name].join('/')).sort()

  it('extracts everything else, also from subfolders', async () => {
    await openRisky()
    const target = new MemoryFolder('target')
    const extracting = files.extract(null, target, files.path.value[0]!)
    const { question } = await answer()
    expect(question).toMatchObject({ confirm: 'Leave out 3 files', alternative: { label: 'Extract everything' } })
    expect(question.danger).toBeFalsy()
    await extracting
    expect(await pathsIn(target)).toEqual(['risk/a.txt', 'risk/sub/b.txt'])
    expect(await target.descend(['risk']).names()).toContain('only')
    expect(files.notice.value?.text).toBe('Extracted to “risk”. Left out 3 suspicious files.')
  })

  it('extracts everything when that is chosen', async () => {
    await openRisky()
    const target = new MemoryFolder('target')
    const extracting = files.extract(null, target, files.path.value[0]!)
    await answer('everything')
    await extracting
    expect(await pathsIn(target)).toHaveLength(5)
    expect(files.notice.value?.text).toBe('Extracted to “risk”.')
  })

  it('downloads and copies without them', async () => {
    await openRisky()
    const downloading = files.downloadItems([entry('a.txt'), entry('invoice.pdf.exe')])
    await answer()
    await downloading
    expect(downloads.map(({ name }) => name)).toEqual(['a.txt'])
    expect(files.notice.value?.text).toBe('Downloading a.txt. Left out 1 suspicious file.')

    const target = (await files.addDiskFolder())!.folder
    const copying = files.transfer('copy', [entry('sub')], target, files.path.value[0]!)
    expect((await answer()).question.alternative?.label).toBe('Copy everything')
    await copying
    expect(disk.contents()).toEqual({ 'sub/b.txt': 'b' })
  })

  it('also says which names changed', async () => {
    await files.openUploads([await makeZip('risk.zip', { README: '1', readme: '2', 'run.exe': 'x' })])
    const target = (await files.addDiskFolder())!.folder
    const extracting = files.extract(null, target, files.path.value[0]!)
    await answer()
    await extracting
    expect(files.notice.value?.text).toBe(
      'Extracted to “risk”. 1 name was changed: “risk/readme (2)”. Left out 1 suspicious file.',
    )
  })

  it('still offers a zip for a name that loses its dot', async () => {
    await files.openUploads([await makeZip('risk.zip', { '.env': 'secret', 'run.exe': 'x' })])
    const downloading = files.downloadItems([entry('.env'), entry('run.exe')])
    await answer()
    await downloading
    expect(files.notice.value?.text).toMatch(/Left out 1 suspicious file\.$/)
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads.map(({ name }) => name)).toEqual(['.env', 'env.zip']))
  })

  it('does not lose a file that is left out of a move', async () => {
    await openRisky()
    const target = (await files.addDiskFolder())!.folder
    const folderMove = files.transfer('move', [entry('sub')], target, files.path.value[0]!)
    expect((await answer(null)).question.alternative).toBeUndefined()
    await folderMove
    const move = files.transfer('move', [entry('a.txt'), entry('invoice.pdf.exe')], target, files.path.value[0]!)
    await answer()
    await move
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
    expect(names()).toContain('invoice.pdf.exe')
  })

  it('offers no other way when nothing would be left', async () => {
    await openRisky()
    const downloading = files.downloadItems([entry('only')])
    const { question } = await answer(null)
    expect(question).toMatchObject({ confirm: 'Continue anyway', danger: true })
    expect(question.alternative).toBeUndefined()
    await downloading
  })
})

describe('the warning above an archive', () => {
  const warned = () => files.archiveRisks.value.findings.map(({ path }) => path)

  it('follows deleting, undo, renaming and adding', async () => {
    await files.openUploads([await makeZip('risk.zip', { 'setup.exe': 'x', 'a.txt': 'a', 'sub/b.txt': 'b' })])
    await vi.waitFor(() => expect(warned()).toEqual(['setup.exe']))
    await files.remove([entry('setup.exe')])
    await vi.waitFor(() => expect(warned()).toEqual([]))
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(warned()).toEqual(['setup.exe']))

    const renaming = files.rename(entry('setup.exe'))
    await answer('tool.exe')
    await renaming
    await vi.waitFor(() => expect(warned()).toEqual(['tool.exe']))

    await files.open(entry('sub'))
    await files.addEntries([text('evil.pdf.exe', 'x')])
    await vi.waitFor(() => expect(warned()).toEqual(['sub/evil.pdf.exe', 'tool.exe']))
  })
})

const readZip = async (file: File, password?: string) => {
  const found: Record<string, string> = {}
  for (const item of await new ZipReader(new BlobReader(file), { password }).getEntries()) {
    if (item.directory) continue
    expect(item).toMatchObject({ encrypted: !!password, zipCrypto: false })
    found[item.filename] = await (await item.getData(new BlobWriter())).text()
  }
  return found
}

describe('an archive with very many files', () => {
  it('says that not everything was checked, also before extracting', { timeout: 60_000 }, async () => {
    const many = Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`${index}.txt`, 'x']))
    await files.openUploads([await makeZip('many.zip', many)])
    await vi.waitFor(() => expect(files.archiveRisks.value).toEqual({ findings: [], checkedOnly: 2000 }), 30_000)
    const extracting = files.extract(null, new MemoryFolder('target'), files.path.value[0]!)
    await vi.waitFor(() => expect(dialogs.question.value).toBeTruthy(), 30_000)
    const { question } = await answer(null)
    expect(question.title).toBe('Not every file was checked')
    expect(question.body).toContain('The contents of only the first 2000 files were checked.')
    await extracting
  })
})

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

describe('text that is not saved', () => {
  beforeEach(async () => {
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b'), await makeZip('c.zip', { 'c.txt': 'c' })])
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
  })
  const isKept = () => files.opened.value?.name === 'a.txt' && files.editorChanged.value
  const noQuestion = () => dialogs.question.value === null

  it('stays marked when the action is cancelled after discarding', async () => {
    for (const start of [() => files.createZip([entry('a.txt')]), () => files.rename(entry('a.txt'))]) {
      const action = start()
      await answer()
      expect(isKept()).toBe(true)
      await answer(null)
      await action
      expect(isKept()).toBe(true)
    }
  })

  it('is not touched by deleting, renaming, moving or zipping another file', async () => {
    const renaming = files.rename(entry('b.txt'))
    expect((await answer('d.txt')).question.title).toContain('b.txt')
    await renaming
    const zipping = files.createZip([entry('d.txt')])
    expect((await answer('d.zip')).question.input).toBeDefined()
    await zipping
    const making = files.createFolder()
    await answer('sub')
    await making
    const [level] = files.path.value
    const target = entry('sub')
    if (target.kind !== 'directory') throw new Error('Not a folder')
    await files.transfer('copy', [entry('d.txt')], await target.open(), level!)
    await files.remove([entry('d.txt')])
    expect(names()).toEqual(['a.txt', 'c.zip', 'd.zip', 'sub'])
    expect(noQuestion()).toBe(true)
    expect(isKept()).toBe(true)
  })

  it('is no longer shown after it was really discarded', async () => {
    const zipping = files.createZip([entry('a.txt')])
    await answer()
    await answer('a.zip')
    await zipping
    expect(files.opened.value).toBeNull()
    expect(files.editorChanged.value).toBe(false)
  })

  it('is asked about once when a zip or another file opens', async () => {
    const opening = files.open(entry('c.zip'))
    await answer()
    await opening
    expect(files.archive.value?.name).toBe('c.zip')
    expect(noQuestion()).toBe(true)

    await files.open(entry('c.txt'))
    files.editorChanged.value = true
    const adding = files.openUploads([text('e.txt', 'e')])
    await answer()
    await adding
    expect(files.opened.value?.name).toBe('e.txt')
    expect(noQuestion()).toBe(true)
  })
})

describe('downloading or extracting text that is not saved', () => {
  /** Opens a.txt, which has typed text that saving puts in the file. */
  async function typeIn(content: string) {
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    files.saveOpened.value = () => files.saveFile(async () => new File([content], 'a.txt'))
  }
  const contents = async (file: File) => {
    const found: Record<string, string> = {}
    for (const item of await new ZipReader(new BlobReader(file)).getEntries()) {
      if (!item.directory) found[item.filename] = await (await item.getData(new BlobWriter())).text()
    }
    return found
  }

  it('saves it first, for one file and for a zip', async () => {
    await files.openUploads([text('a.txt', 'old'), text('b.txt', 'b')])
    await typeIn('new')
    const downloading = files.downloadItems([entry('a.txt')])
    expect((await answer()).question.title).toContain('a.txt')
    await downloading
    expect(await downloads[0]!.text()).toBe('new')
    expect(files.editorChanged.value).toBe(false)

    await typeIn('newer')
    const zipping = files.downloadItems([entry('a.txt'), entry('b.txt')])
    await answer()
    await zipping
    expect(await contents(downloads[1]!)).toEqual({ 'a.txt': 'newer', 'b.txt': 'b' })
  })

  it('stops when that is cancelled or fails', async () => {
    await files.openUploads([text('a.txt', 'old'), text('b.txt', 'b')])
    await typeIn('new')
    for (const [value, save] of [[null, files.saveOpened.value], ['', async () => false]] as const) {
      files.saveOpened.value = save
      const downloading = files.downloadItems([entry('a.txt')])
      await answer(value)
      await downloading
    }
    expect(downloads).toEqual([])
    expect(files.editorChanged.value).toBe(true)
  })

  it('asks nothing for other files', async () => {
    await files.openUploads([text('a.txt', 'old'), text('b.txt', 'b')])
    await typeIn('new')
    await files.downloadItems([entry('b.txt')])
    expect(await downloads[0]!.text()).toBe('b')
    expect(files.editorChanged.value).toBe(true)
  })

  it('saves it before all of the zip is extracted', async () => {
    await openDisk()
    const [level] = files.path.value
    await files.openUploads([await makeZip('box.zip', { 'a.txt': 'old' })])
    await typeIn('new')
    const extracting = files.extract(null, level!.folder, level!)
    expect((await answer()).question.confirm).toBe('Save and extract')
    await extracting
    expect(disk.contents()).toEqual({ 'box/a.txt': 'new' })
  })

  it('saves it before the edited files are downloaded', async () => {
    await files.openUploads([text('a.txt', 'old')])
    await files.saveFile(new File(['edited'], 'a.txt'))
    await typeIn('newer')
    const downloading = files.downloadEdited()
    await answer()
    await downloading
    expect(await downloads[0]!.text()).toBe('newer')
  })
})

describe('a folder where the browser blocks changes', () => {
  async function openBlocked() {
    disk.write('a.txt', 'old')
    await openDisk()
    disk.permission = disk.answer = 'denied'
  }
  const typed = async () => new File(['typed'], 'a.txt')

  it('says so before anything is asked', async () => {
    await openBlocked()
    const target = entry('a.txt')
    for (const start of [
      () => files.createFolder(),
      () => files.rename(target),
      () => files.remove([target], true),
      () => files.createZip([target]),
      () => files.addEntries([text('b.txt', 'b')]),
      () => files.savePdfCopy('a.pdf', typed),
    ]) {
      files.notice.value = null
      await start()
      expect(files.notice.value).toMatchObject({ kind: 'problem', text: expect.stringContaining('administrator') })
      expect(dialogs.question.value).toBeNull()
    }
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
    expect(await files.isBlocked(files.here.value)).toBe(true)
  })

  it('still lets typed text be downloaded', async () => {
    await openBlocked()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    files.saveOpened.value = () => files.saveFile(typed)
    files.makeOpened.value = typed
    await files.downloadItems([entry('a.txt')])
    expect(await downloads[0]!.text()).toBe('typed')
    expect(files.editorChanged.value).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
  })

  it('gives the typed text too when access is refused, but not when the question is cancelled', async () => {
    await openBlocked()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    files.saveOpened.value = async () => false
    files.makeOpened.value = typed
    disk.permission = 'prompt'
    for (const value of [null, '']) {
      const downloading = files.downloadItems([entry('a.txt')])
      await answer(value)
      await downloading
      expect(downloads).toHaveLength(value === null ? 0 : 1)
    }
    expect(await downloads[0]!.text()).toBe('typed')
  })

  it('names what still works when folders can not be opened', async () => {
    vi.stubGlobal('window', {
      showDirectoryPicker: async () => {
        throw new DOMException('Blocked', 'NotAllowedError')
      },
    })
    expect(await files.addDiskFolder()).toBeNull()
    expect(files.notice.value?.text).toContain('Open files')
    expect(files.notice.value?.text).toContain('View folder')
  })
})

it('does nothing when the open file with typed text is clicked after a refresh', async () => {
  disk.write('a.txt', 'a')
  disk.write('b.txt', 'b')
  await openDisk()
  await files.open(entry('a.txt'))
  files.editorChanged.value = true
  await files.refresh()
  await files.open(entry('a.txt'))
  expect(dialogs.question.value).toBeNull()
  expect(files.editorChanged.value).toBe(true)

  const leaving = files.open(entry('b.txt'))
  await answer()
  await leaving
  expect(files.opened.value?.name).toBe('b.txt')
})

it('loads the open file again when it changed on disk and has no edits', async () => {
  disk.write('a.txt', 'old')
  await openDisk()
  await files.open(entry('a.txt'))
  disk.write('a.txt', 'new')
  await files.refresh()
  await files.open(entry('a.txt'))
  expect(await (await files.opened.value!.read()).text()).toBe('new')
})

it('keeps the edits in a zip when a folder can not be opened after discarding them', async () => {
  const location = (await files.addDiskFolder())!
  await files.openUploads([await makeZip('a.zip', { 'a.txt': 'a' })])
  await files.open(entry('a.txt'))
  await files.saveFile(new File(['edited'], 'a.txt'))
  disk.permission = 'prompt'
  disk.answer = 'denied'
  const leaving = files.goTo(location)
  await answer()
  await leaving
  expect(files.archive.value?.name).toBe('a.zip')
  expect(files.archiveChanged.value).toBe(true)
})

describe('saving', () => {
  it('asks for access before it makes the file, and only once', async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    disk.permission = 'prompt'
    disk.answer = 'denied'
    const make = vi.fn(async () => new File(['new'], 'a.txt'))
    expect(await files.saveFile(make)).toBe(false)
    expect(make).not.toHaveBeenCalled()
    disk.answer = 'granted'
    expect(await files.saveFile(make)).toBe(true)
    expect(make).toHaveBeenCalledOnce()
    expect(disk.contents()).toEqual({ 'a.txt': 'new' })
  })

  it('says what to do when the browser could not ask for access', async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    disk.permission = 'prompt'
    disk.isTooLate = true
    const make = vi.fn(async () => new File(['new'], 'a.txt'))
    expect(await files.saveFile(make)).toBe(false)
    expect(make).not.toHaveBeenCalled()
    expect(files.notice.value).toMatchObject({ kind: 'problem', text: expect.stringContaining('Try again, and allow access') })
    expect(files.editorChanged.value).toBe(true)
    disk.isTooLate = false
    expect(await files.saveFile(make)).toBe(true)
    expect(disk.contents()).toEqual({ 'a.txt': 'new' })
  })

  it('writes nothing when the changes are discarded while the file is made', async () => {
    disk.write('a.txt', 'old')
    await openDisk()
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
    let finish = (_: File) => {}
    const saving = files.saveFile(() => new Promise<File>((resolve) => (finish = resolve)))
    const closing = files.closeFile()
    await answer()
    await closing
    await files.open(entry('a.txt'))
    finish(new File(['new'], 'a.txt'))
    expect(await saving).toBe(false)
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
  })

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

describe('unlocking', () => {
  describe('an archive that takes a while to read', () => {
    let finishReading: () => void

    beforeEach(async () => {
      unpacked.archive = { password: 'pass', files: { 'a.txt': 'a' } }
      unpacked.ready = new Promise((resolve) => (finishReading = resolve))
      await files.openUploads([text('box.7z', '7z'), text('mid.zip', 'zip')])
    })
    afterEach(() => {
      unpacked.ready = Promise.resolve()
    })

    it('does not replace the question you are answering', async () => {
      const opening = files.open(entry('box.7z'))
      const renaming = files.rename(entry('mid.zip'))
      const title = await vi.waitFor(() => dialogs.question.value!.title)
      expect(title).toBe('Rename mid.zip')
      finishReading()
      await opening
      expect(dialogs.question.value?.title).toBe(title)
      await answer('new.zip')
      await renaming
      expect(names()).toEqual(['box.7z', 'new.zip'])
      expect(dialogs.question.value).toBeNull()
    })

    it('asks nothing after you left the folder', async () => {
      const reading = files.open(entry('box.7z'))
      await openDisk()
      finishReading()
      await reading
      expect(dialogs.question.value).toBeNull()
      expect(files.current.value?.onDisk).toBe(true)
      expect(files.loading.value).toBe(false)
    })

    it('still extracts after you left the folder, because you asked for it', async () => {
      const [level] = files.path.value
      const extracting = files.extract(entry('box.7z') as FileEntry, level!.folder, level!)
      await openDisk()
      finishReading()
      await answer('pass')
      await extracting
      expect(await level!.folder.names()).toContain('box')
    })

    it('shows that it is being read, and can stop', async () => {
      files.selected.value = new Set(['mid.zip'])
      const { started, ended } = unpacked
      const opening = files.open(entry('box.7z'))
      expect(files.job.value).toBeNull()
      await vi.waitFor(() => expect(files.job.value?.label).toBe('Opening box.7z'))
      expect(unpacked).toMatchObject({ started: started + 1, ended })
      files.job.value!.cancel()
      await opening
      expect(unpacked.ended).toBe(ended + 1)
      expect(files.job.value).toBeNull()
      expect(files.loading.value).toBe(false)
      expect(files.notice.value?.text).toBe('Stopped. Nothing has changed.')
      expect(names()).toEqual(['box.7z', 'mid.zip'])
      expect(files.selection.value.map(({ name }) => name)).toEqual(['mid.zip'])
    })

    it('writes nothing when extracting is stopped while reading', async () => {
      const [level] = files.path.value
      const extracting = files.extract(entry('box.7z') as FileEntry, level!.folder, level!)
      await vi.waitFor(() => expect(files.job.value?.label).toBe('Reading box.7z'))
      files.job.value!.cancel()
      await extracting
      expect(files.job.value).toBeNull()
      expect(names()).toEqual(['box.7z', 'mid.zip'])
    })

    it('is read only once when you click again', async () => {
      const { started } = unpacked
      const clicks = [1, 2, 3].map(() => files.open(entry('box.7z')))
      await vi.waitFor(() => expect(unpacked.started).toBe(started + 1))
      finishReading()
      await answer('pass')
      await Promise.all(clicks)
      expect(names()).toEqual(['a.txt'])
      // Once to read it, and once with the password.
      expect(unpacked.started).toBe(started + 2)
    })

    it.each([
      ['archive', 'real.zip'],
      ['file', 'note.txt'],
    ])('is no longer read when you open another %s', async (_, other) => {
      await files.addEntries([await makeZip('real.zip', { 'b.txt': 'b' }), text('note.txt', 'note')])
      const { started, ended } = unpacked
      const opening = files.open(entry('box.7z'))
      await vi.waitFor(() => expect(unpacked.started).toBe(started + 1))
      await files.open(entry(other))
      await opening
      expect(unpacked.ended).toBe(ended + 1)
      expect(files.loading.value).toBe(false)
      expect(files.path.value.at(-1)!.folder.name).toBe(other === 'real.zip' ? 'real.zip' : 'Opened files')
      expect(files.opened.value?.name).toBe(other === 'real.zip' ? undefined : 'note.txt')
      expect(files.notice.value?.kind).not.toBe('problem')
    })

    it('does not keep another archive from being extracted', async () => {
      unpacked.archive = { password: '', files: { 'a.txt': 'a' } }
      await files.addEntries([await makeZip('real.zip', { 'b.txt': 'b' })])
      const [level] = files.path.value
      const extract = (name: string) => files.extract(entry(name) as FileEntry, level!.folder, level!)
      const first = extract('box.7z')
      const second = extract('real.zip')
      await second
      expect(names()).toContain('real')
      finishReading()
      await first
      expect(names()).toContain('box')
    })
  })

  it('asks questions one after another', async () => {
    const first = dialogs.ask({ title: 'first', confirm: 'OK' })
    const second = dialogs.ask({ title: 'second', confirm: 'OK' })
    const third = dialogs.ask({ title: 'third', confirm: 'OK' })
    for (const title of ['first', 'second', 'third']) {
      await vi.waitFor(() => expect(dialogs.question.value?.title).toBe(title))
      dialogs.question.value!.answer(title)
    }
    expect(await Promise.all([first, second, third])).toEqual(['first', 'second', 'third'])
  })

  it('asks for a password when the field is empty', async () => {
    await files.openUploads([await makeZip('a.zip', { 'a.txt': 'a' }, { password: 'pass' })])
    const opening = files.open(entry('a.txt'))
    expect((await answer('')).problem).toBe('Enter a password.')
    await answer(null)
    await opening
    expect(files.opened.value).toBeNull()
  })

  it('explains that accents can fail', async () => {
    const contents = { 'a.txt': 'secret text' }
    await files.openUploads([await makeZip('a.zip', contents, { password: 'pass', zipCrypto: true })])
    const opening = files.open(entry('a.txt'))
    expect((await answer('wrong')).problem).toMatch(/^This password is wrong.*\.$/)
    expect((await answer('wrong')).problem).not.toContain('accents')
    expect((await answer('pass\u00e9')).problem).toMatch(
      /^This password is wrong.*\. Passwords with accents can fail when the zip was made by an older program\.$/,
    )
    await answer('pass')
    await opening
    expect(files.opened.value?.name).toBe('a.txt')
  })

  it.each(OLD_ZIPS)('always blames the password when it is wrong ($kind)', async (made) => {
    await files.openUploads([fileEntry(oldZipFile(made))])
    const opening = files.open(entry('a.txt'))
    expect((await answer('w0')).problem).toBe('This password is wrong. Check capital letters and spaces.')
    expect((await answer(made.guess)).problem).toBe('This password is wrong, or the archive is damaged. Check capital letters and spaces.')
    await answer('pass')
    await opening
    expect(files.opened.value?.name).toBe('a.txt')
  })
})

describe('saving another archive as a zip', () => {
  const NOTE =
    'The zip has the same password as box.7z. Windows File Explorer can’t open it. Use 7-Zip or this app.'

  async function openAndEdit(archive: FakeArchive) {
    unpacked.archive = archive
    const opening = files.openUploads([text('box.7z', '7z')])
    if (archive.password) await answer(archive.password)
    await opening
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['edited'], 'a.txt'))
  }

  /** Answers the only question. '' keeps the password, null cancels. */
  async function saveWith(choice: string | null) {
    const saving = files.saveZip()
    const { question } = await answer(choice)
    await saving
    expect(dialogs.question.value).toBeNull()
    return question
  }

  it('keeps its password for every file, and says so', async () => {
    await openAndEdit({ password: 'pass', files: { 'a.txt': 'a', 'b.txt': 'b' } })
    const question = await saveWith('')
    expect(question).toMatchObject({
      title: 'Keep the password of box.7z?',
      confirm: 'Keep password',
      alternative: { label: 'Save without password' },
      prefersConfirm: true,
    })
    expect(question.body).toContain('Windows File Explorer can’t open the zip')
    expect(question.body).not.toContain('names')
    expect(await readZip(downloads[0]!, 'pass')).toEqual({ 'a.txt': 'edited', 'b.txt': 'b' })
    expect(files.downloadsToCheck.value).toEqual(['box.zip'])
    expect(files.downloadNotes.value).toEqual([NOTE])
    expect(files.archive.value).toMatchObject({ name: 'box.zip', locked: false })
  })

  it('leaves the password out when asked, and says so', async () => {
    await openAndEdit({ password: 'pass', files: { 'a.txt': 'a', 'b.txt': 'b' } })
    await saveWith('without')
    expect(await readZip(downloads[0]!)).toEqual({ 'a.txt': 'edited', 'b.txt': 'b' })
    expect(files.downloadNotes.value).toEqual(['The zip has no password.'])
    expect(files.archive.value).toMatchObject({ name: 'box.zip', locked: false, hasPassword: false })

    // The choice is only for that zip.
    await files.goUp(0)
    const opening = files.open(entry('box.7z'))
    await answer('pass')
    await opening
    await files.open(entry('b.txt'))
    await files.saveFile(new File(['again'], 'b.txt'))
    await saveWith('')
    expect(await readZip(downloads[1]!, 'pass')).toEqual({ 'a.txt': 'a', 'b.txt': 'again' })
  })

  it('changes nothing when the question is cancelled', async () => {
    await openAndEdit({ password: 'pass', files: { 'a.txt': 'a' } })
    await saveWith(null)
    expect(downloads).toEqual([])
    expect(files.archive.value?.name).toBe('box.7z')
    expect(files.archiveChanged.value).toBe(true)
  })

  it('gives no password when the archive had none', async () => {
    await openAndEdit({ password: '', files: { 'a.txt': 'a' } })
    await files.saveZip()
    expect(await readZip(downloads[0]!)).toEqual({ 'a.txt': 'edited' })
    expect(files.downloadsToCheck.value).toEqual(['box.zip'])
    expect(files.downloadNotes.value).toEqual([])
  })

  it('says it too when the save dialog was used', async () => {
    offerDialog()
    await openAndEdit({ password: 'pass', files: { 'a.txt': 'a' } })
    await saveWith('')
    const made = await (await disk.root.getFileHandle('box.zip')).getFile()
    expect(await readZip(made, 'pass')).toEqual({ 'a.txt': 'edited' })
    expect(files.notice.value).toMatchObject({ kind: 'done', text: `Saved box.zip. ${NOTE}` })
    expect(files.downloadNotes.value).toEqual([])
    expect(files.unsaved.value).toBe(false)
  })

  it('changes nothing when the save dialog is cancelled', async () => {
    offerDialog('AbortError')
    await openAndEdit({ password: 'pass', files: { 'a.txt': 'a' } })
    await saveWith('without')
    expect(files.archive.value?.name).toBe('box.7z')
    expect(files.archiveChanged.value).toBe(true)
    expect(files.notice.value).toBeNull()
  })

  it('says in the same question that hidden names become readable', async () => {
    await openAndEdit({ password: 'pass', hidesNames: true, files: { 'a.txt': 'a' } })
    const question = await saveWith('')
    expect(question.body).toMatch(/^A zip can’t hide the names of its files\. With the password/)
    expect(await readZip(downloads[0]!, 'pass')).toEqual({ 'a.txt': 'edited' })
  })

  it.each([
    { choice: '', password: 'pass', note: 'The zip has the same password as outer.zip. Windows File Explorer can’t open it. Use 7-Zip or this app.' },
    { choice: 'without', password: undefined, note: 'The zip has no password.' },
  ])('asks the same for an archive without a password in a protected zip: $note', async ({ choice, password, note }) => {
    unpacked.archive = { password: '', files: { 'a.txt': 'a' } }
    const outer = files.openUploads([await makeZip('outer.zip', { 'box.7z': '7z' }, { password: 'pass' })])
    await outer
    const opening = files.open(entry('box.7z'))
    await answer('pass')
    await opening
    await files.open(entry('a.txt'))
    await files.saveFile(new File(['edited'], 'a.txt'))
    expect((await saveWith(choice)).title).toBe('Keep the password of outer.zip?')
    expect(files.notice.value?.text).toBe(`Saved box.zip. ${note}`)
    await files.goUp(1)
    const made = entry('box.zip')
    if (made.kind !== 'file') throw new Error('Not a file')
    expect(await readZip(await made.read(), password)).toEqual({ 'a.txt': 'edited' })
    // The zip around it keeps its own password.
    expect(files.archive.value).toMatchObject({ name: 'outer.zip', hasPassword: true })
  })
})

it('says that a file in a zip has another password', async () => {
  const writer = new ZipWriter(new BlobWriter())
  for (const name of ['one', 'two']) await writer.add(name, new TextReader(name), { password: name })
  await files.openUploads([fileEntry(new File([await writer.close()], 'mixed.zip'))])
  const downloading = files.downloadItems([entry('one'), entry('two')])
  await answer('two')
  await downloading
  expect(files.notice.value).toMatchObject({
    failures: [{ name: 'one', reason: expect.stringContaining('It has another password') }],
    action: { label: 'Download the others' },
  })
})

describe('a new zip of files in an archive', () => {
  const CONTENTS = { 'a.txt': 'a', 'dir/b.txt': 'b', 'dir/c.txt': 'c' }

  async function openZip(name: string, contents: Record<string, string>, password?: string) {
    await files.openUploads([await makeZip(name, contents, { password })])
  }

  it('keeps the password in a download, and says so', async () => {
    await openZip('prot.zip', CONTENTS, 'pass')
    const downloading = files.downloadItems([entry('dir')])
    await answer('pass')
    await downloading
    expect(downloads[0]!.name).toBe('dir.zip')
    expect(await readZip(downloads[0]!, 'pass')).toEqual({ 'dir/b.txt': 'b', 'dir/c.txt': 'c' })
    expect(files.notice.value?.text).toBe('Downloading dir. The zip has the same password as prot.zip. Windows File Explorer can’t open it. Use 7-Zip or this app.')

    await files.downloadItems([entry('a.txt')])
    expect(await downloads[1]!.text()).toBe('a')
    expect(files.notice.value?.text).toBe('Downloading a.txt.')
  })

  it('keeps the password when the save dialog is used, and says so', async () => {
    offerDialog()
    await openZip('prot.zip', CONTENTS, 'pass')
    const saving = files.downloadItems([entry('dir')])
    await answer('pass')
    await saving
    const made = await (await disk.root.getFileHandle('dir.zip')).getFile()
    expect(await readZip(made, 'pass')).toEqual({ 'dir/b.txt': 'b', 'dir/c.txt': 'c' })
    expect(files.notice.value?.text).toBe('Saved dir.zip. The zip has the same password as prot.zip. Windows File Explorer can’t open it. Use 7-Zip or this app.')

    await files.downloadItems([entry('a.txt')])
    expect(files.notice.value?.text).toBe('Saved a.txt.')
  })

  it('keeps the password when a file is downloaded as a zip after all', async () => {
    await openZip('prot.zip', { '.env': 'secret', 'a.txt': 'a' }, 'pass')
    const downloading = files.downloadItems([entry('.env')])
    await answer('pass')
    await downloading
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads).toHaveLength(2))
    expect(await readZip(downloads[1]!, 'pass')).toEqual({ '.env': 'secret' })
    expect(files.notice.value?.text).toContain('the same password as prot.zip. Windows File Explorer can’t open it. Use 7-Zip or this app.')
  })

  it('keeps the password when unreadable files are left out, and says so', async () => {
    await openZip('prot.zip', CONTENTS, 'pass')
    const items = [entry('a.txt'), fileEntry(goneFile('gone.txt'))]
    const downloading = files.downloadItems(items)
    await answer('pass')
    await downloading
    expect(downloads).toEqual([])
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads).toHaveLength(1))
    await vi.waitFor(() => expect(files.job.value).toBeNull())
    expect(await readZip(downloads[0]!, 'pass')).toEqual({ 'a.txt': 'a' })
    expect(files.notice.value!.text).toContain('without these files. The zip has the same password as prot.zip.')
  })

  it('gives edited uploads no password when a protected zip is open', async () => {
    await files.openUploads([text('one.txt', '1'), text('two.txt', '2'), await makeZip('prot.zip', CONTENTS, { password: 'pass' })])
    for (const name of ['one.txt', 'two.txt']) {
      await files.open(entry(name))
      await files.saveFile(new File(['edited'], name))
    }
    await files.open(entry('prot.zip'))
    const opening = files.open(entry('a.txt'))
    await answer('pass')
    await opening
    await files.downloadEdited()
    expect(await readZip(downloads[0]!)).toEqual({ 'one.txt': 'edited', 'two.txt': 'edited' })
    expect(files.downloadNotes.value).toEqual([])
  })

  it('keeps the password in a created zip, and says so', async () => {
    await openZip('prot.zip', CONTENTS, 'pass')
    const zipping = files.createZip([entry('a.txt'), entry('dir')])
    await answer('pass')
    await vi.waitFor(() => expect(dialogs.question.value?.title).toBe('Create zip'))
    await answer('made.zip')
    await zipping
    expect(files.notice.value?.text).toBe('Created made.zip. The zip has the same password as prot.zip. Windows File Explorer can’t open it. Use 7-Zip or this app.')
    await files.downloadItems([entry('made.zip')])
    expect(await readZip(downloads[0]!, 'pass')).toEqual(CONTENTS)
  })

  it.each([
    { change: { isProtected: false }, password: undefined, note: 'The zip has no password.' },
    { change: { password: 'other' }, password: 'other', note: 'Windows File Explorer can’t open it. Use 7-Zip or this app.' },
  ])('changes the password of a created zip to $password', async ({ change, password, note }) => {
    await openZip('prot.zip', CONTENTS, 'pass')
    const zipping = files.createZip([entry('a.txt')])
    await answer('pass')
    await vi.waitFor(() => expect(dialogs.question.value?.title).toBe('Create zip'))
    expect(dialogs.question.value!.zip).toMatchObject({ isProtected: true, password: 'pass' })
    Object.assign(dialogs.question.value!.zip!, change)
    await answer('made.zip')
    await zipping
    expect(files.notice.value?.text).toBe(`Created made.zip. ${note}`)
    await files.downloadItems([entry('made.zip')])
    expect(await readZip(downloads[0]!, password)).toEqual({ 'a.txt': CONTENTS['a.txt'] })
  })

  it('uses the password of the archive around a zip without one', async () => {
    const inner = await (await makeZip('inner.zip', CONTENTS)).read()
    const writer = new ZipWriter(new BlobWriter(), { password: 'pass' })
    await writer.add('inner.zip', new BlobReader(inner))
    await files.openUploads([fileEntry(new File([await writer.close()], 'outer.zip'))])
    const opening = files.open(entry('inner.zip'))
    await answer('pass')
    await opening
    await files.downloadItems([entry('dir')])
    expect(await readZip(downloads[0]!, 'pass')).toEqual({ 'dir/b.txt': 'b', 'dir/c.txt': 'c' })
    expect(files.notice.value?.text).toContain('the same password as outer.zip.')
  })

  it('has no password when the archive has none', async () => {
    await openZip('open.zip', CONTENTS)
    await files.downloadItems([entry('dir')])
    expect(await readZip(downloads[0]!)).toEqual({ 'dir/b.txt': 'b', 'dir/c.txt': 'c' })
    expect(files.notice.value?.text).toBe('Downloading dir.')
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

  it('downloads the copy with the typed text', async () => {
    files.saveOpened.value = () => files.saveFile(async () => new File(['mine'], 'a.txt'))
    change('other')
    const downloading = files.downloadItems([entry('a.txt')])
    await answer()
    await answer('copy')
    await downloading
    expect(downloads.map(({ name }) => name)).toEqual(['a (2).txt'])
    expect(await downloads[0]!.text()).toBe('mine')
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

describe('a job that is asked for while another one is running', () => {
  /** Can't be written before `finish` is called. */
  let slow: FileEntry
  let finish: (error?: Error) => void

  beforeEach(async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    const file = text('slow.txt', 'slow') as FileEntry
    const ready = new Promise<void>((resolve, reject) => (finish = (error) => (error ? reject(error) : resolve())))
    slow = { ...file, writeTo: (...options) => ready.then(() => file.writeTo(...options)) }
  })

  it('runs after it', async () => {
    const first = files.addEntries([slow])
    await vi.waitFor(() => expect(files.job.value).not.toBeNull())
    const second = files.addEntries([text('c.txt', 'c')])
    finish()
    await Promise.all([first, second])
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'slow.txt': 'slow', 'c.txt': 'c' })
    expect(files.notice.value).toMatchObject({ kind: 'done' })
    expect(files.job.value).toBeNull()
  })

  it('does not hide what went wrong before it', async () => {
    const first = files.addEntries([slow])
    await vi.waitFor(() => expect(files.job.value).not.toBeNull())
    const second = files.addEntries([text('c.txt', 'c')])
    finish(new DOMException('', 'QuotaExceededError') as Error)
    await Promise.all([first, second])
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'c.txt': 'c' })
    expect(files.notice.value).toMatchObject({ kind: 'problem', failures: [{ name: 'slow.txt' }] })
    expect(files.notice.value?.text).toContain('Added')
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

describe('dropped files that take a while to read', () => {
  let finish: () => void
  /** Reads like a drop does, but not before `finish` is called. */
  const read = async ({ signal }: { signal?: AbortSignal }) => {
    await new Promise<void>((resolve) => (finish = resolve))
    signal?.throwIfAborted()
    return { entries: [text('new.txt', 'new')], failures: [] }
  }

  it('go to the folder that was open when they were dropped', async () => {
    disk.write('one/a.txt', 'a')
    disk.write('two/b.txt', 'b')
    await openDisk()
    await files.open(entry('one'))
    const adding = files.addDropped(read)
    await vi.waitFor(() => expect(files.job.value?.label).toBe('Adding files'))
    await files.goUp(0)
    await files.open(entry('two'))
    finish()
    await adding
    expect(disk.contents()).toEqual({ 'one/a.txt': 'a', 'one/new.txt': 'new', 'two/b.txt': 'b' })
  })

  it.each([
    ['opens', false, ['new.txt']],
    ['opens nothing after Stop', true, []],
  ])('%s on the start screen', async (_, isStopped, expected) => {
    const adding = files.addDropped(read)
    await vi.waitFor(() => expect(files.job.value?.label).toBe('Adding files'))
    if (isStopped) files.job.value!.cancel()
    finish()
    await adding
    expect(names()).toEqual(expected)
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
    expect(names()).toEqual(['Deleted files (Web Files)', 'b.txt'])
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
    expect(notice.text).toContain('What was deleted is in “Deleted files (Web Files)”.')
    expect(notice.action?.label).toBe('Delete permanently')
    expect(notice.otherAction?.label).toBe('Undo')
    disk.repair()
    expect(Object.keys(disk.userContents())).toHaveLength(3)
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
    expect(files.notice.value?.text).toBe('Finished, but not everything worked. Check the items below.')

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

  it('lists what is left when the disk goes, and still offers Undo', async () => {
    for (const name of ['a', 'b', 'c']) disk.write(`${name}.txt`, name)
    await openDisk()
    disk.when('write', 'b.txt', () => (disk.isGone = true))
    await files.remove(files.entries.value.slice())
    expect(files.notice.value).toMatchObject({
      kind: 'problem',
      failures: [{ name: 'b.txt' }, { name: 'c.txt' }],
      action: undefined,
      otherAction: { label: 'Undo' },
    })
    expect(files.notice.value!.text).toContain('is gone or can’t be reached')
    expect(files.notice.value!.text).toContain('Files finished before that: 1.')

    await files.retry()
    expect(files.notice.value!.text).toBe('Can’t open “disk”. “disk” is gone or can’t be reached. Check that the disk is connected.')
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
    expect(files.notice.value!.text).toContain('Deleted files (Web Files)')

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
    expect(names()).toEqual(['Deleted files (Web Files)'])
    expect(disk.contents()).toHaveProperty([earlier!], 'a')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(names()).toEqual(['Deleted files (Web Files)', 'b.txt']))
    expect(disk.userContents()).toEqual({ [earlier!]: 'a', 'b.txt': 'b' })
  })

  it('of only the deleted files is permanent, and says what that means', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    await files.remove([entry('a.txt')])
    const emptying = files.remove([entry('Deleted files (Web Files)')])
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
    expect(Object.values(disk.userContents())).toEqual(['a'])
  })
})

describe('a folder that can not be read', () => {
  it('is not shown as empty, and comes back with Try again', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    disk.isGone = true
    await files.refresh()
    const shown = files.listProblem.value
    expect(shown).toMatchObject({ kind: 'missing', name: 'disk', isWholeLocation: true })
    expect(files.notice.value).toBeNull()
    await files.refresh()
    expect(files.listProblem.value).toBe(shown)

    await files.retry()
    expect(files.notice.value?.text).toContain('Can’t open “disk”.')
    disk.isGone = false
    await files.retry()
    expect(files.listProblem.value).toBeNull()
    expect(files.notice.value).toBeNull()
    expect(names()).toEqual(['a.txt'])
  })

  it('gives a message for every action on what is still listed', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    const old = entry('a.txt')
    const actions = {
      createFolder: () => files.createFolder(),
      rename: () => files.rename(old),
      createZip: () => files.createZip([old]),
      savePdfCopy: () => files.savePdfCopy('a.pdf', async () => new File([], 'a.pdf')),
      remove: () => files.remove([old]),
      addEntries: () => files.addEntries([text('b.txt', 'b')]),
      downloadItems: () => files.downloadItems([old]),
    }
    for (const [name, act] of Object.entries(actions)) {
      disk.isGone = false
      await files.refresh()
      disk.isGone = true
      files.notice.value = null
      await act()
      expect(files.notice.value, name).toMatchObject({ kind: 'problem' })
      expect(files.listProblem.value, name).toMatchObject({ kind: 'missing' })
    }
  })

  it('asks for permission with a button, also right after a reload', async () => {
    disk.write('a.txt', 'a')
    disk.permission = 'prompt'
    disk.answer = 'denied'
    await openDisk()
    expect(files.listProblem.value).toMatchObject({ kind: 'permission', name: 'disk' })
    await files.allowAccess()
    expect(files.notice.value?.text).toContain('“disk” can’t be opened without access.')
    disk.answer = 'granted'
    await files.allowAccess()
    expect(files.listProblem.value).toBeNull()
    expect(names()).toEqual(['a.txt'])
  })

  it('can be replaced by the folder in its new place', async () => {
    await openDisk()
    const { id } = files.current.value!
    disk.isGone = true
    await files.refresh()
    const moved = new FakeDisk()
    moved.write('b.txt', 'b')
    vi.stubGlobal('window', { showDirectoryPicker: async () => moved.root })
    await files.chooseAgain()
    expect(files.locations.value.map((location) => location.id)).toEqual([id])
    expect(files.listProblem.value).toBeNull()
    expect(names()).toEqual(['b.txt'])
  })

  it('names a folder in it when only that one is gone', async () => {
    disk.write('sub/a.txt', 'a')
    await openDisk()
    await files.open(entry('sub'))
    disk.fail('list', 'sub', 'NotFoundError')
    await files.refresh()
    expect(files.listProblem.value).toMatchObject({ kind: 'missing', name: 'sub', isWholeLocation: false })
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

describe('renaming an open file', () => {
  async function openEdited() {
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b')])
    await files.open(entry('a.txt'))
    files.editorChanged.value = true
  }

  it('changes nothing after cancelling', async () => {
    await openEdited()
    const before = files.opened.value
    const renaming = files.rename(entry('a.txt'))
    expect((await answer(null)).question.title).toBe('Rename a.txt')
    await renaming
    expect(files.opened.value).toBe(before)
    expect(files.editorChanged.value).toBe(true)
  })

  it('asks about unsaved text after the name, and keeps it when that is cancelled', async () => {
    await openEdited()
    const before = files.opened.value
    const renaming = files.rename(entry('a.txt'))
    await answer('c.txt')
    expect((await answer(null)).question.title).toBe('Discard changes to a.txt?')
    await renaming
    expect(files.opened.value).toBe(before)
    expect(files.editorChanged.value).toBe(true)
    expect(names()).toEqual(['a.txt', 'b.txt'])
  })

  it('keeps the file open under its new name', async () => {
    await openEdited()
    const renaming = files.rename(entry('a.txt'))
    await answer('c.txt')
    await answer()
    await renaming
    expect(files.opened.value?.name).toBe('c.txt')
    expect(await (await files.opened.value!.read()).text()).toBe('a')
  })

  it('shows the file again when renaming fails', async () => {
    disk.write('a.txt', 'a')
    await openDisk()
    await files.open(entry('a.txt'))
    const before = files.opened.value
    disk.fail('write', 'c.txt', 'QuotaExceededError')
    const renaming = files.rename(entry('a.txt'))
    await answer('c.txt')
    await renaming
    expect(files.opened.value?.name).toBe('a.txt')
    expect(files.opened.value).not.toBe(before)
  })

  it('leaves another open file and its unsaved text alone', async () => {
    await openEdited()
    const before = files.opened.value
    const renaming = files.rename(entry('b.txt'))
    await answer('c.txt')
    await renaming
    expect(names()).toEqual(['a.txt', 'c.txt'])
    expect(files.opened.value).toBe(before)
    expect(files.editorChanged.value).toBe(true)
  })
})

describe('opening a search result', () => {
  it('says when it is gone, and leaves everything as it was', async () => {
    disk.write('a.txt', 'a')
    disk.write('sub/b.txt', 'b')
    await openDisk()
    const [level] = files.path.value
    const sub = entry('sub')
    if (sub.kind !== 'directory') throw new Error('Not a folder')
    const levels = [level!, { folder: await sub.open() }]
    await files.open(entry('a.txt'))
    await files.openResult({ entry: text('gone.txt', ''), levels })
    expect(files.notice.value?.text).toBe('It no longer exists. Refresh the list.')
    expect(files.opened.value?.name).toBe('a.txt')
    expect(files.path.value).toHaveLength(1)

    await files.openResult({ entry: text('b.txt', 'b'), levels })
    expect(files.opened.value?.name).toBe('b.txt')
    expect(files.path.value).toHaveLength(2)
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
    expect(names()).toEqual(['Deleted files (Web Files)'])
    expect(files.incomplete.value).toEqual([])
    // The full file is still there.
    expect(Object.values(disk.userContents())).toEqual(['big'])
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

describe('Undo of more than the last action', () => {
  const PLACES = {
    'a folder': async () => {
      for (const name of ['a.txt', 'b.txt', 'c.txt', 'Work/d.txt']) disk.write(name, name)
      await openDisk()
    },
    'a working copy': async () => {
      await files.openUploads(['a.txt', 'b.txt', 'c.txt'].map((name) => text(name, name)))
      await files.here.value!.createFolder('Work')
      await files.refresh()
    },
    'a zip': async () => {
      const contents = Object.fromEntries(['a.txt', 'b.txt', 'c.txt', 'Work/d.txt'].map((name) => [name, name]))
      await files.openUploads([await makeZip('box.zip', contents)])
    },
  }

  /** Every path with its contents, without what was deleted. */
  async function contents(folder = files.container.value!.folder, path = ''): Promise<string[]> {
    const found: string[] = []
    for (const item of await folder.list()) {
      if (item.name === TRASH) continue
      if (item.kind === 'file') found.push(`${path}${item.name}: ${await (await item.read()).text()}`)
      else found.push(`${path}${item.name}/`, ...(await contents(await item.open(), `${path}${item.name}/`)))
    }
    return found.sort()
  }

  const isReady = () => vi.waitFor(() => expect([files.notice.value !== null, files.job.value, files.loading.value]).toEqual([true, null, false]))

  async function undo() {
    files.notice.value = null
    expect(files.undoLast()).toBe(true)
    await isReady()
  }

  async function rename(from: string, to: string) {
    const renaming = files.rename(entry(from))
    await answer(to)
    await renaming
  }

  async function create(name: string) {
    const creating = files.createFolder()
    await answer(name)
    await creating
  }

  async function moveToWork(...chosen: string[]) {
    const work = entry('Work')
    if (work.kind !== 'directory') throw new Error()
    await files.transfer('move', chosen.map(entry), await work.open(), files.container.value!)
  }

  it.each(Object.entries(PLACES))('gives every earlier state back in %s', async (_, openPlace) => {
    await openPlace()
    const states = [await contents()]
    const steps = [
      () => files.remove([entry('a.txt')]),
      () => rename('b.txt', 'new.txt'),
      () => moveToWork('new.txt', 'c.txt'),
      () => rename('Work', 'Done'),
      () => files.open(entry('Done')).then(() => create('Empty')),
      () => files.renameSeveral([{ entry: entry('new.txt'), name: 'c.txt' }, { entry: entry('c.txt'), name: 'new.txt' }]),
    ]
    for (const step of steps) {
      await step()
      states.push(await contents())
    }
    expect(new Set(states.map(String)).size).toBe(steps.length + 1)
    for (const state of states.slice(0, -1).reverse()) {
      await undo()
      expect(files.notice.value).toMatchObject({ kind: 'done' })
      expect(await contents()).toEqual(state)
    }
    expect(files.lastStep.value).toBeNull()
  })

  it('says what will be undone, and what was', async () => {
    await PLACES['a working copy']()
    await moveToWork('a.txt', 'b.txt')
    expect(files.lastStep.value!.label()).toBe('Undo move of 2 items to Work')
    await rename('c.txt', 'x.txt')
    expect(files.lastStep.value!.label()).toBe('Undo rename of c.txt')
    await undo()
    expect(files.notice.value!.text).toBe('Undone: renamed c.txt.')
    await undo()
    expect(files.notice.value!.text).toBe('Undone: moved 2 items to Work.')
  })

  it('never replaces a file that took the old name', async () => {
    await PLACES['a folder']()
    await rename('a.txt', 'x.txt')
    await files.addEntries([text('a.txt', 'newer')])
    await undo()
    expect(await contents()).toEqual(expect.arrayContaining(['a.txt: newer', 'a (2).txt: a.txt']))
    await moveToWork('b.txt')
    await files.addEntries([text('b.txt', 'newer')])
    await undo()
    expect(await contents()).toEqual(expect.arrayContaining(['b.txt: newer', 'b (2).txt: b.txt', 'Work/d.txt: Work/d.txt']))
  })

  it('says why something can’t be undone, and goes on with the action before it', async () => {
    await PLACES['a folder']()
    await rename('a.txt', 'x.txt')
    await rename('b.txt', 'y.txt')
    const deleting = files.remove([entry('y.txt')], true)
    await answer()
    await deleting
    await undo()
    expect(files.notice.value).toMatchObject({
      kind: 'problem',
      failures: [{ name: 'b.txt', reason: 'It no longer exists. Refresh the list.' }],
    })
    await undo()
    expect(names()).toContain('a.txt')
  })

  it('keeps a new folder that has something in it', async () => {
    await PLACES['a folder']()
    await create('New')
    disk.write('New/precious.txt', 'precious')
    await undo()
    expect(files.notice.value!.failures).toEqual([{ name: 'New', reason: 'The folder isn’t empty, so it stays.' }])
    expect(await contents()).toContain('New/precious.txt: precious')
  })

  it('goes out of a folder that gets its old name back', async () => {
    await PLACES['a working copy']()
    await rename('Work', 'Done')
    await files.open(entry('Done'))
    expect(files.path.value).toHaveLength(2)
    await undo()
    expect(files.path.value).toHaveLength(1)
    expect(names()).toContain('Work')
  })

  it('remembers the last 20 actions', async () => {
    await files.openUploads([text('0.txt', 'x')])
    files.closeFile()
    for (let index = 0; index < 22; index++) await rename(`${index}.txt`, `${index + 1}.txt`)
    for (let count = 0; count < 20; count++) await undo()
    expect(files.lastStep.value).toBeNull()
    expect(names()).toEqual(['2.txt'])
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
    expect(files.lastStep.value).toBeNull()
  })

  it('also works with the keys when the message is gone', async () => {
    await files.openUploads([text('a.txt', 'a')])
    expect(files.undoLast()).toBe(false)
    await files.remove([entry('a.txt')])
    files.notice.value = null
    expect(files.undoLast()).toBe(true)
    await vi.waitFor(() => expect(names()).toEqual(['a.txt']))
    expect(files.undoLast()).toBe(false)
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

  it.each([
    ['report .zip', 'report'],
    ['report..zip', 'report'],
    ['con.zip', '_con'],
    [' .zip', 'Extracted'],
  ])('extracts %s to a name that works on every PC', async (zip, folder) => {
    await openDisk()
    await files.extract(await makeZip(zip, { 'a.txt': 'a' }), level(), files.path.value[0]!)
    expect(disk.contents()).toEqual({ [`${folder}/a.txt`]: 'a' })
    expect(files.notice.value?.text).toBe(`Extracted to “${folder}”.`)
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

describe('downloading a name that starts with a dot', () => {
  it('says which name it gets, and offers a zip', async () => {
    await files.openUploads([text('.env', 'secret'), text('b.txt', 'b')])
    await files.downloadItems([entry('.env')])
    expect(files.notice.value?.text).toContain('“env”')
    files.notice.value!.action!.run()
    await vi.waitFor(() => expect(downloads.map(({ name }) => name)).toEqual(['.env', 'env.zip']))
    const [zipped] = await new ZipReader(new BlobReader(downloads[1]!)).getEntries()
    expect(zipped!.filename).toBe('.env')
    await vi.waitFor(() => expect(files.job.value).toBeNull())

    await files.downloadItems([entry('b.txt')])
    expect(files.notice.value).toEqual({ kind: 'done', text: 'Downloading b.txt.' })
  })

  it('still asks whether an edited file arrived', async () => {
    await files.openUploads([text('.env', 'old')])
    await files.open(entry('.env'))
    await files.saveFile(new File(['new'], '.env'))
    await files.downloadItems([entry('.env')])
    expect(files.notice.value?.text).toContain('“env”')
    expect(files.downloadsToCheck.value).toEqual(['env'])
    expect(files.unsaved.value).toBe(true)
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
    expect(files.notice.value?.failures?.[0]?.reason).toContain('The original may have been')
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

describe('an archive that can only be shown in part', () => {
  it('says so when it is opened and when it is extracted', async () => {
    unpacked.archive = {
      password: '',
      files: { 'a.txt': 'a' },
      links: 2,
      failed: [
        { path: 'dir/b.txt', problem: 'damaged' },
        { path: 'c.txt', problem: 'unsupported' },
      ],
    }
    await files.openUploads([text('box.tar', 'tar'), text('b.txt', 'b')])
    const failures = [
      { name: 'dir/b.txt', reason: 'It is damaged.' },
      { name: 'c.txt', reason: 'It is compressed in a way that isn’t supported here.' },
      { name: 'box.tar', reason: '2 links to other files are left out.' },
    ]

    const [level] = files.path.value
    await files.extract(entry('box.tar') as FileEntry, level!.folder, level!)
    expect(files.notice.value).toMatchObject({ kind: 'problem', text: 'Finished, but not everything worked. Check the items below.', failures })
    expect(files.entries.value.map(({ name }) => name)).toContain('box')

    await files.open(entry('box.tar'))
    expect(files.entries.value.map(({ name }) => name)).toEqual(['a.txt'])
    expect(files.notice.value).toEqual({
      kind: 'problem',
      text: 'Some items in this archive can’t be shown.',
      failures,
    })
  })
})

describe('the selection after copying', () => {
  it('is cleared, so it can’t be changed later by mistake', async () => {
    await files.openUploads([text('a.txt', 'a'), text('b.txt', 'b')])
    const target = await files.here.value!.createFolder('Work')
    files.selected.value = new Set(['a.txt'])
    await files.transfer('copy', [entry('a.txt')], target, files.container.value!)
    expect(files.selection.value).toEqual([])
  })

  it('stays when something was not copied', async () => {
    await files.openUploads([text('a.txt', 'a')])
    const target = await files.here.value!.createFolder('Work')
    target.put = () => Promise.reject(new Error('full'))
    files.selected.value = new Set(['a.txt'])
    await files.transfer('copy', [entry('a.txt')], target, files.container.value!)
    expect(files.selection.value).toHaveLength(1)
  })
})

describe('an old error', () => {
  const damaged = 'Can’t open “bad.zip”.'
  beforeEach(async () => {
    await files.openUploads([text('bad.zip', 'x'), text('a.txt', 'a'), await makeZip('good.zip', { 'b.txt': 'b' })])
    await files.open(entry('bad.zip'))
    expect(files.notice.value?.text).toContain(damaged)
  })

  it.each(['a.txt', 'good.zip'])('goes away when %s opens', async (name) => {
    await files.open(entry(name))
    expect(files.notice.value).toBeNull()
  })

  it('goes away in another place', async () => {
    await files.goTo(files.locations.value[0]!)
    expect(files.notice.value).toBeNull()
  })

  it.each([
    { failures: [{ name: 'c.txt', reason: 'full' }] },
    { action: { label: 'Undo', run() {} } },
  ])('stays with names or a button', async (extra) => {
    const notice = { kind: 'problem' as const, text: 'Failed', ...extra }
    files.notice.value = notice
    await files.open(entry('good.zip'))
    await files.open(entry('b.txt'))
    expect(files.notice.value).toBe(notice)
  })
})

describe('copies of pictures without hidden details', () => {
  const part = (marker: number, content: string) => String.fromCharCode(0xff, marker, 0, content.length + 2) + content
  const start = String.fromCharCode(0xff, 0xd8)
  const picture = part(0xda, 'x') + String.fromCharCode(9, 0xff, 0xd9)
  const photo = (name: string, details = '') =>
    fileEntry(new File([Uint8Array.from(start + details + picture, (letter) => letter.charCodeAt(0))], name, { lastModified: 5 }))
  const latin = async (name: string) =>
    Buffer.from(await (await (entry(name) as FileEntry).read()).arrayBuffer()).toString('latin1')
  const names = () => files.entries.value.map(({ name }) => name)
  const chosen = (...wanted: string[]) => files.copyWithoutDetails(wanted.map((name) => entry(name) as FileEntry))

  it('puts them next to the originals, and tells about the others', async () => {
    await files.openUploads([
      photo('a.jpg', part(0xfe, 'SECRET')), photo('b.jpg', part(0xe1, 'SECRET')), photo('c.jpg'), text('d.jpg', 'no picture'),
      photo('a (without details).jpg'),
    ])
    await chosen('a.jpg', 'b.jpg', 'c.jpg')
    expect(names()).toEqual(expect.arrayContaining(['a (without details) (2).jpg', 'b (without details).jpg']))
    expect(names()).toHaveLength(7)
    expect(await latin('a (without details) (2).jpg')).toBe(start + picture)
    expect(await latin('a.jpg')).toContain('SECRET')
    expect(files.notice.value).toMatchObject({
      kind: 'done', text: 'Saved 2 copies without hidden details. 1 other picture has no hidden details.',
    })

    await chosen('c.jpg')
    expect(files.notice.value).toMatchObject({ kind: 'done', text: 'This picture has no hidden details.' })
    expect(names()).toHaveLength(7)

    await chosen('d.jpg', 'b.jpg')
    expect(files.notice.value).toMatchObject({ kind: 'problem', failures: [{ name: 'd.jpg' }] })
    expect(names()).toContain('b (without details) (2).jpg')
  })
})
