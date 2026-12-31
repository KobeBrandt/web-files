import { t } from '@/i18n'
import { fileEntry, type FileEntry, type Folder, type MemoryFolder } from './folders'
import { builtInFormat, formatNumber } from './numberFormats'
import { extensionOf } from './names'
import { parsePlace } from './sheetCells'
import type { SheetAnswer, SheetRequest } from './sheetWork'
import { addListNumbers, attribute, child, find } from './wordNumbers'
import { showAllText } from './wordParts'
import { ZipArchive, zipFile } from './zip'

export interface Sheet {
  name: string
  rows: string[][]
  /** True when only the first part is shown. */
  cut: boolean
  /** A chart on a sheet of its own, which has no cells. */
  isChart: boolean
  isHidden: boolean
}

export const OFFICE_LIMIT = 30 * 1024 * 1024

export class OfficeTooLargeError extends Error {}

/** The file has a password, or is an old Office file with the ending of a new one. */
export class OfficeLockedError extends Error {}

const COMPOUND_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

/** The older container format of Office, which is also used around a file with a password. */
export const isCompoundFile = (bytes: Uint8Array) => COMPOUND_SIGNATURE.every((byte, index) => bytes[index] === byte)

const UNPACKED_LIMIT = 150 * 1024 * 1024

/** A small file can unpack to an enormous one, which would crash the page. */
export async function openPackage(file: File): Promise<MemoryFolder> {
  if (isCompoundFile(new Uint8Array(await file.slice(0, 8).arrayBuffer()))) throw new OfficeLockedError()
  const { root } = await ZipArchive.open(file)
  const sizeOf = async (folder: Folder): Promise<number> => {
    let total = 0
    for (const entry of await folder.list()) {
      total += entry.kind === 'file' ? (entry.size ?? 0) : await sizeOf(await entry.open())
    }
    return total
  }
  if ((await sizeOf(root)) > UNPACKED_LIMIT) throw new OfficeTooLargeError()
  return root
}

/** Matches what mammoth writes. Text in a document can't look like this, because its `<` is escaped. */
const CHECKBOX = /<input type="checkbox"( checked="checked")? \/>/g

/** Form fields are removed from the preview, so a checkbox becomes a character. */
const showCheckboxes = (html: string) => html.replace(CHECKBOX, (_, checked) => (checked ? '☒' : '☐'))

export async function findFile(root: MemoryFolder, path: string): Promise<{ folder: MemoryFolder; file: FileEntry } | undefined> {
  const folders = path.split('/').filter(Boolean)
  const name = folders.pop()
  const folder = root.descend(folders)
  const file = (await folder.list()).find((entry) => entry.kind === 'file' && entry.name === name)
  return file?.kind === 'file' ? { folder, file } : undefined
}

const replaceFile = (folder: MemoryFolder, name: string, text: string) =>
  folder.put(name, fileEntry(new File([text], name)))

/** A part of an Office file, such as word/styles.xml. */
class Part {
  private constructor(
    private readonly folder: MemoryFolder,
    private readonly name: string,
    readonly xml: Document,
  ) {}

  static async read(root: MemoryFolder, path: string): Promise<Part | undefined> {
    const found = await findFile(root, path)
    if (!found) return undefined
    const xml = new DOMParser().parseFromString(await (await found.file.read()).text(), 'application/xml')
    return xml.querySelector('parsererror') ? undefined : new Part(found.folder, found.file.name, xml)
  }

  save() {
    return replaceFile(this.folder, this.name, new XMLSerializer().serializeToString(this.xml))
  }
}

export async function readXml(root: MemoryFolder, path: string): Promise<Document> {
  const part = await Part.read(root, path)
  if (!part) throw new Error(`Can't read ${path}`)
  return part.xml
}

export interface Link {
  id: string
  /** What the part is for, such as "styles". */
  kind: string
  path: string
}

/** The parts that a part uses. Their names are up to the program that made the file. */
export async function linksOf(root: MemoryFolder, path: string): Promise<Link[]> {
  const split = path.lastIndexOf('/') + 1
  const folder = path.slice(0, split)
  const links = await Part.read(root, `${folder}_rels/${path.slice(split)}.rels`)
  return Array.from(links?.xml.documentElement.children ?? [], (link) => {
    const target = link.getAttribute('Target') ?? ''
    return {
      id: link.getAttribute('Id') ?? '',
      kind: link.getAttribute('Type')?.split('/').at(-1) ?? '',
      path: target.startsWith('/') ? target.slice(1) : folder + target,
    }
  })
}

