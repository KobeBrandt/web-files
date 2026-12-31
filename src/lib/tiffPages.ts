import './tiffGlobals'
import UTIF from 'utif2'
import { isTooLarge } from './canvasLimits'
import { CM_PER_INCH, type Density } from './imageHead'
import { TiffError } from './tiff'

/**
 * The library reads the pixels. Finding them happens here, because the library trusts every number in
 * the file, and gives a black page for a kind that it doesn't know.
 */
type Tags = Record<`t${number}`, number[]>

const MAX_PAGES = 5000
const HEADER = 8
const ENTRY = 12
/** How many bytes a value of each type takes. */
const SIZES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 13: 4 }

const KIND = 254
const WIDTH = 256
const HEIGHT = 257
const BITS = 258
const COMPRESSION = 259
const COLORS = 262
const BIT_ORDER = 266
const STRIPS = 273
const TURN = 274
const SAMPLES = 277
const ROWS_PER_STRIP = 278
const STRIP_SIZES = 279
const ACROSS = 282
const DOWN = 283
const PLANES = 284
const UNIT = 296
const PREDICTOR = 317
const COLOR_MAP = 320
const TILE_WIDTH = 322
const TILE_HEIGHT = 323
const TILES = 324
const TILE_SIZES = 325
const EXTRA_SAMPLES = 338
const SAMPLE_FORMAT = 339
const JPEG_START = 513
const JPEG_SIZE = 514

/** Enough to count the pages. */
const LISTED = new Set([KIND, WIDTH, HEIGHT])
/** The rest isn't read, such as the name of the scanner, because it can change what the library does. */
const USED = new Set([
  KIND, WIDTH, HEIGHT, BITS, COMPRESSION, COLORS, BIT_ORDER, STRIPS, TURN, SAMPLES, ROWS_PER_STRIP, STRIP_SIZES, ACROSS, DOWN,
  PLANES, 292, UNIT, PREDICTOR, COLOR_MAP, TILE_WIDTH, TILE_HEIGHT, TILES, TILE_SIZES, EXTRA_SAMPLES, SAMPLE_FORMAT, 347,
  512, JPEG_START, JPEG_SIZE, 515, 519, 520, 521, 529, 530,
])

const RAW = 1
const FAX = [2, 3, 4]
const OLD_JPEG = 6
const JPEG = 7
const DEFLATE = [8, 32946]
const COMPRESSIONS = [RAW, ...FAX, 5, OLD_JPEG, JPEG, ...DEFLATE, 32773]

const WHITE_IS_ZERO = 0
const BLACK_IS_ZERO = 1
const RGB = 2
const PALETTE = 3
const CMYK = 5
const YCBCR = 6
/** The bits for each color that the library reads right. */
const DEPTHS: Record<number, number[]> = {
  [WHITE_IS_ZERO]: [1, 4, 8, 16],
  [BLACK_IS_ZERO]: [1, 2, 4, 8, 16],
  [RGB]: [8, 16],
  [PALETTE]: [1, 2, 4, 8],
  [CMYK]: [8],
  [YCBCR]: [8],
}

const damaged = () => new TiffError('damaged')
const unsupported = () => new TiffError('unsupported')
const one = (tags: Tags, tag: number, otherwise: number) => tags[`t${tag}`]?.[0] ?? otherwise

// The library asks for red, green and blue, and then takes the bytes for grey or CMYK. In a scan CMYK
// isn't the other way around, as it is in a JPG of its own.
const { prototype } = UTIF.JpegDecoder
const { getData } = prototype
prototype.getData = function (options) {
  return getData.call(this, { ...options, forceRGB: false, isSourcePDF: true })
}

// --- Finding the pages ---------------------------------------------------

interface Contents {
  view: DataView
  isLittle: boolean
}

function readValues(view: DataView, isLittle: boolean, type: number, count: number, start: number): number[] {
  const size = SIZES[type]!
  return Array.from({ length: count }, (_, index) => {
    const at = start + index * size
    if (type === 5 || type === 10) return view.getUint32(at, isLittle) / view.getUint32(at + 4, isLittle)
    if (size === 1) return view.getUint8(at)
    return size === 2 ? view.getUint16(at, isLittle) : view.getUint32(at, isLittle)
  })
}

function readTags({ view, isLittle }: Contents, start: number, wanted: Set<number>): Tags {
  const tags: Tags = {}
  const count = view.getUint16(start, isLittle)
  for (let index = 0; index < count; index++) {
    const at = start + 2 + index * ENTRY
    const tag = view.getUint16(at, isLittle)
    const type = view.getUint16(at + 2, isLittle)
    const length = view.getUint32(at + 4, isLittle)
    const size = SIZES[type]
    if (!wanted.has(tag) || !size) continue
    // Larger values are elsewhere in the file. Nothing in it can be longer than the file.
    const place = size * length > 4 ? view.getUint32(at + 8, isLittle) : at + 8
    if (place + size * length > view.byteLength) throw damaged()
    tags[`t${tag}`] = readValues(view, isLittle, type, length, place)
  }
  return tags
}

