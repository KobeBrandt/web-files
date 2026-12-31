// @vitest-environment node
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { TIFFS } from '../../../e2e/tiffFiles'
import { findPages, readPage } from '../tiffPages'

const asBuffer = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer
const read = (bytes: Uint8Array, page = 0) => {
  const file = asBuffer(bytes)
  return readPage(file, findPages(file)[page]!)
}

type Color = [number, number, number]
const colorAt = ({ pixels, width }: ReturnType<typeof read>, x: number, y: number) => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]
/** JPEG and CMYK change colors a little. */
function expectColors(page: ReturnType<typeof read>, top: Color, left: Color, right: Color) {
  for (const [[x, y], wanted] of [[[3, 1], top], [[3, 29], left], [[60, 29], right]] as const) {
    const [red, green, blue, clear] = colorAt(page, x, y)
    const difference = Math.max(...[red! - wanted[0], green! - wanted[1], blue! - wanted[2]].map(Math.abs))
    expect(difference, `${x}, ${y}: ${[red, green, blue]}`).toBeLessThan(12)
    expect(clear).toBe(255)
  }
}
const [WHITE, BLACK, RED, BLUE]: Color[] = [[255, 255, 255], [0, 0, 0], [255, 0, 0], [0, 0, 255]]
const [DARK_RED, DARK_BLUE]: Color[] = [[76, 76, 76], [29, 29, 29]]

describe('files of libtiff', () => {
  it.each(['colorLzw', 'colorDeflate', 'colorJpeg', 'colorYcbcr', 'cmyk', 'cmykJpeg', 'palette', 'turned'] as const)('%s', (name) => {
    expectColors(read(TIFFS[name]), WHITE!, RED!, BLUE!)
  })
  it.each(['greyJpeg', 'greyPackbits'] as const)('%s', (name) => expectColors(read(TIFFS[name]), WHITE!, DARK_RED!, DARK_BLUE!))
  it.each(['blackFax2', 'blackFax3', 'blackFax4', 'lowFax'] as const)('%s', (name) => {
    const page = read(TIFFS[name])
    expect(page.isBlackAndWhite).toBe(true)
    expectColors(page, WHITE!, WHITE!, BLACK!)
  })

  it('knows the pages, how they lie, and how large they are', () => {
    expect(findPages(asBuffer(TIFFS.pages))).toHaveLength(3)
    expectColors(read(TIFFS.pages, 1), WHITE!, RED!, BLUE!)
    expect(read(TIFFS.turned).turn).toBe(6)
    expect(read(TIFFS.lowFax).density).toEqual({ across: 204, down: 98 })
  })
})

// --- Files made here -----------------------------------------------------

type Tags = Record<number, number | number[]>

/** Writes each value as a whole number of 4 bytes, except the letters of a rational. */
function tiff(pages: { tags: Tags; data: number[] | Uint8Array }[], isLittle = true) {
  const bytes = new Uint8Array(pages.reduce((sum, { tags, data }) => sum + data.length + 400 + 4 * Object.values(tags).flat().length, 100))
  const view = new DataView(bytes.buffer)
  view.setUint16(0, isLittle ? 0x4949 : 0x4d4d)
  view.setUint16(2, 42, isLittle)
  let [link, end] = [4, 8]
  for (const { tags, data } of pages) {
    const start = end
    bytes.set(data, start)
    end = start + data.length + (data.length % 2)
    const all: Tags = { 273: start, 279: data.length, ...tags }
    view.setUint32(link, end, isLittle)
    const entries = Object.entries(all)
    view.setUint16(end, entries.length, isLittle)
    let extra = end + 2 + entries.length * 12 + 4
    for (const [index, [tag, value]] of entries.entries()) {
      const at = end + 2 + index * 12
      const values = [value].flat()
      view.setUint16(at, Number(tag), isLittle)
      view.setUint16(at + 2, 4, isLittle)
      view.setUint32(at + 4, values.length, isLittle)
      if (values.length > 1) view.setUint32(at + 8, extra, isLittle)
      for (const [place, one] of values.entries()) view.setUint32((values.length > 1 ? extra : at + 8) + place * 4, one, isLittle)
      if (values.length > 1) extra += values.length * 4
    }
    link = end + 2 + entries.length * 12
    end = extra
  }
  return bytes
}

const GREY = { 256: 2, 257: 2, 258: 8, 259: 1, 262: 1, 277: 1 }
const grey = (tags: Tags = {}, data: number[] = [10, 20, 30, 40]) => tiff([{ tags: { ...GREY, ...tags }, data }])
const problem = (bytes: Uint8Array) => {
  try {
    read(bytes)
  } catch (error) {
    return (error as { problem?: string }).problem
  }
}
const firsts = (bytes: Uint8Array) => {
  const { pixels, width, height } = read(bytes)
  return Array.from({ length: width * height }, (_, index) => pixels[index * 4])
}

