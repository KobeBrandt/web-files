// @vitest-environment node
import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { describe, expect, it, vi } from 'vitest'
import { pickLanguage } from '@/i18n'
import { checksum, parseChecksum } from '../checksum'
import { fileEntry, MemoryFolder, NameTakenError, type Entry, type FileEntry, type Folder } from '../folders'
import { formatSize, nameProblem, NameSet, safeName } from '../names'
import { copyEntries, explainError, moveEntries, renameEntry } from '../operations'
import { sheetIsTooLarge } from '../office'
import { previewType, readText } from '../preview'
import { readHead } from '../head'
import { contentRisk, findRisks, nameRisk, riskOf } from '../risk'
import { searchBelow } from '../search'
import { MemoryTrash } from '../trash'
import { ZipArchive, zipPath } from '../zip'

const text = (name: string, content: string) => fileEntry(new File([content], name))

async function find(folder: Folder, name: string): Promise<Entry> {
  const entry = (await folder.list()).find((item) => item.name === name)
  if (!entry) throw new Error(`${name} is missing`)
  return entry
}

const contents = async (folder: Folder, name: string) =>
  (await ((await find(folder, name)) as FileEntry).read()).text()

async function makeZip(files: Record<string, string>, options = {}): Promise<File> {
  const writer = new ZipWriter(new BlobWriter(), options)
  for (const [name, content] of Object.entries(files)) {
    await writer.add(name, new TextReader(content))
  }
  return new File([await writer.close()], 'test.zip')
}

/** Every file below a folder. Each test file has contents of its own. */
async function allContents(folder: Folder): Promise<string[]> {
  const parts = (await folder.list()).map(async (entry) =>
    entry.kind === 'file' ? [await (await entry.read()).text()] : allContents(await entry.open()),
  )
  return (await Promise.all(parts)).flat().sort()
}

/** The same steps for the same seed, so a failure can be repeated. */
function randomFrom(seed: number) {
  let state = seed
  return (limit: number) => {
    state = (state * 48271) % 2147483647
    return state % limit
  }
}

/** Changes a zip with many equal names in a random way, and checks that no file gets lost. */
async function shuffleZip(seed: number) {
  const random = randomFrom(seed)
  const names = ['same', 'Same', 'a?', 'a*', 'b.txt']
  const name = () => names[random(names.length)]!
  const paths = Array.from({ length: 8 }, () => Array.from({ length: 1 + random(3) }, name).join('/'))
  const root = new MemoryFolder('root')
  for (const [index, path] of paths.entries()) {
    const parts = zipPath(path)
    root.add(parts.slice(0, -1), text(parts.at(-1)!, `${index}`))
  }
  const before = await allContents(root)
  expect(before).toHaveLength(paths.length)
  for (let step = 0; step < 8; step++) {
    const entries = await root.list()
    const entry = entries[random(entries.length)]!
    const other = entries[random(entries.length)]!
    const action = random(3)
    if (action === 0) await renameEntry(entry, name().replace(/\W/g, '_'), root)
    if (action === 1 && other.kind === 'directory') await moveEntries([entry], root, await other.open())
    if (action === 2) {
      const trash = new MemoryTrash()
      await trash.take([entry], root, {})
      await trash.restore(root, {})
    }
    expect(await allContents(root), `seed ${seed}, step ${step}`).toEqual(before)
  }
}

