// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiskFolder, fileEntry, MemoryFolder, NameTakenError, type Entry, type Folder } from '../folders'
import { copyEntries, deleteEntries, explainError, moveEntries, renameEntry, StoppedError } from '../operations'
import { findLeftovers, removeLeftovers } from '../leftovers'
import { DiskTrash, TRASH } from '../trash'
import { FakeDisk, goneFile } from './fakeDisk'
import { fakeLocks } from './fakeLocks'

const text = (name: string, content: string) => fileEntry(new File([content], name))

async function find(folder: Folder, name: string): Promise<Entry> {
  const entry = (await folder.list()).find((item) => item.name === name)
  if (!entry) throw new Error(`${name} is missing`)
  return entry
}

async function openFolder(folder: Folder, name: string): Promise<Folder> {
  const entry = await find(folder, name)
  if (entry.kind !== 'directory') throw new Error(`${name} is not a folder`)
  return entry.open()
}

let disk: FakeDisk
let folder: DiskFolder

beforeEach(() => {
  disk = new FakeDisk()
  folder = new DiskFolder(disk.root)
})

describe.each([
  ['DiskFolder', () => new DiskFolder(new FakeDisk().root)],
  ['MemoryFolder', () => new MemoryFolder('memory')],
])('%s', (_, create) => {
  it('keeps files and folders, and replaces contents', async () => {
    const target = create()
    await target.put('a.txt', text('a.txt', 'old'))
    await target.put('a.txt', text('a.txt', 'new'))
    await target.createFolder('sub')
    expect((await target.names()).sort()).toEqual(['a.txt', 'sub'])
    const file = await find(target, 'a.txt')
    expect(file.kind === 'file' && (await (await file.read()).text())).toBe('new')
  })

  it('never makes a new item on a name that is taken', async () => {
    const target = create()
    await target.createFile('a.txt', text('a.txt', 'old'))
    await target.createFolder('sub')
    for (const name of ['a.txt', 'sub']) {
      await expect(target.createFile(name, text(name, 'new'))).rejects.toThrow(NameTakenError)
      await expect(target.createFolder(name)).rejects.toThrow(NameTakenError)
    }
    const file = await find(target, 'a.txt')
    expect(file.kind === 'file' && (await (await file.read()).text())).toBe('old')
  })

  it('only removes a folder with something in it when asked to', async () => {
    const target = create()
    await (await target.createFolder('sub')).put('a.txt', text('a.txt', 'a'))
    await expect(target.removeSingle('sub')).rejects.toThrow()
    expect(await target.names()).toEqual(['sub'])
    await target.remove('sub')
    expect(await target.names()).toEqual([])
  })

  it('knows what is inside it', async () => {
    const target = create()
    const inner = await (await target.createFolder('a')).createFolder('b')
    expect(await target.contains(inner)).toBe(true)
    expect(await target.contains(target)).toBe(true)
    expect(await inner.contains(target)).toBe(false)
  })
})

describe('saving on disk', () => {
  it.each(['create', 'write', 'close'] as const)('keeps the existing file when %s fails', async (step) => {
    disk.write('a.txt', 'old')
    disk.fail(step, 'a.txt', 'QuotaExceededError')
    await expect(folder.put('a.txt', text('a.txt', 'new'))).rejects.toThrow()
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
  })

  it.each(['create', 'write', 'close'] as const)('leaves no new file when %s fails', async (step) => {
    disk.fail(step, 'a.txt', 'QuotaExceededError')
    await expect(folder.put('a.txt', text('a.txt', 'new'))).rejects.toThrow()
    expect(disk.contents()).toEqual({})
  })

  it('does not keep half a file when reading stops halfway', async () => {
    disk.write('a.txt', 'old')
    const broken = {
      ...text('a.txt', ''),
      writeTo: async (target: WritableStream<Uint8Array<ArrayBuffer>>) => {
        const writer = target.getWriter()
        await writer.write(new TextEncoder().encode('half'))
        writer.releaseLock()
        throw new DOMException('gone', 'NotReadableError')
      },
    }
    await expect(folder.put('a.txt', broken)).rejects.toThrow('gone')
    expect(disk.contents()).toEqual({ 'a.txt': 'old' })
  })

  it('asks for access only when it has none', async () => {
    expect(await folder.allowChanges()).toBe(true)
    disk.permission = 'prompt'
    disk.answer = 'denied'
    expect(await folder.allowChanges()).toBe(false)
    disk.permission = 'prompt'
    disk.answer = 'granted'
    expect(await (await folder.createFolder('sub')).allowChanges()).toBe(true)
  })
})

