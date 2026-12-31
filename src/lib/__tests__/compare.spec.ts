// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLanguage, LANGUAGES, t, type Language } from '@/i18n'
import { formatChecksumList, parseChecksumList } from '../checksumList'
import { compareFolders, compareWithList, copyMissing, listChecksums, type Comparison } from '../compare'
import { DiskFolder, fileEntry, MemoryFolder, type FileEntry, type Folder } from '../folders'
import { explainError, StoppedError, type JobOptions } from '../operations'
import { ZipArchive, zipFile } from '../zip'
import { FakeDisk } from './fakeDisk'

async function folderWith(files: Record<string, string>): Promise<MemoryFolder> {
  const root = new MemoryFolder('root')
  for (const [path, contents] of Object.entries(files)) {
    const names = path.split('/')
    const name = names.pop()!
    let folder: Folder = root
    for (const part of names) {
      const found = (await folder.list()).find((entry) => entry.name === part)
      folder = found?.kind === 'directory' ? await found.open() : await folder.createFolder(part)
    }
    await folder.put(name, fileEntry(new File([contents], name)))
  }
  return root
}

const FILES = { 'a.txt': 'same', 'dir/b.txt': 'bytes', 'dir/deep/c.txt': 'c' }
const paths = (result: Comparison) => ({
  equal: result.equal,
  onlyHere: result.onlyHere.map(({ path }) => path),
  onlyThere: result.onlyThere.map(({ path }) => path),
  different: result.different.map(({ path }) => path),
  unread: result.unread.map(({ path }) => path),
})
const NONE = { onlyHere: [], onlyThere: [], different: [], unread: [] }

it('finds one changed byte, a missing and an extra file, also in subfolders', async () => {
  const other = await folderWith({ 'a.txt': 'same', 'dir/b.txt': 'bytez', 'dir/extra.txt': 'x' })
  const one = await folderWith(FILES)
  const expected = { equal: 1, onlyHere: ['dir/deep/c.txt'], onlyThere: ['dir/extra.txt'], different: ['dir/b.txt'], unread: [] }
  expect(paths(await compareFolders(one, other))).toEqual(expected)
  // The size is the same, so names and sizes don't tell this one.
  expect(paths(await compareFolders(one, other, { onlySizes: true }))).toEqual({ ...expected, equal: 2, different: [] })
})

it('compares a folder with a zip', async () => {
  const one = await folderWith(FILES)
  const zip = await ZipArchive.open(await zipFile('x.zip', await one.list()).read(), 'x.zip')
  expect(paths(await compareFolders(one, zip.root))).toEqual({ equal: 3, ...NONE })
})

it('lists what can’t be read apart, and says nothing about the other side of it', async () => {
  const [one, other] = [await folderWith(FILES), await folderWith(FILES)]
  const refuse = async () => {
    throw new DOMException('No', 'NotReadableError')
  }
  const [file] = (await other.list()).filter((entry) => entry.kind === 'file') as FileEntry[]
  file!.writeTo = refuse
  file!.read = refuse
  const dir = (await other.list()).find((entry) => entry.kind === 'directory')!
  const list = other.list.bind(other)
  other.list = async () => (await list()).map((entry) => (entry.name === dir.name ? { ...dir, open: refuse } : entry)) as never
  expect(paths(await compareFolders(one, other))).toEqual({ equal: 0, ...NONE, unread: ['a.txt', 'dir'] })
})

it('tells how far it is, and stops', async () => {
  const [one, other] = [await folderWith(FILES), await folderWith(FILES)]
  const onProgress = vi.fn()
  await compareFolders(one, other, { onProgress })
  expect(onProgress).toHaveBeenLastCalledWith({ files: 2, total: 3, name: 'c.txt' })
  const controller = new AbortController()
  const stopping = compareFolders(one, other, { signal: controller.signal, onProgress: ({ total }) => total && controller.abort() })
  await expect(stopping).rejects.toMatchObject({ name: 'AbortError' })
})

it('checks a folder with its own list, and finds what changed after that', async () => {
  const folder = await folderWith({ 'pics/a.txt': 'a', 'pics/b.txt': 'b', 'pics/c.txt': 'c', 'other.txt': 'x' })
  const pics = (await folder.list()).filter(({ name }) => name === 'pics')
  const text = formatChecksumList(await listChecksums(pics, 'SHA-256'))
  await folder.put('pics.sha256', fileEntry(new File([text], 'pics.sha256')))
  const check = async () => paths(await compareWithList(folder, 'pics.sha256', parseChecksumList(text.replaceAll('/', '\\'), 'pics.sha256')!))
  expect(await check()).toEqual({ equal: 3, ...NONE })

  const inside = await (pics[0] as Extract<(typeof pics)[number], { kind: 'directory' }>).open()
  await inside.put('a.txt', fileEntry(new File(['A'], 'a.txt')))
  await inside.remove('b.txt')
  await inside.put('new.txt', fileEntry(new File(['n'], 'new.txt')))
  expect(await check()).toEqual({ equal: 1, onlyHere: ['pics/new.txt'], onlyThere: ['pics/b.txt'], different: ['pics/a.txt'], unread: [] })
})