describe('names', () => {
  it('numbers duplicates and ignores case', () => {
    const taken = new NameSet(['Photo.JPG', 'photo (2).jpg'])
    expect(taken.claim('photo.jpg')).toBe('photo (3).jpg')
    expect(taken.claim('photo.jpg')).toBe('photo (4).jpg')
  })

  it.each([
    ['a.tar.gz', 'a (2).tar.gz'],
    ['A.TAR.BZ2', 'A (2).TAR.BZ2'],
    ['a.b.tar.xz', 'a.b (2).tar.xz'],
    ['.tar.gz', '.tar (2).gz'],
    ['photo.jpg', 'photo (2).jpg'],
    ['photo (2).jpg', 'photo (2) (2).jpg'],
    ['notes', 'notes (2)'],
    ['.env', '.env (2)'],
  ])('numbers a duplicate of %s as %s', (name, expected) => {
    expect(new NameSet([name]).claim(name)).toBe(expected)
  })

  it('puts the number of a folder at the end', () => {
    const taken = new NameSet(['app-1.2'])
    expect(taken.claim('app-1.2', true)).toBe('app-1.2 (2)')
    expect(taken.claim('app-1.2', true)).toBe('app-1.2 (3)')
    expect(taken.claim('app-1.2')).toBe('app-1 (2).2')
  })

  it('shortens a long name for an added folder, and keeps its extension', () => {
    const taken = new NameSet()
    const names = ['1', '2', '3'].map((end) => taken.claim(`${'a'.repeat(250)}${end}.tar.gz`))
    expect(names[0]).toBe(`${'a'.repeat(233)}.tar.gz`)
    expect(names[1]).toBe(`${'a'.repeat(229)} (2).tar.gz`)
    expect(names[2]).toBe(`${'a'.repeat(229)} (3).tar.gz`)
    expect(new NameSet().claim('b'.repeat(250), true)).toHaveLength(240)
    const noType = new NameSet()
    for (const end of ['1', '2']) expect(noType.claim(`b.${'c'.repeat(250)}${end}`)).toHaveLength(240)
    expect(new NameSet().claim('a'.repeat(236) + '.txt')).toHaveLength(240)
    const zip = new MemoryFolder('zip')
    expect(zip.nameSet().claim('a'.repeat(300))).toHaveLength(300)
  })

  it('counts characters on Windows, and bytes on Linux and macOS', () => {
    const name = `${'日'.repeat(200)}.txt`
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })
    expect(new NameSet().claim(name)).toBe(name)
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })
    expect(new NameSet().claim(name)).toBe(`${'日'.repeat(78)}.txt`)
    expect(new NameSet().claim(`${'😀'.repeat(200)}.txt`)).toBe(`${'😀'.repeat(59)}.txt`)
    vi.unstubAllGlobals()
  })

  it('refuses names Windows can not store', () => {
    for (const name of ['', ' ', 'a/b', 'con', 'NUL.txt', 'end.', 'what?']) {
      expect(nameProblem(name), name).not.toBeNull()
    }
    expect(nameProblem('r\u00e9sum\u00e9 (final).pdf')).toBeNull()
  })

  it('refuses what Chromium refuses, only for an added folder', () => {
    const refused = [' x.zip', '~x', 'x\u00a0', 'a\u00adb', '👨‍👩‍👧.txt', 'a\u007f']
    for (const name of refused) {
      expect(new NameSet().problem(name), name).not.toBeNull()
      expect(new MemoryFolder('zip').nameSet().problem(name), name).toBeNull()
    }
    for (const name of ['x~.txt', '👨 👩.txt', 'میخواهم', 'a b']) expect(new NameSet().problem(name), name).toBeNull()
  })

  it('repairs names from archives', () => {
    expect(safeName('a:b?.txt')).toBe('a_b_.txt')
    expect(safeName('aux.txt')).toBe('_aux.txt')
  })

  it('formats sizes', () => {
    expect(formatSize(900)).toBe('900 B')
    expect(formatSize(1536)).toBe('1.5 KB')
    expect(formatSize(1024 * 1024 - 1)).toBe('1.0 MB')
  })
})

/** Compares names as Windows does, as a real folder also does. */
class CaselessFolder extends MemoryFolder {
  override nameSet(names?: Iterable<string>) {
    return new NameSet(names)
  }
}

/** The paths of all files below a folder. */
async function pathsIn(folder: Folder, path = ''): Promise<string[]> {
  const parts = (await folder.list()).map(async (entry) =>
    entry.kind === 'file' ? [path + entry.name] : pathsIn(await entry.open(), `${path}${entry.name}/`),
  )
  return (await Promise.all(parts)).flat().sort()
}