describe('copying and moving on disk', () => {
  it('stops when asked, and keeps what was not moved yet', async () => {
    disk.write('from/a.txt', 'a')
    disk.write('from/b.txt', 'b')
    const from = await openFolder(folder, 'from')
    const controller = new AbortController()
    const onProgress = ({ name }: { name: string }) => {
      if (name === 'b.txt') controller.abort()
    }
    const target = await folder.createFolder('to')
    const job = moveEntries(await from.list(), from, target, { signal: controller.signal, onProgress })
    await expect(job).rejects.toThrow()
    expect(disk.contents()).toEqual({ 'to/a.txt': 'a', 'from/b.txt': 'b' })
  })

  it('starts no new file after Stop', async () => {
    // A working copy takes a file in one go, so only the check between files can stop this.
    const target = new MemoryFolder('to')
    const controller = new AbortController()
    const items = ['a.txt', 'b.txt', 'c.txt'].map((name) => text(name, name))
    const onProgress = ({ name }: { name: string }) => {
      if (name === 'b.txt') controller.abort()
    }
    const job = copyEntries(items, target, { signal: controller.signal, onProgress })
    await expect(job).rejects.toThrow()
    expect(await target.names()).toEqual(['a.txt', 'b.txt'])
  })

  it('does nothing when the target is the same folder', async () => {
    disk.write('sub/a.txt', 'a')
    const [first, second] = [await openFolder(folder, 'sub'), await openFolder(folder, 'sub')]
    expect(await moveEntries(await first.list(), first, second)).toEqual([])
    expect(disk.contents()).toEqual({ 'sub/a.txt': 'a' })
  })

  it('keeps names in subfolders that only differ in case', async () => {
    const source = new MemoryFolder('zip')
    source.add(['sub'], text('README', 'upper'))
    source.add(['sub'], text('readme', 'lower'))
    const newNames: string[] = []
    const onNewName = (path: string) => newNames.push(path)
    expect(await copyEntries(await source.list(), folder, { onNewName })).toEqual([])
    expect(disk.contents()).toEqual({ 'sub/README': 'upper', 'sub/readme (2)': 'lower' })
    expect(newNames).toEqual(['sub/readme (2)'])
  })

  it('keeps such names on a disk of Linux after rename, delete and Undo', async () => {
    disk = new FakeDisk('linux')
    folder = new DiskFolder(disk.root)
    for (const path of ['proj/README', 'proj/readme', 'A.txt', 'a.txt']) disk.write(path, path)
    expect(await renameEntry(await find(folder, 'proj'), 'other', folder)).toEqual([])
    expect(await renameEntry(await find(folder, 'a.txt'), 'A.txt', folder)).toHaveLength(1)
    const before = disk.contents()
    expect(before).toMatchObject({ 'other/README': 'proj/README', 'other/readme': 'proj/readme' })
    const trash = new DiskTrash(disk.root)
    expect(await trash.take(await folder.list(), folder, {})).toEqual([])
    expect(await trash.restore(folder, {})).toEqual([])
    expect(disk.contents()).toEqual(before)
  })

  it('repairs names that Chromium refuses, and leaves nothing out', async () => {
    const paths = {
      ' 01 Track.mp3': '01 Track.mp3',
      '~$Report.docx': '_$Report.docx',
      'fam 👨‍👩‍👧.txt': 'fam 👨👩👧.txt',
      'می\u200cخواهم.txt': 'میخواهم.txt',
      'soft\u00adhyphen.txt': 'softhyphen.txt',
      'softhyphen.txt': 'softhyphen (2).txt',
      ' folder/\u00a0in.txt\u00a0': 'folder/in.txt',
      '\u200b': '_',
      'ok.txt': 'ok.txt',
    }
    const source = new MemoryFolder('zip')
    for (const path of Object.keys(paths)) {
      const parts = path.split('/')
      source.add(parts.slice(0, -1), text(parts.at(-1)!, path))
    }
    const newNames: string[] = []
    const onNewName = (path: string) => newNames.push(path)
    expect(await copyEntries(await source.list(), folder, { onNewName })).toEqual([])
    const expected = Object.entries(paths).map(([from, to]) => [to, from])
    expect(disk.contents()).toEqual(Object.fromEntries(expected))
    expect(newNames).toHaveLength(9)
  })

  it('writes long names from a zip in a shorter form', async () => {
    const source = new MemoryFolder('zip')
    const long = 'a'.repeat(250)
    for (const end of ['1', '2']) source.add([], text(`${long}${end}.txt`, end))
    expect(await copyEntries(await source.list(), folder)).toEqual([])
    expect(disk.contents()).toEqual({
      [`${'a'.repeat(236)}.txt`]: '1',
      [`${'a'.repeat(232)} (2).txt`]: '2',
    })
  })

  it('can delete a file with a long name when the browser has to copy it', async () => {
    const name = `${'a'.repeat(250)}.txt`
    disk.write(name, 'contents')
    const trash = new DiskTrash(disk.root)
    expect(await trash.take(await folder.list(), folder, {})).toEqual([])
    expect(await folder.names()).toEqual([TRASH])
    expect(await trash.restore(folder, {})).toEqual([])
    expect(disk.contents()).toEqual({ [`${'a'.repeat(236)}.txt`]: 'contents' })
  })

  it('names the length when a file with a long name can not be saved', async () => {
    const name = `${'a'.repeat(250)}.txt`
    disk.write(name, 'old')
    const error = await folder.put(name, text(name, 'new')).catch((reason: unknown) => reason)
    expect(explainError(error)).toBe('This name is too long for the browser to write.')
    expect(disk.contents()).toEqual({ [name]: 'old' })
  })

  it('leaves out items without a readable name, and reports them for a copy', async () => {
    disk.write('from/a.txt', 'a')
    disk.write('from/', 'bytes that are not text')
    disk.write('to/x.txt', 'x')
    const from = await openFolder(folder, 'from')
    expect(await from.names()).toEqual(['a.txt'])
    expect((await from.list()).map(({ name }) => name)).toEqual(['a.txt'])
    expect(from.unnamed).toBe(1)
    const failures = await copyEntries([await find(folder, 'from')], await openFolder(folder, 'to'))
    expect(failures).toMatchObject([{ name: 'from', reason: expect.stringContaining('1 item has a name') }])
    expect(disk.contents()).toHaveProperty('to/from/a.txt')
  })

  it('leaves the original in place when one file in a folder fails', async () => {
    disk.write('from/a.txt', 'a')
    disk.write('from/b.txt', 'b')
    disk.fail('getFile', 'b.txt', 'NotReadableError')
    const target = await folder.createFolder('to')
    expect(await moveEntries([await find(folder, 'from')], folder, target)).toHaveLength(1)
    expect(disk.contents()).toMatchObject({ 'from/a.txt': 'a', 'from/b.txt': 'b' })
  })

  it('never removes hidden files with their folder', async () => {
    disk.write('app/readme.txt', 'r')
    disk.write('app/core.dll', 'd')
    const target = await folder.createFolder('to')
    expect(await moveEntries([await find(folder, 'app')], folder, target)).toHaveLength(1)
    expect(disk.contents()).toEqual({ 'to/app/readme.txt': 'r', 'app/core.dll': 'd' })
  })

  describe('with a hidden file deeper inside', () => {
    beforeEach(() => {
      disk.write('mix/a.txt', 'a')
      disk.write('mix/deep/s.lnk', 's')
      disk.write('mix/deep/z.txt', 'z')
      disk.write('mix/sub/b.txt', 'b')
      disk.write('mix/y.txt', 'y')
    })

    it.each([
      ['move', 'to/mix', async () => moveEntries([await find(folder, 'mix')], folder, await folder.openFolder('to'))],
      ['rename', 'new', async () => renameEntry(await find(folder, 'mix'), 'new', folder)],
      ['change of case', 'Mix (2)', async () => renameEntry(await find(folder, 'mix'), 'Mix', folder)],
    ])('only that file stays after a %s', async (_, target, run) => {
      const failures = await run()
      expect(failures[0]).toMatchObject({ name: 'mix' })
      expect(failures[0]!.reason).toContain('browser hides')
      expect(failures.slice(1).map(({ name }) => name)).toEqual(target === 'Mix (2)' ? [target] : [])
      expect(disk.contents()).toEqual({
        'mix/deep/s.lnk': 's',
        [`${target}/a.txt`]: 'a',
        [`${target}/deep/z.txt`]: 'z',
        [`${target}/sub/b.txt`]: 'b',
        [`${target}/y.txt`]: 'y',
      })
    })

    it('only that file stays after a delete and undo', async () => {
      const trash = new DiskTrash(disk.root)
      expect(await trash.take([await find(folder, 'mix')], folder, {})).toHaveLength(1)
      expect(await trash.restore(folder, {})).toEqual([])
      expect(disk.contents()).toEqual({
        'mix/deep/s.lnk': 's',
        'mix (2)/a.txt': 'a',
        'mix (2)/deep/z.txt': 'z',
        'mix (2)/sub/b.txt': 'b',
        'mix (2)/y.txt': 'y',
      })
    })
  })

  it.each(['works', 'broken'] as const)('say that a link stays behind when it %s', async (link) => {
    disk.write('links/a.txt', 'a')
    disk.link('links/s', link)
    const [moved, ...others] = await renameEntry(await find(folder, 'links'), 'new', folder)
    expect(others).toEqual([])
    expect(moved!.reason).toMatch(/symbolic links.*file manager/)
    expect(disk.contents()).toEqual({ 'links/s': '', 'new/a.txt': 'a' })

    const [deleted] = await deleteEntries([await find(folder, 'links')], folder)
    expect(deleted!.reason).toMatch(/links.*can’t be removed here.*file manager/)
    expect(deleted!.reason).not.toContain('was moved')
    expect(disk.contents()).toEqual({ 'links/s': '', 'new/a.txt': 'a' })
  })

  it('names every original that can not be removed, and removes the others', async () => {
    for (const name of ['1', '2', '3']) disk.write(`from/${name}.txt`, name)
    disk.fail('remove', '2.txt', 'NoModificationAllowedError')
    const target = await folder.createFolder('to')
    const failures = await moveEntries([await find(folder, 'from')], folder, target)
    expect(failures).toMatchObject([{ name: 'from/2.txt', item: 'from' }])
    expect(failures[0]!.reason).toContain('the original is still there')
    const moved = { 'to/from/1.txt': '1', 'to/from/2.txt': '2', 'to/from/3.txt': '3' }
    expect(disk.contents()).toEqual({ 'from/2.txt': '2', ...moved })
  })

  it('renames when only the case changes', async () => {
    disk.write('a.txt', 'a')
    expect(await renameEntry(await find(folder, 'a.txt'), 'A.txt', folder)).toEqual([])
    expect(disk.contents()).toEqual({ 'A.txt': 'a' })
  })

  it('reports what could not be deleted and continues', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    disk.fail('remove', 'a.txt', 'NoModificationAllowedError')
    const failures = await deleteEntries(await folder.list(), folder)
    expect(failures.map(({ name }) => name)).toEqual(['a.txt'])
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
  })
})