describe('kinds of pixels', () => {
  it.each<[string, Tags, number[], number[]]>([
    ['8 bits', {}, [10, 20, 30, 40], [10, 20, 30, 40]],
    ['8 bits, white is 0', { 262: 0 }, [10, 20, 30, 40], [245, 235, 225, 215]],
    ['4 bits', { 258: 4 }, [0x0f, 0x35], [0, 255, 51, 85]],
    ['4 bits, white is 0', { 258: 4, 262: 0 }, [0x0f, 0x35], [255, 0, 204, 170]],
    ['2 bits', { 258: 2 }, [0b00010000, 0b10110000], [0, 85, 170, 255]],
    ['1 bit', { 258: 1 }, [0b01000000, 0b10000000], [0, 255, 255, 0]],
    ['differences', { 317: 2 }, [10, 10, 30, 10], [10, 20, 30, 40]],
    ['two strips, without their sizes', { 278: 1, 273: [8, 10], 279: [2, 2] }, [10, 20, 30, 40], [10, 20, 30, 40]],
    ['tiles', { 322: 2, 323: 2, 324: 8, 325: 4 }, [10, 20, 30, 40], [10, 20, 30, 40]],
  ])('grey of %s', (_, tags, data, wanted) => expect(firsts(grey(tags, data))).toEqual(wanted))

  it.each([true, false])('16 bits, also in the other order', (isLittle) => {
    const data = [1, 200].flatMap((high) => (isLittle ? [7, high] : [high, 7]))
    const [first, second] = firsts(tiff([{ tags: { ...GREY, 257: 1, 258: 16 }, data }], isLittle))
    expect([first, second]).toEqual([1, 200])
    const rgb = tiff([{ tags: { ...GREY, 256: 1, 257: 1, 258: [16, 16, 16], 262: 2, 277: 3 }, data: [1, 2, 3].flatMap((high) => (isLittle ? [9, high] : [high, 9])) }], isLittle)
    expect([...read(rgb).pixels]).toEqual([1, 2, 3, 255])
  })

  it.each<[string, Tags]>([
    ['pieces', {}],
    ['one picture for the page', { 513: 8, 514: TIFFS.jpg.length }],
  ])('the JPG of old scanners, as %s', (_, tags) => {
    const old = { ...GREY, 256: 64, 257: 32, 258: [8, 8, 8], 259: 6, 262: 6, 277: 3 }
    expectColors(read(tiff([{ tags: { ...old, ...tags }, data: TIFFS.jpg }])), WHITE!, RED!, BLUE!)
  })

  it('takes a fourth value as clearness only when the file says so', () => {
    const color = (tags: Tags) => [...read(tiff([{ tags: { ...GREY, 256: 1, 257: 1, 258: [8, 8, 8, 8], 262: 2, 277: 4, ...tags }, data: [1, 2, 3, 0] }])).pixels]
    expect(color({})).toEqual([1, 2, 3, 255])
    expect(color({ 338: 0 })).toEqual([1, 2, 3, 255])
    expect(color({ 338: 2 })).toEqual([1, 2, 3, 0])
  })
})