export const pathOfMain = async (root: MemoryFolder) =>
  (await linksOf(root, '')).find(({ kind }) => kind === 'officeDocument')?.path

export interface WordPreview {
  html: string
  /** Something in the document is not in the preview, or only as a mark. */
  isIncomplete: boolean
  hasSlides?: boolean
}

/** Changes what the converter would leave out or show in a wrong way. */
async function prepareDocument(file: File): Promise<{ prepared: File; isIncomplete: boolean }> {
  const root = await openPackage(file)
  const path = (await pathOfMain(root)) ?? 'word/document.xml'
  const links = await linksOf(root, path)
  const related = async (kind: string) => {
    const found = links.find((link) => link.kind === kind)
    return found && Part.read(root, found.path)
  }
  const body = await Part.read(root, path)
  if (!body) return { prepared: file, isIncomplete: false }
  const [numbering, styleSheet] = [await related('numbering'), await related('styles')]
  const styles = new Map(
    (styleSheet ? find(styleSheet.xml, 'style') : []).map((style) => [attribute(style, 'styleId') ?? '', style]),
  )
  let isComplete = true
  for (const part of [body, await related('footnotes'), await related('endnotes')]) {
    if (part && !showAllText(part.xml, styles, t.value.formula)) isComplete = false
    if (part === body && numbering && !addListNumbers(body.xml, numbering.xml, styles)) isComplete = false
    await part?.save()
  }
  return { prepared: await zipFile(file.name, await root.list()).read(), isIncomplete: !isComplete }
}

const HEADINGS = [1, 2, 3, 4, 5, 6].flatMap((level) => [
  `p.Heading${level} => h${level}:fresh`,
  `p[style-name='Heading ${level}'] => h${level}:fresh`,
  `p[style-name='heading ${level}'] => h${level}:fresh`,
])

/**
 * The first item of a list can be on a deeper level. The converter then makes a bullet list
 * around it, which shows a bullet next to the number. Headings stay headings.
 */
const NESTED_LISTS = [2, 3, 4, 5].flatMap((level) => {
  const outer = 'ol|ul > li > '.repeat(level - 1)
  return [`p:ordered-list(${level}) => ${outer}ol > li:fresh`, `p:unordered-list(${level}) => ${outer}ul > li:fresh`]
})

/** Turns a document or presentation into safe HTML: no scripts, styles, forms or links. */
export async function readDocument(file: File, name = file.name): Promise<WordPreview> {
  const extension = extensionOf(name)
  if (!['pptx', 'odt', 'odp'].includes(extension)) return readWord(file)
  const root = await openPackage(file)
  const { PreviewHtml } = await import('./previewHtml')
  const html = new PreviewHtml(root)
  const contents =
    extension === 'pptx'
      ? await (await import('./slides')).presentationHtml(root, html)
      : await (await import('./openDocument')).openDocumentHtml(root, html)
  return { html: await cleanHtml(contents), isIncomplete: html.isIncomplete, hasSlides: extension !== 'odt' }
}

async function readWord(file: File): Promise<WordPreview> {
  const { prepared, isIncomplete } = await prepareDocument(file)
  const { default: mammoth } = await import('mammoth')
  const { value } = await mammoth.convertToHtml(
    { arrayBuffer: await prepared.arrayBuffer() },
    { styleMap: [...HEADINGS, ...NESTED_LISTS] },
  )
  return { html: await cleanHtml(showCheckboxes(value)), isIncomplete }
}

/** `extraTags` are for what isn't a document of Office. */
export async function cleanHtml(html: string, extraTags: string[] = []): Promise<string> {
  const { default: purify } = await import('dompurify')
  return purify.sanitize(html, {
    ALLOWED_TAGS:
      'p h1 h2 h3 h4 h5 h6 strong em b i u s sub sup br ul ol li table thead tbody tr th td img blockquote pre'.split(' '),
    ADD_TAGS: extraTags,
    ALLOWED_ATTR: ['src', 'alt', 'colspan', 'rowspan'],
    // Otherwise their numbers have to look like the addresses below.
    ADD_URI_SAFE_ATTR: ['colspan', 'rowspan'],
    // Only pictures that are part of the document.
    ALLOWED_URI_REGEXP: /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i,
  })
}