/** Not the small copies and the masks that belong to a page. */
const isPage = (tags: Tags) => !!tags[`t${WIDTH}`] && !!tags[`t${HEIGHT}`] && (one(tags, KIND, 0) & 0b101) === 0

function open(file: ArrayBuffer): Contents {
  const view = new DataView(file)
  if (view.byteLength < HEADER) throw damaged()
  const order = view.getUint16(0)
  const isLittle = order === 0x4949
  if (!isLittle && order !== 0x4d4d) throw damaged()
  const version = view.getUint16(2, isLittle)
  // For files of more than 4 GB.
  if (version === 43) throw unsupported()
  if (version !== 42) throw damaged()
  return { view, isLittle }
}

/** Gives where the description of each page starts. A damaged end leaves the pages before it. */
export function findPages(file: ArrayBuffer): number[] {
  const contents = open(file)
  const { view, isLittle } = contents
  const pages: number[] = []
  const seen = new Set<number>()
  try {
    for (let start = view.getUint32(4, isLittle); start && !seen.has(start) && seen.size < MAX_PAGES; ) {
      seen.add(start)
      if (isPage(readTags(contents, start, LISTED))) pages.push(start)
      start = view.getUint32(start + 2 + view.getUint16(start, isLittle) * ENTRY, isLittle)
    }
  } catch {
    // Reading past the end of the file.
  }
  if (!pages.length) throw damaged()
  return pages
}

// --- Checking a page -----------------------------------------------------

interface Shape {
  width: number
  height: number
  bits: number
  samples: number
  compression: number
  colors: number
}

function shapeOf(tags: Tags): Shape {
  const bits = tags[`t${BITS}`] ?? [1]
  return {
    width: one(tags, WIDTH, 0),
    height: one(tags, HEIGHT, 0),
    bits: bits[0]!,
    samples: one(tags, SAMPLES, bits.length),
    compression: one(tags, COMPRESSION, RAW),
    // Without this tag it is a fax.
    colors: one(tags, COLORS, bits[0] === 1 ? WHITE_IS_ZERO : BLACK_IS_ZERO),
  }
}

const hasRightSamples = ({ colors, samples }: Shape) => {
  if (colors === RGB) return samples === 3 || samples === 4
  if (colors === CMYK) return samples === 4
  return samples === (colors === YCBCR ? 3 : 1)
}

function assertSupported(tags: Tags, shape: Shape) {
  const { bits, samples, compression, colors } = shape
  const isJpeg = compression === JPEG || compression === OLD_JPEG
  const predictor = one(tags, PREDICTOR, 1)
  const isKnown =
    COMPRESSIONS.includes(compression) &&
    !!DEPTHS[colors]?.includes(bits) &&
    (tags[`t${BITS}`] ?? []).every((other) => other === bits) &&
    hasRightSamples(shape) &&
    // Whole numbers without a sign, and the colors of a pixel next to each other.
    (tags[`t${SAMPLE_FORMAT}`] ?? []).every((format) => format === 1) &&
    (samples === 1 || one(tags, PLANES, 1) === 1) &&
    (predictor === 1 || (predictor === 2 && bits >= 8)) &&
    (!isJpeg || (bits === 8 && colors !== PALETTE)) &&
    (colors !== YCBCR || isJpeg) &&
    (!FAX.includes(compression) || (bits === 1 && samples === 1)) &&
    (compression !== OLD_JPEG || !tags[`t${TILES}`])
  if (!isKnown) throw unsupported()
  if (colors === PALETTE && (tags[`t${COLOR_MAP}`]?.length ?? 0) < 3 * 2 ** bits) throw damaged()
}

/** Where the pieces of the page are. A piece outside the file would become a black area. */
function assertComplete(tags: Tags, { width, height, bits, samples, compression }: Shape, length: number) {
  const isTiled = !!tags[`t${TILES}`]
  const [starts, sizes] = [tags[`t${isTiled ? TILES : STRIPS}`], tags[`t${isTiled ? TILE_SIZES : STRIP_SIZES}`]]
  const [across, down] = isTiled ? [one(tags, TILE_WIDTH, 0), one(tags, TILE_HEIGHT, 0)] : [width, Math.min(one(tags, ROWS_PER_STRIP, height), height)]
  if (!across || !down || isTooLarge(across, down)) throw damaged()
  const jpeg = [one(tags, JPEG_START, 0), one(tags, JPEG_SIZE, 0)] as const
  // Old scanners put the whole page in one JPG, and don't always say where the pieces are.
  if (compression === OLD_JPEG && jpeg[0] && jpeg[0] + jpeg[1] <= length) return
  const count = Math.ceil(width / across) * Math.ceil(height / down)
  if (!starts || starts.length < count) throw damaged()
  const rowBytes = Math.ceil((across * bits * samples) / 8)
  // Some old programs leave out the sizes.
  const known = sizes ?? starts.map((start) => (compression === RAW ? rowBytes * down : length - start))
  tags[`t${isTiled ? TILE_SIZES : STRIP_SIZES}`] = known
  for (let index = 0; index < count; index++) {
    const rows = isTiled ? down : Math.min(down, height - index * down)
    const size = known[index] ?? 0
    if (!size || starts[index]! + size > length || (compression === RAW && size < rowBytes * rows)) throw damaged()
  }
  starts.length = count
}