describe('operations', () => {
  it('never replaces a file when copying', async () => {
    const target = new CaselessFolder('target')
    await target.put('a.txt', text('a.txt', 'old'))
    expect(await copyEntries([text('A.txt', 'new')], target)).toEqual([])
    expect(await contents(target, 'a.txt')).toBe('old')
    expect(await contents(target, 'A (2).txt')).toBe('new')
  })

  it('keeps the original when a move fails', async () => {
    const source = new MemoryFolder('source')
    const target = new MemoryFolder('target')
    await source.put('a.txt', text('a.txt', 'a'))
    target.createFile = async () => {
      throw new DOMException('full', 'QuotaExceededError')
    }
    expect(await moveEntries(await source.list(), source, target)).toHaveLength(1)
    expect(await source.names()).toEqual(['a.txt'])
  })

  it('numbers a folder with a dot in its name at the end', async () => {
    const target = new MemoryFolder('target')
    target.add(['app-1.2'], text('a.txt', 'old'))
    const source = new MemoryFolder('source')
    source.add(['app-1.2'], text('a.txt', 'new'))
    expect(await copyEntries(await source.list(), target)).toEqual([])
    expect(await pathsIn(target)).toEqual(['app-1.2 (2)/a.txt', 'app-1.2/a.txt'])
  })

  it('does not move a folder into itself', async () => {
    const root = new MemoryFolder('root')
    const inner = root.descend(['a', 'b'])
    expect(await moveEntries([await find(root, 'a')], root, inner)).toHaveLength(1)
    expect(await root.names()).toEqual(['a'])
  })

  it('renames when only the case changes, and refuses a used name', async () => {
    const folder = new CaselessFolder('folder')
    await folder.put('a.txt', text('a.txt', 'a'))
    await folder.put('b.txt', text('b.txt', 'b'))
    expect(await renameEntry(await find(folder, 'a.txt'), 'A.txt', folder)).toEqual([])
    expect((await folder.names()).sort()).toEqual(['A.txt', 'b.txt'])
    expect(await contents(folder, 'A.txt')).toBe('a')
    expect(await renameEntry(await find(folder, 'A.txt'), 'B.txt', folder)).toHaveLength(1)
  })
})

describe('names in a zip that only differ in case', () => {
  const names = ['Makefile', 'README', 'readme']

  async function openProject() {
    const paths = [...names, ...names.map((name) => `proj/${name}`)]
    const { root } = await ZipArchive.open(await makeZip(Object.fromEntries(paths.map((path) => [path, path]))))
    return root
  }

  it('stay after renaming and moving their folder', async () => {
    const root = await openProject()
    expect(await renameEntry(await find(root, 'proj'), 'renamed', root)).toEqual([])
    const other = await root.createFolder('other')
    expect(await moveEntries([await find(root, 'renamed')], root, other)).toEqual([])
    expect(await pathsIn(other)).toEqual(names.map((name) => `renamed/${name}`))
    expect(await contents(root.descend(['other', 'renamed']), 'readme')).toBe('proj/readme')
  })

  it('are all back after deleting and Undo', async () => {
    const root = await openProject()
    const before = await pathsIn(root)
    const trash = new MemoryTrash()
    expect(await trash.take(await root.list(), root, {})).toEqual([])
    expect(await root.names()).toEqual([])
    expect(await trash.restore(root, {})).toEqual([])
    expect(await pathsIn(root)).toEqual(before)
    expect(await contents(root, 'README')).toBe('README')
    expect(await contents(root, 'readme')).toBe('readme')
  })

  it('can be given to a file, but not twice', async () => {
    const root = await openProject()
    expect(await renameEntry(await find(root, 'README'), 'readme', root)).toHaveLength(1)
    expect(await renameEntry(await find(root, 'Makefile'), 'makefile', root)).toEqual([])
    expect((await root.names()).sort()).toEqual(['README', 'makefile', 'proj', 'readme'])
  })
})

describe('errors', () => {
  it('hides technical messages', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(explainError(new Error('Invalid signature'))).not.toContain('signature')
    expect(log).toHaveBeenCalledOnce()
    log.mockRestore()
  })
})

