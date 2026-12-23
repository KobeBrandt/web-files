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

/** Everything after the number that a duplicate gets, so "a.tar.gz" stays an archive that opens. */
function endingOf(name: string, isFolder: boolean): string {
  if (isFolder) return ''
  return /.(\.tar\.(gz|bz2|xz))$/i.exec(name)?.[1] ?? splitName(name).extension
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

/** For a place that can hold both "README" and "readme". */
export const exactly = (name: string) => name

/** The names in a folder, by default compared the way Windows and macOS do. */
export class NameSet {
  private readonly names: Set<string>
  /** The last number given to each name, so many equal names don't all count from 2 again. */
  private readonly numbers = new Map<string, number>()

  constructor(
    names: Iterable<string> = [],
    /** Names with the same key are equal. */
    private readonly key: (name: string) => string = nameKey,
  ) {
    this.names = new Set([...names].map(key))
  }

  has = (name: string) => this.names.has(this.key(name))

  add(name: string) {
    this.names.add(this.key(name))
  }

  /**
   * Reserves a free name by adding a number: "photo.jpg" becomes "photo (2).jpg". A folder has no
   * extension: "app-1.2" becomes "app-1.2 (2)".
   */
  claim(name: string, isFolder = false): string {
    const free = this.has(name) ? this.numbered(name, endingOf(name, isFolder)) : name
    this.add(free)
    return free
  }

  private numbered(name: string, ending: string): string {
    const base = name.slice(0, name.length - ending.length)
    const key = `${this.key(base)}/${this.key(ending)}`
    let number = this.numbers.get(key) ?? 1
    let free: string
    do free = `${base} (${++number})${ending}`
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
