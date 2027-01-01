// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileEntry, MemoryFolder, type FileEntry } from '../folders'
import { NoTextError, sourceOf, textOf } from '../fileText'
import { searchFiles, type SearchOptions, type Skipped } from '../search'
import { noFilters, passes } from '../searchFilters'
import { LineFinder, parseQuery } from '../searchQuery'
import { ZipArchive, zipFile } from '../zip'

const signal = new AbortController().signal
const file = (name: string, content: BlobPart = '') => fileEntry(new File([content], name))

async function pack(name: string, parts: Record<string, string>): Promise<FileEntry> {
  const root = new MemoryFolder(name)
  for (const [path, content] of Object.entries(parts)) {
    const folders = path.split('/')
    root.add(folders.slice(0, -1), file(folders.at(-1)!, content))
  }
  return fileEntry(await (await zipFile(name, await root.list())).read(), name)
}

async function allText(entry: FileEntry) {
  let text = ''
  for await (const piece of textOf(entry, signal)) text += piece
  return text
}

describe('a search for names', () => {
  it.each([
    ['*.pdf', 'form.pdf', true],
    ['*.pdf', 'form.PDF', true],
    ['*.pdf', 'form.pdf.exe', false],
    ['*.doc', 'letter.docx', false],
    ['form pdf', 'form.pdf', true],
    ['pdf form', 'form.pdf', true],
    ['form pdf', 'form.docx', false],
    ['IMG_00??.jpg', 'IMG_0012.jpg', true],
    ['IMG_00??.jpg', 'Copy of IMG_0012.jpg', true],
    ['IMG_00??.jpg', 'IMG_00123.jpg', false],
    ['IMG_00??', 'IMG_0012.jpg', true],
    ['resume*', 'Résumé 2024.pdf', true],
    ['2024 *.pdf', 'Résumé 2024.pdf', true],
    ['2023 *.pdf', 'Résumé 2024.pdf', false],
    ['*', 'anything', true],
    ['', 'anything', true],
    ['(1).p', 'a (1).pdf', true],
    ['ΛΟΓΑΡΙΑΣΜΟΣ', 'ΛΟΓΑΡΙΑΣΜΟΣ.pdf', true],
    ['λογαριασμός', 'ΛΟΓΑΡΙΑΣΜΟΣ.pdf', true],
    ['ΛΟΓΑΡΙΑΣΜΟΣ', 'λογαριασμός.pdf', true],
    ['ΛΟΓΑΡΙΑΣΜΟΣ*', 'ΛΟΓΑΡΙΑΣΜΟΣ.pdf', true],
  ])('%s and %s: %s', (search, name, matches) => {
    expect(parseQuery(search).matches(name)).toBe(matches)
  })

  it('stays quick with many stars', () => {
    const start = performance.now()
    expect(parseQuery(`${'*a'.repeat(100)}b`).matches(`${'a '.repeat(127)}c`)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('the line with the words', () => {
  it('shows the line with most words, with its own accents', () => {
    const finder = new LineFinder(['cafe', 'open'])
    expect(finder.push('one\nthe door is open\nLe Cafe\u0301 is open today\n')).toBe(true)
    expect(finder.line).toEqual({ before: 'Le ', word: 'Cafe\u0301', after: ' is open today' })
  })

  it('finds words in different pieces', () => {
    const finder = new LineFinder(['one', 'two'])
    expect(finder.push('one\n')).toBe(false)
    expect(finder.push('two\n')).toBe(true)
  })

  it('cuts a long line', () => {
    const finder = new LineFinder(['word'])
    finder.push(`${'a '.repeat(500)}word${' b'.repeat(500)}`)
    const { before, after } = finder.line!
    expect(before.length).toBeLessThan(45)
    expect(before).toMatch(/^…/)
    expect(after).toMatch(/…$/)
  })
})

describe('filters', () => {
  afterEach(() => vi.useRealTimers())
  const at = (name: string, size: number, modified: Date | null): FileEntry => ({ ...file(name), size, modified })
  const now = new Date(2026, 4, 20, 9)

  it('knows kinds', () => {
    const has = (kind: 'documents' | 'pictures' | 'pdf' | 'archives' | 'suspicious', name: string) =>
      passes(file(name), { ...noFilters(), kind })
    expect(has('documents', 'a.docx') && has('documents', 'a.pdf') && has('documents', 'a.txt')).toBe(true)
    expect(has('documents', 'a.jpg') || has('pdf', 'a.docx') || has('pictures', 'a.pdf')).toBe(false)
    expect(has('pictures', 'a.JPG') && has('pdf', 'a.pdf') && has('archives', 'a.zip') && has('suspicious', 'a.pdf.exe')).toBe(true)
    expect(has('suspicious', 'a.pdf')).toBe(false)
  })

  it('knows periods and sizes', () => {
    const changed = (period: 'today' | 'week' | 'year', date: Date | null) =>
      passes(at('a', 1, date), { ...noFilters(), changed: period }, now)
    expect(changed('today', new Date(2026, 4, 20, 0))).toBe(true)
    expect(changed('today', new Date(2026, 4, 19, 23))).toBe(false)
    expect(changed('week', new Date(2026, 4, 14, 0))).toBe(true)
    expect(changed('week', new Date(2026, 4, 13, 23))).toBe(false)
    expect(changed('year', new Date(2026, 0, 1))).toBe(true)
    expect(changed('year', new Date(2025, 11, 31))).toBe(false)
    expect(changed('year', null)).toBe(false)
    const larger = (size: number) => passes(at('a', size, null), { ...noFilters(), larger: 1024 })
    expect([larger(1024), larger(1025)]).toEqual([false, true])
  })
})

describe('text of a file', () => {
  it('joins a word that Word splits over two pieces of formatting', async () => {
    const entry = await pack('a.docx', {
      'word/document.xml': '<w:document><w:body><w:p><w:pPr><w:tabs/></w:pPr><w:r><w:t>An in</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">voice &amp; more</w:t></w:r></w:p><w:p><w:r><w:t/><w:delText>gone</w:delText><w:t>next</w:t></w:r></w:p></w:body></w:document>',
      'word/header1.xml': '<w:hdr><w:p><w:r><w:t>On top</w:t></w:r></w:p></w:hdr>',
      'word/styles.xml': '<w:styles><w:t>hidden</w:t></w:styles>',
    })
    const text = await allText(entry)
    expect(text).toContain('An invoice & more\nnext')
    expect(text).toContain('On top')
    expect(text).not.toMatch(/hidden|gone/)
  })

  it('reads cells of Excel, but not the places of shared texts', async () => {
    const text = await allText(await pack('a.xlsx', {
      'xl/sharedStrings.xml': '<sst><si><t>Rent</t></si><si><r><t>Wa</t></r><r><t>ter</t></r></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c r="A1" t="s"><v>777</v></c><c r="B1" s="1"/><c r="C1"><v>1250</v></c><c t="inlineStr"><is><t>Inline</t></is></c></row></sheetData></worksheet>',
    }))
    expect(text).toMatch(/Rent\nWater\n/)
    expect(text).toContain('1250')
    expect(text).toContain('Inline')
    expect(text).not.toContain('777')
  })

  it('reads PowerPoint and OpenDocument', async () => {
    const slides = await pack('a.pptx', { 'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Ti</a:t></a:r><a:r><a:t>tle</a:t></a:r></a:p></p:sld>' })
    expect(await allText(slides)).toContain('Title\n')
    const document = await pack('a.odt', {
      'content.xml': '<office:document-content><style>no</style><office:body><text:tracked-changes><text:p>old</text:p></text:tracked-changes><text:p>An in<text:span>voice</text:span><text:s/>two</text:p></office:body></office:document-content>',
    })
    const text = await allText(document)
    expect(text).toContain('An invoice two\n')
    expect(text).not.toMatch(/old|no\b/)
  })

  it('keeps a word whole in a large text in another character set', async () => {
    const line = 'été\n'
    const bytes = Uint8Array.from(line.repeat(400_000), (character) => character.charCodeAt(0))
    let count = 0
    for await (const piece of textOf(file('a.txt', bytes), signal)) count += piece.match(/été/g)?.length ?? 0
    expect(count).toBe(400_000)
  })

  it('says why a file has no text', async () => {
    const reasonOf = (entry: FileEntry) => allText(entry).catch((error: unknown) => (error as NoTextError).reason)
    expect(await reasonOf(file('a.doc'))).toBe('kind')
    expect(await reasonOf({ ...file('a.txt'), size: 51 * 1024 * 1024 })).toBe('large')
    expect(sourceOf('a.jpg')).toBeNull()
  })
})

describe('a search in files', () => {
  async function makeRoot() {
    const root = new MemoryFolder('root')
    root.add([], file('invoice.jpg'))
    root.add([], file('notes.txt', 'first\nthe invoice of May\n'))
    root.add([], file('old.doc'))
    root.add([], file('broken.docx', 'not a zip'))
    root.add(['sub'], file('deep.txt', 'invoice'))
    root.add([], file('photo.jpg', 'invoice'))
    return root
  }

  async function search(text: string, options: SearchOptions = {}) {
    const skipped: Skipped[] = []
    const found: string[] = []
    for await (const { entry, line } of searchFiles([{ folder: await makeRoot() }], text, signal, { ...options, onSkipped: (what) => skipped.push(what) })) {
      found.push(line ? `${entry.name}: ${line.before}[${line.word}]${line.after}` : entry.name)
    }
    return { found, skipped: skipped.sort() }
  }

  it('gives names first, then contents, and what was left out', async () => {
    expect(await search('INVOICE', { inside: true })).toEqual({
      found: ['invoice.jpg', 'notes.txt: the [invoice] of May'],
      skipped: ['kind', 'unreadable'],
    })
    expect((await search('invoice', { inside: true, below: true })).found).toContain('deep.txt: [invoice]')
  })

  it('finds a Greek word in capitals, and marks it', async () => {
    const root = new MemoryFolder('root')
    root.add([], file('a.txt', 'Ο ΛΟΓΑΡΙΑΣΜΟΣ.pdf είναι εδώ'))
    const lines = []
    for await (const { line } of searchFiles([{ folder: root }], 'λογαριασμός', signal, { inside: true })) lines.push(line)
    expect(lines).toEqual([{ before: 'Ο ', word: 'ΛΟΓΑΡΙΑΣΜΟΣ', after: '.pdf είναι εδώ' }])
  })

  it('looks only at names by default', async () => {
    expect(await search('invoice', { below: true })).toEqual({ found: ['invoice.jpg'], skipped: [] })
  })

  it('takes one word from the name and one from the contents', async () => {
    expect((await search('notes may', { inside: true })).found).toEqual(['notes.txt: the invoice of [May]'])
    expect((await search('*.txt invoice', { inside: true, below: true })).found).toHaveLength(2)
    expect((await search('*.csv invoice', { inside: true, below: true })).found).toEqual([])
  })

  it('reads sizes only when a filter needs them', async () => {
    const root = new MemoryFolder('root')
    const load = vi.fn(async function (this: FileEntry) {
      this.size = 5000
    })
    const entry: FileEntry = { ...file('a.txt'), size: null, load }
    root.add([], entry)
    const names = async (larger: number) => {
      const found = []
      for await (const result of searchFiles([{ folder: root }], 'a', signal, { filters: { ...noFilters(), larger } })) found.push(result.entry.name)
      return found
    }
    expect(await names(0)).toEqual(['a.txt'])
    expect(load).not.toHaveBeenCalled()
    expect(await names(1000)).toEqual(['a.txt'])
    expect(await names(6000)).toEqual([])
  })
})

describe('zips inside zips', () => {
  /** A zip with a text and the next zip in it, down to the last one. */
  async function nest(number: number, last: number): Promise<FileEntry> {
    const inner = [file(`text ${number}.txt`)]
    if (number < last) inner.push(await nest(number + 1, last))
    const name = `${number}.zip`
    return fileEntry(await zipFile(name, inner).read(), name)
  }

  async function search(folder: MemoryFolder, archive?: ZipArchive) {
    const onSkipped = vi.fn()
    const found: string[] = []
    for await (const { entry } of searchFiles([{ folder, archive }], 'text', signal, { below: true, onSkipped })) found.push(entry.name)
    return { found, skipped: onSkipped.mock.calls.flat() }
  }

  it('are searched up to 5 deep', async () => {
    const root = new MemoryFolder('root')
    root.add([], await nest(1, 5))
    const found = [1, 2, 3, 4, 5].map((number) => `text ${number}.txt`)
    expect(await search(root)).toEqual({ found, skipped: [] })

    const deeper = new MemoryFolder('root')
    deeper.add([], await nest(1, 7))
    expect(await search(deeper)).toEqual({ found, skipped: ['folder'] })
  })

  it('are searched up to 500 MB in total', async () => {
    const small = await nest(1, 1)
    const outer = new MemoryFolder('outer.zip')
    for (let number = 1; number <= 12; number++) {
      outer.add([], { ...small, name: `${number}.zip`, size: 50 * 1024 * 1024 })
    }
    expect(await search(outer, ZipArchive.fromFolder(outer))).toEqual({
      found: Array(10).fill('text 1.txt'),
      skipped: ['folder', 'folder'],
    })
  })

  it('do not count zips that are not inside another zip', async () => {
    const small = await nest(1, 1)
    const root = new MemoryFolder('root')
    for (let number = 1; number <= 3; number++) {
      root.add([], { ...small, name: `${number}.zip`, size: 400 * 1024 * 1024 })
    }
    expect(await search(root)).toEqual({ found: Array(3).fill('text 1.txt'), skipped: [] })
  })
})
