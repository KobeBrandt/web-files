import { ArchiveError, isArchive, openArchive } from './archives'
import { NoTextError, type SkipReason, sourceOf, textOf } from './fileText'
import type { Entry, FileEntry, Folder } from './folders'
import { extensionOf } from './names'
import { type Filters, hasFilters, needsDetails, noFilters, passes } from './searchFilters'
import { type FoundLine, LineFinder, parseQuery, type Query } from './searchQuery'
import { withoutOrigin } from './trash'
import type { ZipArchive } from './zip'

export interface Level {
  folder: Folder
  /** Set when this level is the top of an opened zip. */
  archive?: ZipArchive
}

export interface SearchResult {
  entry: Entry
  /** Where the entry is, starting at the location. */
  levels: Level[]
  /** When the words are inside the file: a line that has them. */
  line?: FoundLine
}

/** What was left out: a folder or zip, or the contents of a file. */
export type Skipped = 'folder' | SkipReason

export interface SearchOptions {
  /** Also in the subfolders, and the zips in them. */
  below?: boolean
  /** Also in the text of files whose name doesn't match. */
  inside?: boolean
  filters?: Filters
  onSkipped?: (what: Skipped) => void
}

/** A zip inside another zip has to be unpacked into memory to look inside. */
const NESTED_LIMIT = 50 * 1024 * 1024
/** For all zips inside other zips in one search. */
const NESTED_TOTAL_LIMIT = 500 * 1024 * 1024
/** How many zips can be inside each other. A zip can even contain itself. */
const DEPTH_LIMIT = 5

/** Reads zips that are inside other zips, until they are too large together. */
function nestedReader(signal: AbortSignal) {
  let total = 0
  return async (entry: FileEntry): Promise<File> => {
    const size = entry.size ?? 0
    if (total + size > NESTED_TOTAL_LIMIT) throw new ArchiveError('large')
    const file = await entry.read(signal)
    total += Math.max(size, file.size)
    return file
  }
}

/** Everything in a folder, and with `below` also in its subfolders and the zips in them. */
async function* everything(levels: Level[], signal: AbortSignal, { below, onSkipped }: SearchOptions): AsyncGenerator<SearchResult> {
  const readNested = nestedReader(signal)
  // Level by level, so the closest results come first.
  const queue: (() => Promise<Level[]>)[] = [async () => levels]
  for (const next of queue) {
    if (signal.aborted) return
    // A folder or zip that can't be read should not stop the search.
    const found = await next()
      .then(async (inner) => {
        const folders = inner.map(({ folder }) => folder)
        return { inner, entries: await withoutOrigin(folders, await folders.at(-1)!.list({ onlyNames: true })) }
      })
      .catch(() => null)
    if (!found) {
      if (!signal.aborted) onSkipped?.('folder')
      continue
    }
    const { inner, entries } = found
    const depth = inner.filter((level) => level.archive).length
    for (const entry of entries) {
      if (signal.aborted) return
      yield { entry, levels: inner }
      if (!below) continue
      if (entry.kind === 'directory') {
        queue.push(async () => [...inner, { folder: await entry.open() }])
      } else if (isArchive(entry) && extensionOf(entry.name) === 'zip') {
        if (depth >= DEPTH_LIMIT || (depth && (entry.size ?? 0) > NESTED_LIMIT)) {
          onSkipped?.('folder')
          continue
        }
        queue.push(async () => {
          const file = await (depth ? readNested(entry) : entry.read(signal))
          const archive = await openArchive(file, entry.name)
          return [...inner, { folder: archive.root, archive }]
        })
      }
    }
  }
}

/** Reads the size and date only for files that can be a result, because that takes long on a disk. */
async function isWanted(entry: Entry, filters: Filters): Promise<boolean> {
  if (!hasFilters(filters)) return true
  if (entry.kind !== 'file' || !passes(entry, { ...filters, changed: '', larger: 0 })) return false
  if (needsDetails(filters)) await entry.load?.()
  return passes(entry, filters)
}

async function lineIn(entry: FileEntry, words: string[], signal: AbortSignal): Promise<FoundLine | undefined> {
  const finder = new LineFinder(words)
  for await (const piece of textOf(entry, signal)) if (finder.push(piece)) return finder.line
  return undefined
}

/** Finds files by their name, and then by what is in them. */
export async function* searchFiles(
  levels: Level[],
  text: string,
  signal: AbortSignal,
  options: SearchOptions = {},
): AsyncGenerator<SearchResult> {
  const { inside = false, filters = noFilters(), onSkipped } = options
  const query: Query = parseQuery(text)
  const others: (SearchResult & { entry: FileEntry; words: string[] })[] = []
  for await (const { entry, levels: inner } of everything(levels, signal, options)) {
    const words = query.missing(entry.name)
    if (!words) continue
    const isCandidate = inside && entry.kind === 'file' && !!sourceOf(entry.name)
    if ((words.length && !isCandidate) || !(await isWanted(entry, filters))) continue
    if (!words.length) yield { entry, levels: inner }
    else if (entry.kind === 'file') others.push({ entry, levels: inner, words })
  }
  // One file at a time, because a PDF can take a lot of memory.
  for (const { entry, levels: inner, words } of others) {
    if (signal.aborted) return
    try {
      const line = await lineIn(entry, words, signal)
      if (line) yield { entry, levels: inner, line }
    } catch (error) {
      if (signal.aborted) return
      onSkipped?.(error instanceof NoTextError ? error.reason : 'unreadable')
    }
  }
}