describe('a project with a .git folder', () => {
  const PROJECT = { 'code/app/.git/config': 'c', 'code/app/a.txt': 'a', 'code/b.txt': 'b' }
  const project = () => find(folder, 'code')

  beforeEach(() => {
    for (const [path, content] of Object.entries(PROJECT)) disk.write(path, content)
  })

  it.each([
    ['move', async () => moveEntries([await project()], folder, await folder.openFolder('to'))],
    ['rename', async () => renameEntry(await project(), 'new', folder)],
    ['delete', async () => new DiskTrash(disk.root).take([await project()], folder, {})],
  ])('is left alone by a %s, with the reason', async (_, run) => {
    const [failure, ...others] = await run()
    expect(others).toEqual([])
    expect(failure).toMatchObject({ name: 'code/app/.git', item: 'code' })
    expect(failure!.reason).toContain('doesn’t let sites create “.git”')
    const { 'to/': _empty, ...left } = disk.contents()
    expect(left).toEqual(PROJECT)
  })

  it('is copied without it, and the message says so', async () => {
    const target = await folder.openFolder('to')
    const failures = await copyEntries([await project()], target)
    expect(failures).toMatchObject([{ name: 'code/app/.git' }])
    expect(failures[0]!.reason).toContain('doesn’t let sites create “.git”')
    expect(disk.contents()).toEqual({ ...PROJECT, 'to/code/app/a.txt': 'a', 'to/code/b.txt': 'b' })
  })
})

describe('a file that can not be used', () => {
  it.each([
    ['NotFoundError', 'It no longer exists'],
    ['NotReadableError', 'It can’t be read'],
    ['AbortError', 'It can’t be read'],
  ])('is not blamed on its name when reading gives %s', async (reason, message) => {
    const failures = await copyEntries([fileEntry(goneFile('b.txt', reason)), text('c.txt', 'c')], folder)
    expect(failures).toMatchObject([{ name: 'b.txt', reason: expect.stringContaining(message) }])
    expect(disk.contents()).toEqual({ 'c.txt': 'c' })
  })

  it('still says when the browser refuses the name', async () => {
    const refused = 'The browser doesn’t allow this file name or file type.'
    disk.write('c.txt', 'c')
    const renamed = await renameEntry(await find(folder, 'c.txt'), 'a:b.txt', folder)
    expect(renamed).toMatchObject([{ reason: refused }])
    for (const make of [folder.put('a:b', text('a', 'a')), folder.createFolder('a:b'), folder.openFolder('a:b')]) {
      expect(explainError(await make.catch((error: unknown) => error))).toBe(refused)
    }
  })
})

