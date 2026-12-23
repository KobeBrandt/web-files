import { computed } from 'vue'
import { locale, t } from '@/i18n'

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/

/**
 * Names with the same key can be one file. Windows ignores case, and macOS also sees an accented
 * letter and a letter with a separate accent as equal. Upper case first, because "σ" and "ς" share it.
 */
const nameKey = (name: string) => name.normalize('NFC').toUpperCase().toLowerCase()

export const sameName = (a: string, b: string) => nameKey(a) === nameKey(b)

/** Chromium shows an existing folder with this name, but doesn't let a site make one. */
export const isGitName = (name: string) => sameName(name, '.git')

export function splitName(name: string): { base: string; extension: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return { base: name, extension: '' }
  return { base: name.slice(0, dot), extension: name.slice(dot) }
}

/** Anything longer after the last dot is not a file type. */
const ENDING_LIMIT = 40

/** Everything after the number that a duplicate gets, so "a.tar.gz" stays an archive that opens. */
function endingOf(name: string, isFolder: boolean): string {
  if (isFolder) return ''
  const ending = /.(\.tar\.(gz|bz2|xz))$/i.exec(name)?.[1] ?? splitName(name).extension
  return ending.length > ENDING_LIMIT ? '' : ending
}

export const extensionOf = (name: string) => splitName(name).extension.slice(1).toLowerCase()

/** Returns why a name cannot be used, or null when it is fine. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return t.value.nameMissing
  if (FORBIDDEN.test(name)) return t.value.nameCharacters
  if (/[. ]$/.test(name)) return t.value.nameEnd
  if (WINDOWS_RESERVED.test(name)) return t.value.nameReserved
  if (name.length > 255) return t.value.nameTooLong
  return null
}

/** Turns a name from an untrusted archive into one Windows accepts. */
export function safeName(name: string): string {
  const cleaned = name.replace(new RegExp(FORBIDDEN, 'g'), '_').replace(/[. ]+$/, '') || '_'
  return WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned
}

/** Characters that nobody sees. Chromium refuses them in an added folder, and hides such files. */
const INVISIBLE = /[\p{Cf}\u007f-\u009f]/gu

/** Returns why a file in an added folder can't have this name, or null when it can. */
function diskNameProblem(name: string): string | null {
  const problem = nameProblem(name)
  if (problem) return problem
  if (isLongName(name)) return t.value.nameTooLong
  if (/^[\s~]/.test(name)) return t.value.nameStart
  if (/\s$/.test(name)) return t.value.nameEnd
  return name.search(INVISIBLE) < 0 ? null : t.value.nameInvisible
}

/** Turns a name into one that Chromium accepts in an added folder. */
const diskName = (name: string) =>
  safeName(name.replace(INVISIBLE, '').replace(/^\s+|[\s.]+$/g, '').replace(/^~/, '_'))

/** A disk allows 255, but while writing the browser puts ".crswap" behind the name. */
const DISK_LIMIT = 240

/** Windows counts characters. Linux and macOS count bytes, and "日" has 3 of those. */
function sizeOf(name: string): number {
  const isWindows = /windows/i.test(globalThis.navigator?.userAgent ?? '')
  return isWindows ? name.length : new TextEncoder().encode(name).length
}

/** Too long to write a file with this name in an added folder. */
export const isLongName = (name: string) => sizeOf(name) > DISK_LIMIT

/** Cuts the base when it doesn't fit in front of the rest, between whole characters. */
function fitted(base: string, rest: string): string {
  if (!isLongName(base + rest)) return base + rest
  let room = DISK_LIMIT - sizeOf(rest)
  let short = ''
  for (const character of base) {
    room -= sizeOf(character)
    if (room < 0) break
    short += character
  }
  return short.replace(/[\s.]+$/, '') + rest
}

/** The name, or a shorter one with the same extension that the browser can write. */
export function shortName(name: string, isFolder = false): string {
  const ending = endingOf(name, isFolder)
  return fitted(name.slice(0, name.length - ending.length), ending)
}

/** What a place does with names. */
interface NameRules {
  /** Names with the same key are equal. */
  key(name: string): string
  /** Makes a name fit for this place. */
  repair(name: string, isFolder: boolean): string
  /** Puts a number between them. */
  join(base: string, rest: string): string
  problem(name: string): string | null
}

const diskRules: NameRules = {
  key: nameKey,
  repair: (name, isFolder) => shortName(diskName(name), isFolder),
  join: fitted,
  problem: diskNameProblem,
}

/** For a place that can hold both "README" and "readme", and any name that is there already. */
export const exactRules: NameRules = {
  key: (name) => name,
  repair: (name) => name,
  join: (base, rest) => base + rest,
  problem: nameProblem,
}

/** The names in a folder, by default with the rules for an added folder. */
export class NameSet {
  private readonly names: Set<string>
  /** The last number given to each name, so many equal names don't all count from 2 again. */
  private readonly numbers = new Map<string, number>()

  constructor(
    names: Iterable<string> = [],
    private readonly rules = diskRules,
  ) {
    this.names = new Set([...names].map(rules.key))
  }

  has = (name: string) => this.names.has(this.rules.key(name))

  /** Returns why a new item can't have this name, or null when it can. */
  problem(name: string): string | null {
    return this.rules.problem(name) ?? (this.has(name) ? t.value.nameTaken : null)
  }

  add(name: string) {
    this.names.add(this.rules.key(name))
  }

  /**
   * Reserves a free name by adding a number: "photo.jpg" becomes "photo (2).jpg". A folder has no
   * extension: "app-1.2" becomes "app-1.2 (2)".
   */
  claim(wanted: string, isFolder = false): string {
    const name = this.rules.repair(wanted, isFolder)
    const free = this.has(name) ? this.numbered(name, endingOf(name, isFolder)) : name
    this.add(free)
    return free
  }

  private numbered(name: string, ending: string): string {
    const base = name.slice(0, name.length - ending.length)
    const key = `${this.rules.key(base)}/${this.rules.key(ending)}`
    let number = this.numbers.get(key) ?? 1
    let free: string
    do free = this.rules.join(base, ` (${++number})${ending}`)
    while (this.has(free))
    this.numbers.set(key, number)
    return free
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit++
  } while (value >= 1023.95 && unit < units.length - 1)
  const digits = value < 10 ? 1 : 0
  const number = value.toLocaleString(locale.value, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
  return `${number} ${units[unit]}`
}

const dateFormat = computed(
  () => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }),
)
export const formatDate = (date: Date) => dateFormat.value.format(date)