interface SheetInfo {
  name: string
  path: string
  cut: boolean
  hasCells: boolean
  isChart: boolean
  isHidden: boolean
}

/** The sheets in the order of the file. Takes those without cells out of the workbook, because the Excel library fails on them. */
async function takeSheets(root: MemoryFolder): Promise<SheetInfo[]> {
  const path = (await pathOfMain(root)) ?? 'xl/workbook.xml'
  const [workbook, links] = [await Part.read(root, path), await linksOf(root, path)]
  const elements = workbook ? find(workbook.xml, 'sheet') : []
  const sheets = elements.map((sheet) => {
    const id = Array.from(sheet.attributes).find(({ localName, prefix }) => prefix && localName === 'id')?.value
    const link = links.find((found) => found.id === id)
    return {
      name: sheet.getAttribute('name') ?? '',
      path: link?.path ?? '',
      cut: false,
      hasCells: link?.kind === 'worksheet',
      isChart: link?.kind === 'chartsheet',
      isHidden: /hidden$/i.test(sheet.getAttribute('state') ?? ''),
    }
  })
  if (sheets.some(({ hasCells }) => !hasCells)) {
    for (const [index, { hasCells }] of sheets.entries()) if (!hasCells) elements[index]!.remove()
    await workbook!.save()
  }
  return sheets
}

type Work = (request: SheetRequest) => Promise<SheetAnswer>

/** Calls `use` with a worker, so a large spreadsheet doesn't hold up the page. Stops it at the end, or halfway. */
async function withSheetWorker<T>(use: (work: Work) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const { default: SheetWorker } = await import('./sheet.worker?worker&inline')
  signal?.throwIfAborted()
  const worker = new SheetWorker()
  try {
    return await use(
      (request) =>
        new Promise((resolve, reject) => {
          signal?.throwIfAborted()
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          worker.onmessage = ({ data }: MessageEvent<SheetAnswer>) => resolve(data)
          // The most likely reason is too little memory.
          worker.onerror = () => resolve({ status: 'large' })
          worker.postMessage(request)
        }),
    )
  } finally {
    worker.terminate()
  }
}

function failed(answer: SheetAnswer): Error {
  return answer.status === 'large' ? new OfficeTooLargeError() : new Error("Can't read this spreadsheet")
}

/** Leaves out what is not shown, so the Excel library only makes room for the rest. */
async function prepareSheets(file: File, work: Work): Promise<{ root: MemoryFolder; prepared: File; sheets: SheetInfo[] }> {
  const root = await openPackage(file)
  const sheets = await takeSheets(root)
  const others = (await root.descend(['xl', 'worksheets']).names()).map((name) => `xl/worksheets/${name}`)
  const parts: { path: string; file: File }[] = []
  for (const path of new Set([...sheets.map((sheet) => sheet.path), ...others])) {
    const found = await findFile(root, path)
    if (found) parts.push({ path, file: await found.file.read() })
  }
  const answer = await work({ task: 'trim', parts })
  if (answer.status !== 'trimmed') throw failed(answer)
  for (const { path, xml, cut } of answer.parts) {
    for (const sheet of sheets) if (sheet.path === path) sheet.cut = cut
    const found = xml !== null && (await findFile(root, path))
    if (found) await replaceFile(found.folder, found.file.name, xml)
  }
  const isChanged = sheets.some(({ hasCells }) => !hasCells) || answer.parts.some(({ xml }) => xml !== null)
  const prepared = isChanged ? await zipFile(file.name, await root.list()).read() : file
  return { root, prepared, sheets }
}