describe('zips', () => {
  it('keeps both files when a zip has the same name twice', async () => {
    const file = await makeZip({ 'aa.txt': 'first', 'bb.txt': 'second' })
    const bytes = Buffer.from(await file.arrayBuffer()).toString('latin1').replaceAll('bb.txt', 'aa.txt')
    const zip = await ZipArchive.open(new File([Buffer.from(bytes, 'latin1')], 'twice.zip'))
    expect(await contents(zip.root, 'aa.txt')).toBe('first')
    expect(await contents(zip.root, 'aa (2).txt')).toBe('second')
  })

  it('numbers many equal names without counting from 2 each time', async () => {
    const root = new MemoryFolder('root')
    const image = text('image.png', '')
    const start = performance.now()
    for (let count = 0; count < 10_000; count++) root.add([], image)
    expect(performance.now() - start).toBeLessThan(1000)
    const names = await root.names()
    expect(new Set(names).size).toBe(10_000)
    expect(names.slice(0, 3)).toEqual(['image.png', 'image (2).png', 'image (3).png'])
    expect(names.at(-1)).toBe('image (10000).png')
  })

  it('numbers a duplicate again after changes in the folder', async () => {
    const root = new MemoryFolder('root')
    for (let count = 0; count < 3; count++) root.add([], text('a.txt', ''))
    await root.remove('a (2).txt')
    await root.put('a (4).txt', text('a (4).txt', ''))
    for (let count = 0; count < 2; count++) root.add([], text('a.txt', ''))
    expect((await root.names()).sort()).toEqual(
      ['a (2).txt', 'a (3).txt', 'a (4).txt', 'a (5).txt', 'a.txt'],
    )
  })

  it.each([
    ['before', ['same', 'same/inner.txt']],
    ['after', ['same/inner.txt', 'same']],
  ])('gives a file its own name when it comes %s a folder with that name', async (_, paths) => {
    const files = Object.fromEntries(paths.map((path) => [path, path]))
    const { root } = await ZipArchive.open(await makeZip(files))
    expect((await root.names()).sort()).toEqual(['same', 'same (2)'])
    expect(await contents(root, 'same (2)')).toBe('same')
    expect(await contents(root.descend(['same']), 'inner.txt')).toBe('same/inner.txt')
  })

  it('keeps items apart whose names only become equal after making them safe', async () => {
    const { root } = await ZipArchive.open(await makeZip({ 'a?': '1', 'a*': '2', 'a:/b': '3' }))
    expect((await root.names()).sort()).toEqual(['a_', 'a_ (2)', 'a_ (3)'])
  })

  it('refuses a file on the name of a folder, and a folder on the name of a file', async () => {
    const root = new MemoryFolder('root')
    root.add(['both'], text('inner.txt', 'inner'))
    root.add([], text('file', 'file'))
    await expect(root.put('both', text('both', ''))).rejects.toBeInstanceOf(NameTakenError)
    await expect(root.createFolder('file')).rejects.toBeInstanceOf(NameTakenError)
    expect(await contents(root.descend(['both']), 'inner.txt')).toBe('inner')
  })

  it('loses no contents with rename, move, delete and undo', async () => {
    for (let seed = 1; seed <= 200; seed++) await shuffleZip(seed)
  })

  it('removes path tricks', () => {
    expect(zipPath('../../evil/./x.txt')).toEqual(['evil', 'x.txt'])
    expect(zipPath('C:\\Windows\\a.txt')).toEqual(['C_', 'Windows', 'a.txt'])
  })

  it('opens a zip with unsafe paths, inside its own folder', async () => {
    const good = await makeZip({ 'xx/evil.txt': 'e', 'dir_b.txt': 'b' })
    // Same length, so the rest of the file stays valid.
    const bytes = Buffer.from(await good.arrayBuffer()).toString('latin1')
    const bad = bytes.replaceAll('xx/evil.txt', '../evil.txt').replaceAll('dir_b.txt', 'dir\\b.txt')
    const zip = await ZipArchive.open(new File([Buffer.from(bad, 'latin1')], 'bad.zip'))
    expect((await zip.root.names()).sort()).toEqual(['dir', 'evil.txt'])
    expect(await contents(zip.root, 'evil.txt')).toBe('e')
  })

  it('keeps names that only an added folder refuses', async () => {
    const files = { ' 01 Track.mp3': 'a', '~$Report.docx': 'b', 'fam 👨‍👩‍👧.txt': 'c' }
    const zip = await ZipArchive.open(await makeZip(files))
    const saved = await ZipArchive.open(await (await zip.toFile()).read())
    expect((await saved.root.names()).sort()).toEqual(Object.keys(files).sort())
  })

  it('saves edits and keeps the rest', async () => {
    const zip = await ZipArchive.open(await makeZip({ 'a.txt': 'a', 'docs/b.txt': 'b' }))
    await zip.root.put('a.txt', text('a.txt', 'edited'))
    await zip.root.createFolder('empty')
    const saved = await ZipArchive.open(await (await zip.toFile()).read())
    expect((await saved.root.names()).sort()).toEqual(['a.txt', 'docs', 'empty'])
    expect(await contents(saved.root, 'a.txt')).toBe('edited')
    expect(await contents(saved.root.descend(['docs']), 'b.txt')).toBe('b')
  })

  it.each([true, false])('keeps the password when saving (zipCrypto: %s)', async (zipCrypto) => {
    const file = await makeZip({ 'a.txt': 'secret' }, { password: 'pass', zipCrypto })
    const zip = await ZipArchive.open(file)
    expect(zip.locked).toBe(true)
    expect(await zip.unlock('wrong')).toBe(false)
    expect(zip.locked).toBe(true)
    expect(await zip.unlock('pass')).toBe(true)
    expect(await contents(zip.root, 'a.txt')).toBe('secret')

    const result = await (await zip.toFile()).read()
    const [entry] = await new ZipReader(new BlobReader(result)).getEntries()
    expect(entry).toMatchObject({ encrypted: true, zipCrypto })
    const saved = await ZipArchive.open(result)
    expect(await saved.unlock('pass')).toBe(true)
    expect(await contents(saved.root, 'a.txt')).toBe('secret')
  })
})