describe('names that a disk sees as equal', () => {
  const COMPOSED = 'r\u00e9sum\u00e9'
  const SEPARATE = 're\u0301sume\u0301'

  beforeEach(() => {
    disk = new FakeDisk('mac')
    folder = new DiskFolder(disk.root)
  })

  it.each([
    [SEPARATE, COMPOSED],
    [COMPOSED, SEPARATE],
  ])('keep a file and a folder when renaming %j to %j', async (from, to) => {
    disk.write(`${from}.txt`, 'only copy')
    disk.write(`${from}/a.txt`, 'a')
    const [file, inner] = [`${from}.txt`, from].map((name) => name.normalize('NFD'))
    expect(await renameEntry(await find(folder, file!), `${to}.txt`, folder)).toEqual([])
    expect(await renameEntry(await find(folder, inner!), to, folder)).toEqual([])
    expect(disk.contents()).toEqual({ [`${SEPARATE}.txt`]: 'only copy', [`${SEPARATE}/a.txt`]: 'a' })
  })

  it.each([copyEntries, (items: Entry[], target: Folder) => moveEntries(items, folder, target)])(
    'get a number when copying or moving',
    async (put) => {
      disk.write(`to/${SEPARATE}.txt`, 'old')
      const source = { ...text(`${COMPOSED}.txt`, 'new') }
      if (put !== copyEntries) disk.write(source.name, 'new')
      const target = await openFolder(folder, 'to')
      expect(await put([source], target)).toEqual([])
      expect(disk.contents()).toEqual({
        [`to/${SEPARATE}.txt`]: 'old',
        [`to/${SEPARATE} (2).txt`]: 'new',
      })
    },
  )

  it('keep a Greek file that only changes its last letter', async () => {
    disk = new FakeDisk()
    folder = new DiskFolder(disk.root)
    disk.write('οδόσ.txt', 'only copy')
    expect(await renameEntry(await find(folder, 'οδόσ.txt'), 'οδός.txt', folder)).toEqual([])
    expect(disk.contents()).toEqual({ 'οδός.txt': 'only copy' })
  })

  it('stop a rename before anything changes, also when only the disk knows they are equal', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    // As if this disk had a rule that the app doesn't know.
    folder.names = async () => ['a.txt']
    expect(await renameEntry(await find(folder, 'a.txt'), 'b.txt', folder)).toHaveLength(1)
    expect(disk.contents()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' })
  })
})

describe('files that another program saves during a job', () => {
  const LATER = Date.UTC(2026, 6, 1)
  const save = (path: string) => disk.write(path, 'NEW', LATER)
  const doc = () => find(folder, 'doc.txt')

  beforeEach(() => {
    disk.write('doc.txt', 'old')
    disk.write('Photos/1.jpg', '1')
    disk.write('Photos/2.jpg', '2')
  })

  it.each([
    ['move', async () => moveEntries([await doc()], folder, await folder.openFolder('to'))],
    ['rename', async () => renameEntry(await doc(), 'new.txt', folder)],
    ['delete', async () => new DiskTrash(disk.root).take([await doc()], folder, {})],
  ])('stay where they are after a %s', async (action, run) => {
    // While it is being copied, and between copying and removing.
    for (const step of ['write', 'close'] as const) {
      disk.write('doc.txt', 'old')
      disk.when(step, action === 'rename' ? 'new.txt' : 'doc.txt', () => save('doc.txt'))
      const [failure, ...others] = await run()
      expect(others).toEqual([])
      expect(failure).toMatchObject({ item: 'doc.txt', changed: true })
      expect(failure!.reason).toContain('Another program changed it')
      const kept = Object.entries(disk.contents()).filter(([path]) => !path.startsWith('Photos') && path !== 'to/')
      expect(kept).toEqual([['doc.txt', 'NEW']])
    }
  })

  it.each([
    ['with another time but the same size', 'ABC', LATER],
    ['that became shorter', 'o', undefined],
  ])('are not copied %s', async (_, content, modified) => {
    const target = await folder.createFolder('to')
    disk.when('write', 'doc.txt', () => disk.write('doc.txt', content, modified))
    expect(await copyEntries([await doc()], target)).toMatchObject([{ name: 'doc.txt', changed: true }])
    expect(disk.contents()).toMatchObject({ 'doc.txt': content, 'to/': '' })
  })

  it('keep their whole folder in place', async () => {
    const target = await folder.createFolder('to')
    disk.when('write', '2.jpg', () => save('Photos/1.jpg'))
    const failures = await moveEntries([await find(folder, 'Photos')], folder, target)
    expect(failures).toMatchObject([{ name: 'Photos/1.jpg', item: 'Photos', changed: true }])
    expect(disk.contents()).toMatchObject({ 'Photos/1.jpg': 'NEW', 'Photos/2.jpg': '2', 'to/': '' })
  })

  it('are not removed, and neither is the copy, once removing has begun', async () => {
    const target = await folder.createFolder('to')
    disk.when('remove', '1.jpg', () => save('Photos/2.jpg'))
    const failures = await moveEntries([await find(folder, 'Photos')], folder, target)
    expect(failures).toMatchObject([{ name: 'Photos/2.jpg', changed: true }])
    const contents = { 'Photos/2.jpg': 'NEW', 'to/Photos/1.jpg': '1', 'to/Photos/2.jpg': '2' }
    expect(disk.contents()).toMatchObject(contents)
  })

  it('that are gone leave the copy, because it may be the last one', async () => {
    const target = await folder.createFolder('to')
    const entries = [await doc()]
    disk.when('close', 'doc.txt', () => void folder.remove('doc.txt'))
    expect(await moveEntries(entries, folder, target)).toHaveLength(1)
    expect(disk.contents()).toMatchObject({ 'to/doc.txt': 'old' })
  })

  it('can be moved inside a working copy, also when the file on disk is gone', async () => {
    const memory = new MemoryFolder('memory')
    await copyEntries([await doc()], memory)
    await folder.remove('doc.txt')
    const sub = await memory.createFolder('sub')
    expect(await moveEntries([await find(memory, 'doc.txt')], memory, sub)).toEqual([])
    expect(await sub.names()).toEqual(['doc.txt'])
  })
})