describe('bits in the other order', () => {
  const reversed = (data: Iterable<number>) => Array.from(data, (byte) => parseInt(byte.toString(2).padStart(8, '0').split('').reverse().join(''), 2))
  /** Every value as a code of 9 bits, between the codes for start and end. */
  const lzw = (data: number[]) => [256, ...data, 257].map((code) => code.toString(2).padStart(9, '0')).join('').match(/.{1,8}/g)!.map((bits) => parseInt(bits.padEnd(8, '0'), 2))
  const packBits = (data: number[]) => [data.length - 1, ...data]
  const deflate = (data: number[]) => [...deflateSync(Uint8Array.from(data))]
  const compressions: [string, number, (data: number[]) => number[]][] = [
    ['none', 1, (data) => data],
    ['LZW', 5, lzw],
    ['PackBits', 32773, packBits],
    ['Deflate', 8, deflate],
    ['old Deflate', 32946, deflate],
  ]
  const BLACK_AND_WHITE = { 256: 12, 257: 2, 258: 1, 266: 2 }
  const ROWS = [[0b00010110, 0b01000000], [0b11100010, 0b11010000]]
  const WANTED = [...'000101100100', ...'111000101101'].map((bit) => Number(bit) * 255)

  it.each(compressions)('%s, in one strip', (_, compression, pack) => {
    expect(firsts(grey({ ...BLACK_AND_WHITE, 259: compression }, reversed(pack(ROWS.flat()))))).toEqual(WANTED)
  })

  it.each(compressions)('%s, in two strips', (_, compression, pack) => {
    const [first, second] = ROWS.map((row) => reversed(pack(row))) as [number[], number[]]
    const strips = { 278: 1, 273: [8, 8 + first.length], 279: [first.length, second.length] }
    expect(firsts(grey({ ...BLACK_AND_WHITE, 259: compression, ...strips }, [...first, ...second]))).toEqual(WANTED)
  })

  it.each(compressions)('%s, in tiles', (_, compression, pack) => {
    const [left, right] = [0, 1].map((column) => reversed(pack(ROWS.map((row) => row[column]!)))) as [number[], number[]]
    const tiles = { 322: 8, 323: 2, 324: [8, 8 + left.length], 325: [left.length, right.length] }
    expect(firsts(grey({ ...BLACK_AND_WHITE, 259: compression, ...tiles }, [...left, ...right]))).toEqual(WANTED)
  })

  it.each([['blackFax2', 2], ['blackFax3', 3], ['blackFax4', 4]] as const)('%s', (name, compression) => {
    const fax = TIFFS[name]
    const data = reversed(fax.subarray(8, fax.readUInt32LE(4)))
    const page = read(tiff([{ tags: { 256: 64, 257: 32, 258: 1, 259: compression, 262: 1, 266: 2 }, data }]))
    expect([...page.pixels]).toEqual([...read(fax).pixels])
  })

  it('leaves a JPG as it is', () => {
    const tags = { 256: 64, 257: 32, 258: [8, 8, 8], 259: 7, 262: 6, 266: 2, 277: 3 }
    expectColors(read(tiff([{ tags, data: TIFFS.jpg }])), WHITE!, RED!, BLUE!)
  })

  it('keeps the file, so a page can be read again', () => {
    const file = asBuffer(grey({ ...BLACK_AND_WHITE, 259: 1 }, reversed(ROWS.flat())))
    const before = file.slice(0)
    const [first, second] = [0, 1].map(() => readPage(file, findPages(file)[0]!).pixels)
    expect(second).toEqual(first)
    expect(new Uint8Array(file)).toEqual(new Uint8Array(before))
  })
})

describe('what it refuses', () => {
  it.each<[string, Uint8Array]>([
    ['an unknown compression', TIFFS.unknown],
    ['a file for more than 4 GB', Uint8Array.from([0x49, 0x49, 43, 0, 8, 0, 0, 0, 16, 0])],
    ['numbers with a point', grey({ 339: 3 })],
    ['colors on their own', tiff([{ tags: { ...GREY, 258: [8, 8, 8], 262: 2, 277: 3, 284: 2 }, data: Array(12).fill(1) }])],
    ['Lab colors', tiff([{ tags: { ...GREY, 258: [8, 8, 8], 262: 8, 277: 3 }, data: Array(12).fill(1) }])],
    ['grey with a second value', grey({ 256: 1, 277: 2 })],
  ])('%s', (_, bytes) => expect(problem(bytes)).toBe('unsupported'))

  it.each<[string, Uint8Array]>([
    ['nothing', new Uint8Array()],
    ['another file', Buffer.from('a text, and not a scan')],
    ['only the start', TIFFS.colorLzw.subarray(0, 100)],
    ['a strip outside the file', grey({ 273: 5000 })],
    ['a strip that is too short', grey({}, [1, 2])],
    ['too few strips', grey({ 278: 1 })],
    ['a palette that is too short', grey({ 262: 3, 320: [1, 2, 3] })],
    ['no width', grey({ 256: 0 })],
    ['tiles without a size', grey({ 324: 8, 325: 4 })],
  ])('%s', (_, bytes) => expect(problem(bytes)).toBe('damaged'))

  it('a page that is too large', () => expect(problem(grey({ 256: 60_000, 257: 60_000 }))).toBe('large'))

  it('pages that point at each other', () => {
    const bytes = tiff([{ tags: GREY, data: [1, 2, 3, 4] }, { tags: GREY, data: [1, 2, 3, 4] }])
    const view = new DataView(bytes.buffer)
    const first = view.getUint32(4, true)
    const link = first + 2 + view.getUint16(first, true) * 12
    view.setUint32(view.getUint32(link, true) + (link - first), first, true)
    expect(findPages(bytes.buffer)).toHaveLength(2)
  })

  it('leaves out small copies and masks, and keeps the pages before a damaged one', () => {
    const page = { tags: GREY, data: [1, 2, 3, 4] }
    const others = [1, 4].map((kind) => ({ ...page, tags: { ...GREY, 254: kind } }))
    expect(findPages(tiff([page, ...others, page]).buffer)).toHaveLength(2)
    const cut = tiff([page, page])
    const view = new DataView(cut.buffer)
    const first = view.getUint32(4, true)
    view.setUint32(first + 2 + view.getUint16(first, true) * 12, cut.length + 50, true)
    expect(findPages(cut.buffer)).toHaveLength(1)
  })
})