describe('text', () => {
  const roundTrip = async (...parts: BlobPart[]) => {
    const file = new File(parts, 'a.txt')
    const content = await readText(file)
    // A text area turns every line ending into \n.
    const saved = content.encode(content.text.replace(/\r\n/g, '\n'), 'a.txt')
    return { content, same: Buffer.from(await saved.arrayBuffer()).equals(Buffer.from(await file.arrayBuffer())) }
  }

  it('keeps Windows line endings and the byte order mark', async () => {
    expect((await roundTrip('\ufeffone\r\ntwo\r\n')).same).toBe(true)
    expect((await roundTrip('one\ntwo')).same).toBe(true)
  })

  it('only views text that is not UTF-8', async () => {
    const { content } = await roundTrip(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))
    expect(content.text).toBe('caf\u00e9')
    expect(content.viewOnly).not.toBeNull()
  })

  it('shows HTML as text', () => {
    expect(previewType('page.html')).toEqual({ kind: 'text', mime: 'text/plain' })
    expect(previewType('constructor')).toBeNull()
    expect(previewType('a.constructor')).toBeNull()
  })
})

describe('language', () => {
  it('prefers the saved choice, then the browser, then English', () => {
    expect(pickLanguage('en', ['nl-BE'])).toBe('en')
    expect(pickLanguage(null, ['es-ES', 'nl-BE', 'en'])).toBe('nl')
    expect(pickLanguage(null, ['fr-BE', 'nl-BE'])).toBe('fr')
    expect(pickLanguage(null, ['de-AT', 'en'])).toBe('de')
    expect(pickLanguage('xx', ['es'])).toBe('en')
  })
})

describe('suspicious files', () => {
  it.each([
    ['invoice.pdf.exe', 'doubleExtension', 'danger'],
    ['photo.jpg          .scr', 'doubleExtension', 'danger'],
    ['gpj.\u202excod.exe', 'hiddenDirection', 'danger'],
    ['setup.exe', 'program', 'caution'],
    ['run.BAT', 'script', 'caution'],
    ['report.docm', 'macros', 'caution'],
  ])('flags %s', (name, reason, level) => {
    expect(nameRisk(name)).toEqual({ reason, level })
  })

  it('leaves normal names alone', () => {
    for (const name of ['report.v2.pdf', 'my.photo.jpg', 'notes', 'backup.tar.gz']) {
      expect(nameRisk(name), name).toBeNull()
    }
  })

  it('compares contents with the name', () => {
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03])
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    const ascii = (text: string) => new TextEncoder().encode(text)
    expect(contentRisk('invoice.pdf', exe)?.reason).toBe('hiddenProgram')
    expect(contentRisk('notes.txt', ascii('MZ is a country code'))).toBeNull()
    expect(contentRisk('report.docx', zip)).toBeNull()
    expect(contentRisk('photo.jpg', zip)).toMatchObject({ reason: 'mismatch', actual: 'ZIP' })
    expect(contentRisk('invoice.pdf', ascii('  <!DOCTYPE html><html>'))?.actual).toBe('HTML')
  })

  it('reads only the start of a file in a zip', async () => {
    const zip = await ZipArchive.open(await makeZip({ 'a.pdf': 'MZ\0' + 'x'.repeat(5_000_000), 'b.txt': 'b' }))
    const entry = (await find(zip.root, 'a.pdf')) as FileEntry
    expect((await readHead(entry, 10)).length).toBe(10)
    expect((await riskOf(entry))?.reason).toBe('hiddenProgram')
    expect(await contents(zip.root, 'b.txt')).toBe('b')
    expect((await findRisks(await zip.root.list(), true)).map(({ path }) => path)).toEqual(['a.pdf'])
  })
})