describe('a write that the browser never answers', () => {
  const LIMIT = 2000
  let target: DiskFolder

  beforeEach(async () => {
    disk.write('from/a.txt', 'a')
    disk.write('from/b.txt', 'b')
    target = await folder.openFolder('to')
    disk.stall('b.txt')
  })

  const items = async () => (await openFolder(folder, 'from')).list()

  it.each(['copy', 'move'])('can be stopped during a %s', async (action) => {
    const controller = new AbortController()
    let stopped = 0
    const stop = () => {
      stopped = Date.now()
      controller.abort()
    }
    const source = await openFolder(folder, 'from')
    const options = {
      signal: controller.signal,
      onProgress: ({ name }: { name: string }) => name === 'b.txt' && setTimeout(stop, 100),
    }
    const job =
      action === 'copy'
        ? copyEntries(await items(), target, options)
        : moveEntries(await items(), source, target, options)
    await expect(job).rejects.toThrow(StoppedError)
    expect(Date.now() - stopped).toBeLessThan(LIMIT)
    const left = action === 'copy' ? { 'from/a.txt': 'a' } : {}
    expect(disk.contents()).toEqual({ ...left, 'from/b.txt': 'b', 'to/a.txt': 'a' })
  })

  it('gives control back in time and names the file, also when that can not be removed', async () => {
    const controller = new AbortController()
    disk.fail('remove', 'b.txt', 'NoModificationAllowedError')
    const job = copyEntries(await items(), target, { signal: controller.signal })
    await new Promise((done) => setTimeout(done, 100))
    const stopped = Date.now()
    controller.abort()
    await expect(job).rejects.toMatchObject({ failures: [{ name: 'b.txt' }] })
    expect(Date.now() - stopped).toBeLessThan(LIMIT)
  })

  it('ends when access is withdrawn, without trying the other files', async () => {
    disk.write('from/c.txt', 'c')
    const onProgress = vi.fn()
    const job = copyEntries(await items(), target, { onProgress })
    disk.permission = 'prompt'
    const error = await job.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StoppedError)
    expect(explainError(error)).toContain('no permission')
    expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'c.txt' }))
  })
})

describe('names that appear during a job', () => {
  it('make a file and a folder get a number', async () => {
    disk.write('from/a.txt', 'mine')
    disk.write('from/sub/b.txt', 'mine')
    const target = await folder.createFolder('to')
    const appear = ({ name }: { name: string }) => {
      if (name === 'a.txt') disk.write('to/a.txt', 'other')
      if (name === 'sub') disk.write('to/sub/b.txt', 'other')
    }
    const items = await (await openFolder(folder, 'from')).list()
    expect(await copyEntries(items, target, { onProgress: appear })).toEqual([])
    expect(disk.contents()).toMatchObject({
      'to/a.txt': 'other',
      'to/a (2).txt': 'mine',
      'to/sub/b.txt': 'other',
      'to/sub (2)/b.txt': 'mine',
    })
  })

  it('never replace a file that the browser hides', async () => {
    disk.write('to/desktop.ini', 'other')
    const target = await openFolder(folder, 'to')
    expect(await copyEntries([text('desktop.ini', 'mine')], target)).toEqual([])
    expect(disk.contents()).toEqual({ 'to/desktop.ini': 'other', 'to/desktop (2).ini': 'mine' })
  })
})

describe('two tabs', () => {
  beforeEach(() => void vi.stubGlobal('navigator', { locks: fakeLocks() }))
  afterEach(() => void vi.unstubAllGlobals())

  it('keep every file when both move the same names to one folder', async () => {
    const names = Array.from({ length: 10 }, (_, index) => `f${index}.txt`)
    for (const name of names) {
      disk.write(`one/${name}`, `one ${name}`)
      disk.write(`two/${name}`, `two ${name}`)
    }
    const move = async (from: string) => {
      const tab = new DiskFolder(disk.root)
      const source = await openFolder(tab, from)
      return moveEntries(await source.list(), source, await tab.openFolder('to'))
    }
    expect(await Promise.all([move('one'), move('two')])).toEqual([[], []])
    const expected = names.flatMap((name) => [`one ${name}`, `two ${name}`])
    expect(Object.values(disk.contents()).filter(Boolean).sort()).toEqual(expected.sort())
  })

  it('keep both files when they delete the same name at the same moment', async () => {
    disk.write('one/a.txt', 'one')
    disk.write('two/a.txt', 'two')
    vi.useFakeTimers({ now: new Date(2026, 11, 23), toFake: ['Date'] })
    const take = async (from: string) => {
      const source = await openFolder(new DiskFolder(disk.root), from)
      const trash = new DiskTrash(disk.root)
      expect(await trash.take(await source.list(), source, {})).toEqual([])
      return () => trash.restore(source, {})
    }
    const undo = await Promise.all([take('one'), take('two')])
    vi.useRealTimers()
    await Promise.all(undo.map((run) => run()))
    expect(disk.contents()).toEqual({ 'one/a.txt': 'one', 'two/a.txt': 'two' })
  })

  it('can stop while waiting for the other one', async () => {
    let release = () => {}
    navigator.locks.request('web-files new name', {}, () => new Promise<void>((done) => (release = done)))
    const controller = new AbortController()
    const job = copyEntries([text('a.txt', 'a')], folder, { signal: controller.signal })
    controller.abort()
    release()
    await expect(job).rejects.toThrow()
    expect(disk.contents()).toEqual({})
  })
})