// --- Reading a page ------------------------------------------------------

/** The library turns the bits of a fax around itself, and a JPG always has them in the usual order. */
const KEEPS_BITS = [...FAX, OLD_JPEG, JPEG]
const REVERSED = Uint8Array.from({ length: 256 }, (_, byte) => {
  let turned = 0
  for (let bit = 0; bit < 8; bit++) if (byte & (1 << bit)) turned |= 128 >> bit
  return turned
})

/** Gives the file with the bits of the pieces in the usual order, in a copy when they aren't. */
function orderBits(file: ArrayBuffer, tags: Tags, { compression }: Shape): ArrayBuffer {
  if (one(tags, BIT_ORDER, 1) !== 2 || KEEPS_BITS.includes(compression)) return file
  const isTiled = !!tags[`t${TILES}`]
  const [starts, sizes] = [tags[`t${isTiled ? TILES : STRIPS}`]!, tags[`t${isTiled ? TILE_SIZES : STRIP_SIZES}`]!]
  const [bytes, ordered] = [new Uint8Array(file), new Uint8Array(file.slice(0))]
  for (const [index, start] of starts.entries()) {
    for (let at = start; at < start + sizes[index]!; at++) ordered[at] = REVERSED[bytes[at]!]!
  }
  return ordered.buffer
}

/** Some programs fill the last strip with extra rows, which the library then leaves out as a whole. */
const SPARE_ROWS = 8

/** Gives the tags again, because the library changes some of them. */
function decode(file: ArrayBuffer, tags: Tags, { width, height, samples, colors, bits, compression }: Shape) {
  const input: Tags = { ...tags, t258: Array.from({ length: samples }, () => bits), t262: [colors], t277: [samples] }
  if (!tags[`t${TILES}`]) {
    const rows = Math.min(one(tags, ROWS_PER_STRIP, height), height)
    input.t278 = [rows]
    if (DEFLATE.includes(compression)) input.t257 = [Math.ceil(height / rows) * rows + SPARE_ROWS]
  }
  UTIF.decodeImage(file, input)
  const { data } = input as { data?: Uint8Array }
  const length = Math.ceil((width * bits * samples) / 8) * height
  if (!data || data.length < length) throw damaged()
  return Object.assign(input, { width, height, data: data.slice(0, length) })
}

/** The library doesn't know grey in 16 steps when black is 0. */
function invertGrey(pixels: Uint8Array) {
  for (let at = 0; at < pixels.length; at++) if (at % 4 !== 3) pixels[at] = 255 - pixels[at]!
}

function readPixels(file: ArrayBuffer, tags: Tags, shape: Shape) {
  const page = decode(file, tags, shape)
  const isGrey16 = shape.colors === BLACK_IS_ZERO && shape.bits === 4
  if (isGrey16) page.t262 = [WHITE_IS_ZERO]
  const pixels = UTIF.toRGBA8(page)
  if (isGrey16) invertGrey(pixels)
  // Without this tag the fourth value isn't how clear a pixel is.
  const isClear = shape.colors === RGB && shape.samples === 4 && one(tags, EXTRA_SAMPLES, 0) !== 0
  if (!isClear) for (let at = 3; at < pixels.length; at += 4) pixels[at] = 255
  return pixels
}

export interface Pixels {
  width: number
  height: number
  pixels: Uint8Array<ArrayBuffer>
  /** From 1 to 8, as cameras write it. */
  turn: number
  isBlackAndWhite: boolean
  /** Without a unit it only tells the shape of the pixels. A fax has fewer from top to bottom. */
  density: Density | null
  hasUnit: boolean
}

function densityOf(tags: Tags): Density | null {
  const [across, down, unit] = [one(tags, ACROSS, 0), one(tags, DOWN, 0), one(tags, UNIT, 2)]
  const perInch = unit === 3 ? CM_PER_INCH : 1
  const isKnown = Number.isFinite(across + down) && across > 0 && down > 0
  return isKnown ? { across: across * perInch, down: down * perInch } : null
}

/** `start` comes from `findPages`. */
export function readPage(file: ArrayBuffer, start: number): Pixels {
  const tags = readTags(open(file), start, USED)
  const shape = shapeOf(tags)
  const { width, height } = shape
  if (!width || !height) throw damaged()
  if (isTooLarge(width, height)) throw new TiffError('large')
  assertSupported(tags, shape)
  assertComplete(tags, shape, file.byteLength)
  const pixels = readPixels(orderBits(file, tags, shape), tags, shape)
  return { width, height, pixels, turn: one(tags, TURN, 1), isBlackAndWhite: shape.bits === 1, density: densityOf(tags), hasUnit: one(tags, UNIT, 2) !== 1 }
}