/** The number format of each cell style. */
async function readFormats(root: MemoryFolder): Promise<(string | undefined)[]> {
  const links = await linksOf(root, (await pathOfMain(root)) ?? 'xl/workbook.xml')
  const styles = await Part.read(root, links.find(({ kind }) => kind === 'styles')?.path ?? '')
  if (!styles) return []
  const custom = new Map(
    Array.from(child(styles.xml.documentElement, 'numFmts')?.children ?? [], (format) => [
      Number(format.getAttribute('numFmtId')),
      format.getAttribute('formatCode') ?? '',
    ]),
  )
  return Array.from(child(styles.xml.documentElement, 'cellXfs')?.children ?? [], (style) => {
    const id = Number(style.getAttribute('numFmtId'))
    return custom.get(id) ?? builtInFormat(id)
  })
}

/** Adds what the Excel library leaves out: error codes, and numbers in the format of their cell. */
async function showFormats(root: MemoryFolder, path: string, rows: string[][], formats: (string | undefined)[], locale: string) {
  const sheet = await Part.read(root, path)
  let [row, column] = [0, 0]
  for (const element of sheet ? find(sheet.xml, 'sheetData').flatMap((data) => [...find(data, 'row')]) : []) {
    row = parsePlace(element.getAttribute('r') ?? '')?.row ?? row + 1
    column = 0
    for (const cell of find(element, 'c')) {
      const place = parsePlace(cell.getAttribute('r') ?? '')
      column = place?.column ?? column + 1
      const value = child(cell, 'v')?.textContent?.trim()
      const type = cell.getAttribute('t') ?? 'n'
      const format = formats[Number(cell.getAttribute('s') ?? 0)]
      let text: string | null | undefined
      if (value && type === 'e') text = value
      if (value && type === 'n' && format) text = formatNumber(Number(value), format, locale)
      if (!text) continue
      while (rows.length < (place?.row ?? row)) rows.push([])
      const shown = rows[(place?.row ?? row) - 1]!
      while (shown.length < column) shown.push('')
      shown[column - 1] = text
    }
  }
  const width = Math.max(0, ...rows.map((shown) => shown.length))
  for (const shown of rows) while (shown.length < width) shown.push('')
}

/** Reads the values of a spreadsheet. Formulas show their last result. */
export async function readSheets(file: File, locale: string, name = file.name, signal?: AbortSignal): Promise<Sheet[]> {
  if (extensionOf(name) === 'ods') {
    const root = await openPackage(file)
    const { PreviewHtml } = await import('./previewHtml')
    return (await import('./openDocument')).openDocumentSheets(root, new PreviewHtml(root))
  }
  return withSheetWorker((work) => readWorkbook(file, locale, work), signal)
}

async function readWorkbook(file: File, locale: string, work: Work): Promise<Sheet[]> {
  const { root, prepared, sheets } = await prepareSheets(file, work)
  // The library fails on a file where no sheet has cells.
  if (sheets.length && !sheets.some(({ hasCells }) => hasCells)) {
    return sheets.map(({ name, isChart, isHidden }) => ({ name, rows: [], cut: false, isChart, isHidden }))
  }
  const answer = await work({ task: 'read', file: prepared })
  if (answer.status !== 'read') throw failed(answer)
  const read = [...answer.sheets]
  for (const [index, { name, hasCells }] of sheets.entries()) if (!hasCells) read.splice(index, 0, { name, rows: [] })
  const day = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
  const moment = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
  const show = (value: unknown) => {
    if (value === null || value === undefined) return ''
    if (value instanceof Date) return (value.getTime() % 86_400_000 ? moment : day).format(value)
    // Otherwise a very small number looks like 0.
    if (typeof value === 'number' && value && Math.abs(value) < 1e-9) {
      return value.toLocaleString(locale, { notation: 'scientific', maximumFractionDigits: 10 })
    }
    if (typeof value === 'number') return value.toLocaleString(locale, { useGrouping: false, maximumFractionDigits: 10 })
    return String(value)
  }
  const shown = read.map(({ name, rows }, index) => ({
    name,
    rows: rows.map((row) => row.map(show)),
    cut: sheets[index]?.cut ?? false,
    isChart: sheets[index]?.isChart ?? false,
    isHidden: sheets[index]?.isHidden ?? false,
  }))
  const formats = await readFormats(root)
  for (const [index, { rows }] of shown.entries()) {
    await showFormats(root, sheets[index]?.path ?? '', rows, formats, locale)
  }
  return shown
}