describe('deleted files on disk', () => {
  const NOW = new Date(2026, 11, 23, 15, 4, 5)

  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }))
  afterEach(() => void vi.useRealTimers())

  it('come back, and leave no empty folders behind', async () => {
    disk.write('a.txt', 'a')
    const trash = new DiskTrash(disk.root)
    expect(await trash.take(await folder.list(), folder, {})).toEqual([])
    expect(disk.contents()).toEqual({ [`${TRASH}/2026-12-23 15.04.05/a.txt`]: 'a' })
    expect(await trash.restore(folder, {})).toEqual([])
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
  })

  it('stay apart when deleted in the same second', async () => {
    disk.write('a.txt', 'first')
    await new DiskTrash(disk.root).take(await folder.list(), folder, {})
    disk.write('a.txt', 'second')
    const second = new DiskTrash(disk.root)
    await second.take([await find(folder, 'a.txt')], folder, {})
    expect(Object.values(disk.contents())).toEqual(['first', 'second'])
    await second.restore(folder, {})
    expect(disk.contents()).toEqual({ [`${TRASH}/2026-12-23 15.04.05/a.txt`]: 'first', 'a.txt': 'second' })
  })

  it.each(['tool.dll', '2026-12-23 15.04.05/tool.dll'])('leave a hidden file in place: %s', async (path) => {
    disk.write('a.txt', 'a')
    const trash = new DiskTrash(disk.root)
    await trash.take(await folder.list(), folder, {})
    disk.write(`${TRASH}/${path}`, 'other')
    expect(await trash.restore(folder, {})).toEqual([])
    expect(disk.contents()).toEqual({ 'a.txt': 'a', [`${TRASH}/${path}`]: 'other' })
  })

  it('say what is missing when another program removed them', async () => {
    disk.write('a.txt', 'a')
    disk.write('b.txt', 'b')
    const trash = new DiskTrash(disk.root)
    await trash.take(await folder.list(), folder, {})
    const deleted = await folder.openFolder(TRASH)
    const [dated] = await deleted.names()
    await (await deleted.openFolder(dated!)).remove('a.txt')
    expect(await trash.restore(folder, {})).toMatchObject([{ name: 'a.txt', reason: expect.stringContaining('no longer in the deleted') }])
    expect(disk.contents()).toEqual({ 'b.txt': 'b' })
  })

  it('are not made again when everything in them is gone', async () => {
    disk.write('a.txt', 'a')
    const trash = new DiskTrash(disk.root)
    await trash.take(await folder.list(), folder, {})
    await folder.remove(TRASH)
    expect(await trash.restore(folder, {})).toMatchObject([{ name: 'a.txt' }])
    expect(trash.canRestore).toBe(false)
    expect(disk.contents()).toEqual({})
  })

  it('are kept when they can not be put back', async () => {
    disk.write('a.txt', 'a')
    const trash = new DiskTrash(disk.root)
    await trash.take(await folder.list(), folder, {})
    disk.fail('write', 'a.txt', 'QuotaExceededError')
    expect(await trash.restore(folder, {})).toHaveLength(1)
    expect(Object.values(disk.contents())).toEqual(['a'])
  })

  it('leave the original alone when there is no room for a copy', async () => {
    disk.write('a.txt', 'a')
    disk.fail('write', 'a.txt', 'QuotaExceededError')
    expect(await new DiskTrash(disk.root).take(await folder.list(), folder, {})).toHaveLength(1)
    expect(disk.contents()).toEqual({ 'a.txt': 'a' })
  })
})

