import { t } from '@/i18n'
import { fileEntry, MemoryFolder } from './folders'
import { extensionOf, safeName } from './names'
import { cleanHtml, OfficeTooLargeError } from './office'
import { escapeHtml, pictureType, toBase64 } from './previewHtml'

/** Attachments are larger in the file than after decoding. */
export const MAIL_LIMIT = 100 * 1024 * 1024

export interface Mail {
  subject: string
  from: string
  to: string
  cc: string
  /** Null when the file has no date, or one that can't be read. */
  date: Date | null
  /** Not cleaned yet. Null when the message only has plain text. */
  html: string | null
  text: string
  attachments: MailFile[]
  /** Encrypted, or signed in a way that hides the text. */
  isSealed: boolean
  /** The text is only in a form that can't be read here. */
  hasOtherText?: boolean
}

export interface MailFile {
  file: File
  /** The name by which a picture in the message is found. */
  id: string
}

export class MailError extends Error {}

export const isMail = (name: string) => ['eml', 'msg'].includes(extensionOf(name))

export async function readMail(file: File, name = file.name): Promise<Mail> {
  if (file.size > MAIL_LIMIT) throw new OfficeTooLargeError()
  if (extensionOf(name) === 'msg') return (await import('./outlook')).readOutlook(file)
  return readEml(file)
}

/** The attachments as a folder, where no two have the same name. */
export function attachmentFolder({ attachments, date }: Mail, name: string): MemoryFolder {
  const folder = new MemoryFolder(name)
  for (const { file } of attachments) folder.add([], { ...fileEntry(file), modified: date })
  return folder
}

/** Gives an attachment a name that is safe to save. A message needs its extension to be opened. */
export function mailFile(contents: BlobPart | Uint8Array, name: string, number: number, isMessage = false): File {
  const full = name.trim() || t.value.attachment(number)
  const isNamed = !isMessage || isMail(full)
  return new File([contents as BlobPart], safeName(isNamed ? full : `${full}.eml`))
}

// --- .eml ----------------------------------------------------------------

/** A message can hold messages, but not without end. */
const MAX_DEPTH = 20
const MAX_PARTS = 2000

/** One character for each byte, so positions in the text are positions in the file. */
function toBinary(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let from = 0; from < bytes.length; from += 32_768) parts.push(String.fromCharCode(...bytes.subarray(from, from + 32_768)))
  return parts.join('')
}