describe('search', () => {
  it('looks in subfolders, zips and zips in zips', async () => {
    const inner = await makeZip({ 'deep/Report.txt': 'x' })
    const outer = new MemoryFolder('outer.zip')
    await outer.put('inner.zip', fileEntry(inner, 'inner.zip'))
    const { zipFile } = await import('../zip')
    const root = new MemoryFolder('root')
    await root.put('outer.zip', fileEntry(await zipFile('outer.zip', await outer.list()).read()))
    await root.put('broken.zip', text('broken.zip', 'not a zip'))
    await root.descend(['sub']).put('my report.txt', text('my report.txt', 'y'))

    const found: string[] = []
    const signal = new AbortController().signal
    const onSkipped = vi.fn()
    for await (const { entry, levels } of searchBelow([{ folder: root }], 'REPORT', signal, onSkipped)) {
      found.push([...levels.map((level) => level.folder.name), entry.name].join('/'))
    }
    expect(found).toEqual(['root/sub/my report.txt', 'root/outer.zip/inner.zip/deep/Report.txt'])
    // broken.zip
    expect(onSkipped).toHaveBeenCalledOnce()
  })
})

describe('undo delete', () => {
  it('puts items back, next to anything new with the same name', async () => {
    const folder = new MemoryFolder('folder')
    await folder.put('a.txt', text('a.txt', 'old'))
    const trash = new MemoryTrash()
    await trash.take(await folder.list(), folder, {})
    expect(await folder.names()).toEqual([])
    await folder.put('a.txt', text('a.txt', 'new'))
    await trash.restore(folder, {})
    expect(await contents(folder, 'a.txt')).toBe('new')
    expect(await contents(folder, 'a (2).txt')).toBe('old')
  })
})

describe('checksum', () => {
  it('calculates and recognizes checksums', async () => {
    const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    expect(await checksum(text('a', 'abc'), 'SHA-256')).toBe(sha256)
    expect(await checksum(text('a', 'abc'), 'MD5')).toBe('900150983cd24fb0d6963f7d28e17f72')
    expect(parseChecksum(`SHA256: ${sha256.toUpperCase()}  file.zip`)).toEqual({ algorithm: 'SHA-256', value: sha256 })
    expect(parseChecksum('abc123')).toBeNull()
  })
})

describe('files the browser hides', () => {
  /** Like a folder on disk with a .dll: it is there, but not in the list. */
  async function folderWithHiddenFile() {
    const root = new MemoryFolder('root')
    const program = root.descend(['program'])
    await program.put('readme.txt', text('readme.txt', 'r'))
    await program.put('hidden.dll', text('hidden.dll', 'h'))
    const list = program.list.bind(program)
    program.list = async () => (await list()).filter((entry) => entry.name !== 'hidden.dll')
    return { root, program }
  }

  it('stay in place when their folder is moved or deleted', async () => {
    const { root, program } = await folderWithHiddenFile()
    const trash = new MemoryTrash()
    expect(await trash.take(await root.list(), root, {})).toHaveLength(1)
    expect(await root.names()).toEqual(['program'])
    expect(await program.names()).toEqual(['hidden.dll'])
  })

  it('stay in place when their folder is renamed', async () => {
    const { root, program } = await folderWithHiddenFile()
    expect(await renameEntry(await find(root, 'program'), 'new', root)).toHaveLength(1)
    expect((await root.names()).sort()).toEqual(['new', 'program'])
    expect(await program.names()).toEqual(['hidden.dll'])
  })
})

describe('Excel sizes', () => {
  it('refuses a sheet with a cell in the far corner', () => {
    expect(sheetIsTooLarge('<row r="1"><c r="A1"/><c r="C1"/></row>')).toBe(false)
    expect(sheetIsTooLarge('<row r="1"><c r="A1"/></row><row><c r="XFD1048576"/></row>')).toBe(true)
    expect(sheetIsTooLarge('<c r="&#88;FD1048576"/>')).toBe(true)
  })
})