describe('incomplete copies', () => {
  const PHOTOS = { 'Photos/1.jpg': '1', 'Photos/2.jpg': '2', 'Photos/sub/3.jpg': '3' }
  const photos = () => find(folder, 'Photos')

  beforeEach(() => {
    for (const [path, content] of Object.entries(PHOTOS)) disk.write(path, content)
  })

  /** Presses Stop when the job starts with this file. */
  function stopAt(file: string) {
    const controller = new AbortController()
    const onProgress = ({ name }: { name: string }) => {
      if (name.endsWith(file)) controller.abort()
    }
    return { signal: controller.signal, onProgress }
  }

  const failuresOf = async (job: Promise<unknown>) => {
    const error = await job.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StoppedError)
    return (error as StoppedError).failures
  }

  it('are gone after a failed move, rename or delete', async () => {
    const target = await folder.createFolder('to')
    disk.fail('write', '3.jpg', 'QuotaExceededError')
    const all = { ...PHOTOS, 'to/': '' }
    expect(await moveEntries([await photos()], folder, target)).toHaveLength(1)
    expect(disk.contents()).toEqual(all)
    expect(await renameEntry(await photos(), 'Pics', folder)).toHaveLength(1)
    expect(disk.contents()).toEqual(all)
    expect(await new DiskTrash(disk.root).take([await photos()], folder, {})).toHaveLength(1)
    expect(disk.contents()).toEqual(all)
  })

  it('are gone after Stop', async () => {
    const target = await folder.createFolder('to')
    const all = { ...PHOTOS, 'to/': '' }
    const [stop, trash] = [() => stopAt('3.jpg'), new DiskTrash(disk.root)]
    expect(await failuresOf(moveEntries([await photos()], folder, target, stop()))).toEqual([])
    expect(await failuresOf(copyEntries([await photos()], target, stop()))).toEqual([])
    expect(await failuresOf(renameEntry(await photos(), 'Pics', folder, stop()))).toEqual([])
    expect(await failuresOf(trash.take([await photos()], folder, stop()))).toEqual([])
    expect(disk.contents()).toEqual(all)
  })

  it('never take files along that were there before, or that another program added', async () => {
    disk.write('to/Photos/1.jpg', 'before')
    const target = await openFolder(folder, 'to')
    disk.fail('write', '3.jpg', 'QuotaExceededError')
    const onProgress = ({ name }: { name: string }) => {
      if (name === 'Photos (2)/sub') disk.write('to/Photos (2)/other.txt', 'other')
    }
    expect(await moveEntries([await photos()], folder, target, { onProgress })).toHaveLength(1)
    expect(disk.contents()).toEqual({
      ...PHOTOS,
      'to/Photos/1.jpg': 'before',
      'to/Photos (2)/other.txt': 'other',
    })
  })

  it('stay complete when removing the original fails', async () => {
    disk.fail('remove', '2.jpg', 'NoModificationAllowedError')
    const target = await folder.createFolder('to')
    expect(await moveEntries([await photos()], folder, target)).toHaveLength(1)
    const copies = Object.entries(PHOTOS).map(([path, content]) => [`to/${path}`, content])
    expect(disk.contents()).toMatchObject(Object.fromEntries(copies))
  })

  it('keep the files that worked when a plain copy has a failure', async () => {
    const target = await folder.createFolder('to')
    disk.fail('write', '2.jpg', 'QuotaExceededError')
    expect(await copyEntries([await photos()], target)).toMatchObject([{ name: 'Photos/2.jpg' }])
    expect(disk.contents()).toMatchObject({ 'to/Photos/1.jpg': '1', 'to/Photos/sub/3.jpg': '3' })
    expect(disk.contents()).not.toHaveProperty('to/Photos/2.jpg')
  })

  it('are removed again when the browser refuses it at first', async () => {
    disk.fail('write', 'new.txt', 'QuotaExceededError')
    disk.fail('remove', 'new.txt', 'NoModificationAllowedError', 2)
    expect(await copyEntries([text('new.txt', 'new')], folder)).toHaveLength(1)
    expect(disk.contents()).toEqual(PHOTOS)
  })

  it('are named when they can not be removed', async () => {
    disk.fail('remove', '1.jpg', 'NoModificationAllowedError')
    const target = await folder.createFolder('to')
    const failures = await failuresOf(copyEntries([await photos()], target, stopAt('2.jpg')))
    expect(failures).toMatchObject([{ name: 'Photos' }])
    expect(disk.contents()).toEqual({ ...PHOTOS, 'to/Photos/1.jpg': '1' })

    disk.repair()
    disk.fail('write', 'new.txt', 'QuotaExceededError')
    disk.fail('remove', 'new.txt', 'NoModificationAllowedError')
    const [failure, ...others] = await copyEntries([text('new.txt', 'new')], folder)
    expect(others).toEqual([])
    expect(failure!.reason).toContain('not enough free space')
    expect(failure!.reason).toContain('incomplete copy')
  })

  it('say which name a file has when a change of case stops halfway', async () => {
    disk.write('note.txt', 'only copy')
    let steps = 0
    const controller = new AbortController()
    const onProgress = () => {
      if (++steps === 2) controller.abort()
    }
    const options = { signal: controller.signal, onProgress }
    const failures = await failuresOf(renameEntry(await find(folder, 'note.txt'), 'Note.txt', folder, options))
    expect(disk.contents()).toEqual({ ...PHOTOS, 'Note (2).txt': 'only copy' })
    expect(failures).toMatchObject([{ name: 'Note (2).txt' }])
    expect(failures[0]!.reason).toContain('“note.txt”')
  })
})

describe('files that were never written completely', () => {
  const findAll = async () => findLeftovers(folder, await folder.list())

  beforeEach(() => {
    vi.stubGlobal('navigator', { locks: fakeLocks() })
    disk.write('big.bin', '')
    disk.write('big.bin.crswap', 'half')
  })
  afterEach(() => void vi.unstubAllGlobals())

  it('are only empty files with their own temporary file', async () => {
    disk.write('meant to be empty.txt', '')
    disk.write('full.txt', 'full')
    disk.write('full.txt.crswap', 'half')
    disk.write('lonely.txt.crswap', 'half')
    expect((await findAll()).map(({ name }) => name)).toEqual(['big.bin'])
  })

  it('are removed with that file, and nothing else', async () => {
    disk.write('other.txt', '')
    expect(await removeLeftovers(folder, await findAll())).toEqual([])
    expect(disk.contents()).toEqual({ 'other.txt': '' })
  })

  it.each([
    ['is complete by then', () => disk.write('big.bin', 'complete')],
    ['is being written again', () => disk.write('big.bin.crswap', 'half and more')],
    ['lost its temporary file', () => void disk.root.removeEntry('big.bin.crswap')],
  ])('stay when the file %s', async (_, change) => {
    const found = await findAll()
    change()
    const before = disk.contents()
    expect(await removeLeftovers(folder, found)).toMatchObject([{ name: 'big.bin' }])
    expect(disk.contents()).toEqual(before)
  })

  it('are not those that a tab is still writing, also after Stop', async () => {
    const found = await findAll()
    disk.write('from/big.bin', 'big')
    disk.stall('big.bin')
    const from = await folder.openFolder('from')
    const other = await folder.openFolder('to')
    const stop = new AbortController()
    const copying = copyEntries(await from.list(), other, { signal: stop.signal }).catch(() => {})
    await vi.waitFor(async () => expect(await findAll()).toEqual([]))
    expect(await removeLeftovers(folder, found)).toMatchObject([{ name: 'big.bin' }])
    stop.abort()
    await copying
    expect(disk.contents()).toMatchObject({ 'big.bin': '', 'big.bin.crswap': 'half' })
  })

  it('are found again when the write has ended', async () => {
    await (await folder.openFolder('to')).createFile('big.bin', text('big.bin', 'big'))
    expect(await findAll()).toHaveLength(1)
  })
})