it('copies the missing files to the same subfolders, and replaces nothing', async () => {
  const [one, other] = [await folderWith(FILES), await folderWith({ 'dir/b.txt': 'other', extra: 'x' })]
  const { onlyHere } = await compareFolders(one, other)
  expect(await copyMissing(onlyHere, other)).toEqual([])
  expect(paths(await compareFolders(one, other))).toEqual({ equal: 2, ...NONE, onlyThere: ['extra'], different: ['dir/b.txt'] })
})

it('does not put a folder where a file has that name', async () => {
  const [one, other] = [await folderWith(FILES), await folderWith({ dir: 'a file', 'a.txt': 'same' })]
  const { onlyHere } = await compareFolders(one, other)
  expect((await copyMissing(onlyHere, other)).map(({ name }) => name)).toEqual(['dir', 'dir/deep'])
})

describe('when copying the missing files goes wrong', () => {
  let usb: FakeDisk
  let stick: DiskFolder

  beforeEach(() => {
    usb = new FakeDisk()
    stick = new DiskFolder(usb.root)
  })

  const missing = Object.entries({ ...FILES, 'z/d.txt': 'd' }).map(([path, contents]) => {
    const name = path.split('/').at(-1)!
    return { path, entry: fileEntry(new File([contents], name)) }
  })
  const copy = (options?: JobOptions) => copyMissing(missing, stick, options)
  const notDone = (...names: string[]) => names.map((name) => ({ name, item: name, reason: t.value.notDone }))

  async function stopOf(job: Promise<unknown>) {
    const error = await job.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StoppedError)
    const { failures, finished } = error as StoppedError
    return { reason: explainError(error), finished, failures }
  }

  it.each(Object.keys(LANGUAGES) as Language[])('stops when the disk is gone, with the reason in "%s"', async (language) => {
    currentLanguage.value = language
    try {
      const onProgress = vi.fn(({ name }: { name: string }) => void (name === 'c.txt' && (usb.isGone = true)))
      const stop = await stopOf(copy({ onProgress }))
      expect(stop).toEqual({
        reason: t.value.errors.diskGone('disk'), finished: t.value.filesFinished(2), failures: notDone('c.txt', 'd.txt'),
      })
      expect(onProgress).toHaveBeenCalledTimes(3)
    } finally {
      currentLanguage.value = 'en'
    }
  })

  it('stops when the disk is gone before the first file', async () => {
    usb.isGone = true
    const stop = await stopOf(copy())
    expect(stop).toMatchObject({ reason: t.value.errors.diskGone('disk'), failures: notDone('a.txt', 'b.txt', 'c.txt', 'd.txt') })
  })

  it('stops when the permission is lost while it makes a folder', async () => {
    const onDone = vi.fn(() => void (usb.permission = 'prompt'))
    const stop = await stopOf(copy({ onDone }))
    expect(stop).toEqual({ reason: t.value.errors.notAllowed, finished: t.value.filesFinished(1), failures: notDone('b.txt', 'c.txt', 'd.txt') })
  })

  it('stops when the disk is full, and keeps what failed before that', async () => {
    usb.fail('write', 'a.txt', 'InvalidStateError')
    usb.fail('write', 'b.txt', 'QuotaExceededError')
    const { reason, failures } = await stopOf(copy())
    expect(reason).toBe(t.value.errors.noSpace)
    expect(failures).toEqual([expect.objectContaining({ name: 'a.txt', reason: t.value.errors.disk }), ...notDone('b.txt', 'c.txt', 'd.txt')])
  })

  it('keeps what failed before Stop', async () => {
    const controller = new AbortController()
    usb.fail('write', 'a.txt', 'InvalidStateError')
    const onProgress = ({ name }: { name: string }) => void (name === 'b.txt' && controller.abort())
    const { failures } = await stopOf(copy({ signal: controller.signal, onProgress }))
    expect(failures).toMatchObject([{ name: 'a.txt', reason: t.value.errors.disk }])
  })

  it('says that the name of a folder is taken, and copies the rest', async () => {
    usb.write('dir', 'a file')
    const reason = t.value.nameTaken
    expect(await copy()).toEqual([{ name: 'dir', reason }, { name: 'dir/deep', reason }])
    expect(usb.contents()).toEqual({ dir: 'a file', 'a.txt': 'same', 'z/d.txt': 'd' })
  })

  it('names the files when the compared folder itself gives a problem', async () => {
    vi.spyOn(stick, 'names').mockRejectedValueOnce(new DOMException('No', 'NotReadableError'))
    expect(await copy()).toEqual([{ name: 'a.txt', reason: t.value.errors.notReadable }])
    expect(Object.keys(usb.contents())).toEqual(['dir/b.txt', 'dir/deep/c.txt', 'z/d.txt'])
  })
})