function toBytes(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Many programs give no encoding, or a wrong one for UTF-8. */
export function decodeText(bytes: Uint8Array, encoding = ''): string {
  if (encoding && !/^(us-)?ascii$/i.test(encoding)) {
    try {
      return new TextDecoder(encoding).decode(bytes)
    } catch {
      // Not an encoding that the browser knows.
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

function fromBase64(text: string): Uint8Array {
  // Some messages have more than one piece, each with its own end.
  const pieces = text.replace(/[^A-Za-z\d+/=]/g, '').match(/[^=]+/g) ?? []
  return toBytes(pieces.map((piece) => atob(piece.length % 4 === 1 ? piece.slice(0, -1) : piece)).join(''))
}

const fromHex = (text: string) => text.replace(/=([\da-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
/** Spaces at the end of a line were added on the way. A line that ends in "=" goes on in the next. */
const fromQuotedPrintable = (text: string) => {
  const lines = text.split('\n').map((line) => line.trimEnd())
  const last = lines.length - 1
  const ended = lines.map((line, index) => (line.endsWith('=') ? line.slice(0, -1) : index < last ? `${line}\r\n` : line))
  return toBytes(fromHex(ended.join('')))
}

function decodeBody(body: string, encoding: string): Uint8Array {
  const kind = encoding.trim().toLowerCase()
  if (kind === 'base64') return fromBase64(body)
  return kind === 'quoted-printable' ? fromQuotedPrintable(body) : toBytes(body)
}

const WORD = /=\?([^?\s]+)\?([bq])\?([^?\r\n]*)\?=/gi
const WORDS = /=\?[^?\s]+\?[bq]\?[^?\r\n]*\?=(?:\s+=\?[^?\s]+\?[bq]\?[^?\r\n]*\?=)*/gi

/** Turns "=?utf-8?B?w6k=?=" into "é". A letter can be cut in half between two of these. */
export function decodeHeader(value: string): string {
  const plain = decodeText(toBytes(value))
  return plain.replace(WORDS, (words) => {
    const groups: { encoding: string; bytes: string[] }[] = []
    for (const [, name, kind, text] of words.matchAll(WORD)) {
      const encoding = name!.split('*')[0]!.toLowerCase()
      const bytes = kind!.toLowerCase() === 'b' ? toBinary(fromBase64(text!)) : fromHex(text!.replace(/_/g, ' '))
      const last = groups.at(-1)
      if (last?.encoding === encoding) last.bytes.push(bytes)
      else groups.push({ encoding, bytes: [bytes] })
    }
    return groups.map(({ encoding, bytes }) => decodeText(toBytes(bytes.join('')), encoding)).join('')
  })
}

interface Field {
  value: string
  parameters: Map<string, string>
}

interface Piece {
  order: number
  text: string
  isEncoded: boolean
}

const PARAMETER = /;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g

/** Reads a field such as `attachment; filename="a.pdf"`. A long value can be in numbered pieces. */
export function readField(field: string): Field {
  const [, value = ''] = /^\s*([^;]*)/.exec(field) ?? []
  const parameters = new Map<string, string>()
  const pieces = new Map<string, Piece[]>()
  for (const [, name, quoted, plain] of field.slice(value.length).matchAll(PARAMETER)) {
    const [base = '', number] = name!.toLowerCase().split('*')
    const text = quoted?.replace(/\\(.)/g, '$1') ?? plain!.trim()
    if (number === undefined) parameters.set(base, decodeHeader(text))
    else pieces.set(base, [...(pieces.get(base) ?? []), { order: Number(number), text, isEncoded: name!.endsWith('*') }])
  }
  // The new way to write a name wins from the old one in the same field.
  for (const [name, list] of pieces) {
    list.sort((a, b) => a.order - b.order)
    parameters.set(name, list[0]!.isEncoded ? decodeExtended(list) : decodeHeader(list.map(({ text }) => text).join('')))
  }
  return { value: value.trim().toLowerCase(), parameters }
}

/** Such as `utf-8''caf%C3%A9.pdf`. */
function decodeExtended(pieces: Piece[]): string {
  const [encoding = '', , ...rest] = pieces[0]!.text.split("'")
  const texts = [rest.join("'"), ...pieces.slice(1).map(({ text }) => text)]
  const binary = texts.map((text, index) => (pieces[index]!.isEncoded ? fromHex(text.replace(/%/g, '=')) : text)).join('')
  return decodeText(toBytes(binary), encoding)
}

interface Part {
  headers: Map<string, string>
  body: string
}

/** Longer than any real one, such as a list with hundreds of people. */
const FIELD_LIMIT = 100_000

function split(text: string): Part {
  // A part can have no fields, and then it starts with an empty line.
  const end = /^\r?\n|\r?\n\r?\n/.exec(text)
  const head = end ? text.slice(0, end.index) : text
  const headers = new Map<string, string>()
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const [, name, value] = /^([^\s:]+)\s*:\s*(.*)$/.exec(line) ?? []
    if (name && !headers.has(name.toLowerCase())) headers.set(name.toLowerCase(), value!.slice(0, FIELD_LIMIT))
  }
  return { headers, body: end ? text.slice(end.index + end[0].length) : '' }
}

function splitParts(body: string, boundary: string): string[] {
  const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lines = new RegExp(`(?:^|\\r?\\n)--${escaped}(--)?[ \\t]*(?=\\r?\\n|$)`, 'g')
  const parts: string[] = []
  let from = -1
  for (const line of body.matchAll(lines)) {
    if (from >= 0) parts.push(body.slice(from, line.index).replace(/^\r?\n/, ''))
    from = line[1] ? -1 : line.index + line[0].length
    if (line[1]) break
  }
  // The end is missing in a message that was cut off.
  if (from >= 0) parts.push(body.slice(from).replace(/^\r?\n/, ''))
  return parts
}

interface Text {
  kind: 'html' | 'plain'
  text: string
}

class EmlReader {
  readonly attachments: MailFile[] = []
  isSealed = false
  private count = 0

  /** Gives the text to show, and keeps the attachments. */
  read(part: Part, depth = 0, parent = ''): Text[] {
    if (depth > MAX_DEPTH || ++this.count > MAX_PARTS) throw new MailError()
    const type = readField(part.headers.get('content-type') ?? 'text/plain')
    const place = readField(part.headers.get('content-disposition') ?? '')
    const name = place.parameters.get('filename') ?? type.parameters.get('name') ?? ''
    const boundary = type.parameters.get('boundary')
    if (type.value.startsWith('multipart/') && boundary) return this.readParts(part.body, type.value, boundary, depth)

    const bytes = decodeBody(part.body, part.headers.get('content-transfer-encoding') ?? '')
    const kind = type.value === 'text/html' ? 'html' : type.value === 'text/plain' ? 'plain' : null
    if (kind && !name && place.value !== 'attachment') return [{ kind, text: decodeText(bytes, type.parameters.get('charset')) }]
    if (/^application\/(x-)?pkcs7-mime$/.test(type.value) || parent === 'multipart/encrypted') this.isSealed = true
    this.attach(bytes, type.value, name, part.headers.get('content-id') ?? '')
    return []
  }

  private readParts(body: string, type: string, boundary: string, depth: number): Text[] {
    const texts = splitParts(body, boundary).map((source) => this.read(split(source), depth + 1, type))
    if (type !== 'multipart/alternative') return texts.flat()
    // The same text in more than one form.
    const found = texts.filter((list) => list.length)
    return found.findLast((list) => list.some(({ kind }) => kind === 'html')) ?? found[0] ?? []
  }

  private attach(bytes: Uint8Array, type: string, name: string, id: string) {
    const isMessage = type === 'message/rfc822'
    const start = isMessage && !name ? split(toBinary(bytes.subarray(0, FIELD_LIMIT))) : null
    const full = name || decodeHeader(start?.headers.get('subject') ?? '').slice(0, 100)
    this.attachments.push({
      file: mailFile(bytes, full, this.attachments.length + 1, isMessage),
      id: id.replace(/[<>\s]/g, ''),
    })
  }
}

async function readEml(file: File): Promise<Mail> {
  const source = toBinary(new Uint8Array(await file.arrayBuffer()))
  // Programs that save a mailbox can put a line in front.
  const part = split(source.replace(/^[\r\n]*(?:>?From [^\n]*\n)?/, ''))
  const has = (name: string) => part.headers.has(name)
  if (!['from', 'to', 'subject', 'date', 'received', 'mime-version', 'message-id'].some(has)) throw new MailError()
  const reader = new EmlReader()
  const texts = reader.read(part)
  const header = (name: string) => decodeHeader(part.headers.get(name) ?? '').trim()
  // Without the name of the time zone, which not every browser reads.
  const date = new Date(header('date').slice(0, 100).replace(/\([^)]*\)/g, ''))
  const hasHtml = texts.some(({ kind }) => kind === 'html')
  return {
    subject: header('subject'),
    from: header('from') || header('sender'),
    to: header('to'),
    cc: header('cc'),
    date: Number.isNaN(date.getTime()) ? null : date,
    html: hasHtml
      ? texts.map(({ kind, text }) => (kind === 'html' ? text : `<pre>${escapeHtml(text)}</pre>`)).join('\n')
      : null,
    text: hasHtml ? '' : texts.map(({ text }) => text).join('\n'),
    attachments: reader.attachments,
    isSealed: reader.isSealed,
  }
}

// --- Showing it ----------------------------------------------------------

/** In characters. */
const HTML_LIMIT = 10_000_000
const PICTURE_LIMIT = 50 * 1024 * 1024
const HIDDEN = /display\s*:\s*none/i
const ADDRESS = /^\s*(https?:|mailto:|tel:|ftp:)/i

const pictureUrl = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const mime = pictureType(bytes)
  return mime ? `data:${mime};base64,${toBase64(bytes)}` : ''
}

/** Puts the real address after the text of a link, because the text can name another site. */
function showAddress(link: Element) {
  const address = link.getAttribute('href') ?? ''
  if (!ADDRESS.test(address)) return
  const shown = address.trim().replace(/^(mailto|tel):/i, '')
  if (link.textContent?.trim() !== shown) link.append(` (${shown})`)
}

export interface MailHtml {
  html: string
  /** A picture on a site, which also tells the sender that the message was opened. */
  hasOutsidePictures: boolean
}

/** Turns the message into safe HTML: no scripts, styles, forms or links, and only its own pictures. */
export async function showMail({ html, attachments }: Mail): Promise<MailHtml | null> {
  if (html === null) return null
  if (html.length > HTML_LIMIT) throw new OfficeTooLargeError()
  // This document isn't on the page, so nothing in it runs or loads.
  const { body } = new DOMParser().parseFromString(html, 'text/html')
  for (const element of body.querySelectorAll('script, style, title, template, noscript, [hidden]')) element.remove()
  for (const element of body.querySelectorAll('[style]')) if (HIDDEN.test(element.getAttribute('style')!)) element.remove()
  body.querySelectorAll('a[href], area[href]').forEach(showAddress)

  let hasOutsidePictures = false
  let room = PICTURE_LIMIT
  const urls = new Map<string, string>()
  for (const image of body.querySelectorAll('img')) {
    const source = image.getAttribute('src') ?? ''
    const id = /^cid:(.*)$/i.exec(source.trim())?.[1]
    if (!id) {
      if (!source.startsWith('data:')) {
        hasOutsidePictures ||= !!source
        image.replaceWith(image.getAttribute('alt') ?? '')
      }
      continue
    }
    const file = attachments.find((attachment) => attachment.id && attachment.id === decodeId(id))?.file
    const url = urls.get(id) ?? (file && file.size < PICTURE_LIMIT ? await pictureUrl(file) : '')
    urls.set(id, url)
    room -= url.length
    if (url && room >= 0) image.setAttribute('src', url)
    else image.replaceWith(image.getAttribute('alt') ?? '')
  }
  return { html: await cleanHtml(body.innerHTML, ['div']), hasOutsidePictures }
}

function decodeId(id: string): string {
  try {
    return decodeURIComponent(id)
  } catch {
    return id
  }
}