describe('a browser that can move files', () => {
  const OLD = Date.UTC(2001, 1, 3)
  const dateOf = async (where: Folder, name: string) => {
    const entry = await find(where, name)
    return entry.kind === 'file' ? entry.modified?.getTime() : null
  }

  beforeEach(() => {
    disk.canMove = true
    for (const name of ['1', '2', '3']) disk.write(`from/${name}.txt`, name, OLD)
  })
  afterEach(() => void vi.useRealTimers())

  const from = async () => [await find(folder, 'from')]
  const ORIGINAL = { 'from/1.txt': '1', 'from/2.txt': '2', 'from/3.txt': '3' }
  const MOVED = { 'to/from/1.txt': '1', 'to/from/2.txt': '2', 'to/from/3.txt': '3' }

  it('keeps the date, and copies nothing', async () => {
    disk.write('a.txt', 'a', OLD)
    disk.fail('create', 'a.txt', 'QuotaExceededError')
    for (const name of ['1', '2', '3']) disk.fail('create', `${name}.txt`, 'QuotaExceededError')
    const to = await folder.openFolder('to')
    expect(await moveEntries([await find(folder, 'a.txt'), ...(await from())], folder, to)).toEqual([])
    expect(disk.contents()).toEqual({ 'to/a.txt': 'a', ...MOVED })
    expect(await dateOf(to, 'a.txt')).toBe(OLD)
    expect(await dateOf(await openFolder(to, 'from'), '2.txt')).toBe(OLD)
  })

  it.each(['b.txt', 'A.txt'])('keeps the date after renaming to %s', async (name) => {
    disk.write('a.txt', 'a', OLD)
    expect(await renameEntry(await find(folder, 'a.txt'), name, folder)).toEqual([])
    expect((await folder.names()).sort()).toEqual([name, 'from'].sort())
    expect(await dateOf(folder, name)).toBe(OLD)
  })

  it('keeps the date after deleting and undo', async () => {
    const trash = new DiskTrash(disk.root)
    expect(await trash.take(await from(), folder, {})).toEqual([])
    expect(await trash.restore(folder, {})).toEqual([])
    expect(disk.contents()).toEqual(ORIGINAL)
    expect(await dateOf(await openFolder(folder, 'from'), '1.txt')).toBe(OLD)
  })

  it('never replaces a file, also when two tabs move the same name', async () => {
    vi.stubGlobal('navigator', { locks: fakeLocks() })
    disk.write('one/a.txt', 'one')
    disk.write('two/a.txt', 'two')
    const to = await folder.openFolder('to')
    const move = async (name: string) => {
      const source = await openFolder(folder, name)
      return moveEntries(await source.list(), source, to)
    }
    expect(await Promise.all([move('one'), move('two')])).toEqual([[], []])
    vi.unstubAllGlobals()
    const { 'to/a.txt': first, 'to/a (2).txt': second } = disk.contents()
    expect([first, second].sort()).toEqual(['one', 'two'])
  })

  it('copies a file that the browser refuses to move, and every program', async () => {
    disk.write('from/run.sh', 'sh')
    disk.fail('move', '2.txt', 'InvalidModificationError')
    const moved = vi.spyOn(disk, 'move')
    expect(await moveEntries(await from(), folder, await folder.openFolder('to'))).toEqual([])
    expect(disk.contents()).toEqual({ ...MOVED, 'to/from/run.sh': 'sh' })
    expect(moved.mock.calls.map(([, , name]) => name)).toEqual(['1.txt', '2.txt', '3.txt'])
  })

  it('leaves a hidden file in place', async () => {
    disk.write('from/x.dll', 'x')
    const failures = await moveEntries(await from(), folder, await folder.openFolder('to'))
    expect(failures).toMatchObject([{ name: 'from', reason: expect.stringContaining('browser hides') }])
    expect(disk.contents()).toEqual({ ...MOVED, 'from/x.dll': 'x' })
  })

  it('moves everything back when one file fails', async () => {
    disk.fail('move', '3.txt', 'NoModificationAllowedError')
    disk.fail('getFile', '3.txt', 'NotReadableError')
    const failures = await moveEntries(await from(), folder, await folder.openFolder('to'))
    expect(failures).toMatchObject([{ name: 'from/3.txt' }])
    expect(disk.contents()).toEqual({ ...ORIGINAL, 'to/': '' })
    expect(await dateOf(await openFolder(folder, 'from'), '1.txt')).toBe(OLD)
  })

  it('moves everything back after Stop', async () => {
    const stop = new AbortController()
    disk.when('move', '2.txt', () => stop.abort())
    const moving = moveEntries(await from(), folder, await folder.openFolder('to'), { signal: stop.signal })
    await expect(moving).rejects.toThrow(StoppedError)
    expect(disk.contents()).toEqual({ ...ORIGINAL, 'to/': '' })
  })

  it('never removes a file that can not be moved back', async () => {
    const to = await folder.openFolder('to')
    disk.when('move', '3.txt', () => {
      disk.fail('move', '1.txt', 'NotAllowedError')
      disk.fail('move', '3.txt', 'NotAllowedError')
      disk.fail('getFile', '3.txt', 'NotReadableError')
    })
    const failures = await moveEntries(await from(), folder, to)
    expect(disk.contents()).toEqual({ 'to/from/1.txt': '1', 'from/2.txt': '2', 'from/3.txt': '3' })
    expect(failures.at(-1)!.reason).toContain('Some files are already in “to”')
    expect(failures.at(-1)!.reason).not.toContain('Delete')
  })

  it('loses nothing when the browser answers much later, and copies the next time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    disk.write('from/2.slow', 'slow')
    const go = disk.delayMove('2.slow')
    const to = await folder.openFolder('to')
    const moving = moveEntries(await from(), folder, to)
    await vi.advanceTimersByTimeAsync(6000)
    expect(await moving).toMatchObject([
      { name: 'from/2.slow', reason: 'The browser didn’t answer. Try again.' },
    ])
    expect(disk.contents()).toEqual({ ...ORIGINAL, 'from/2.slow': 'slow', 'to/': '' })

    const again = moveEntries(await from(), folder, to)
    await vi.advanceTimersByTimeAsync(6000)
    expect(await again).toEqual([])
    go()
    await vi.advanceTimersByTimeAsync(10)
    expect(disk.contents()).toEqual({ ...MOVED, 'to/from/2.slow': 'slow' })
  })

  it('still has the file when that answer comes right after giving up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    disk.write('b.late', 'late')
    const go = disk.delayMove('b.late')
    const moving = moveEntries([await find(folder, 'b.late')], folder, await folder.openFolder('to'))
    await vi.advanceTimersByTimeAsync(4999)
    go()
    await vi.advanceTimersByTimeAsync(2000)
    await moving
    const places = Object.entries(disk.contents()).filter(([, content]) => content === 'late')
    expect(places).toHaveLength(1)
  })
})
