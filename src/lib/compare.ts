import { checksum, type Algorithm } from './checksum'
import type { ListedChecksum } from './checksumList'
import { NameTakenError, type Entry, type FileEntry, type Folder } from './folders'
import { copyEntries, explainError, findLoss, Job, StoppedError, type Failure, type JobOptions } from './operations'
import { isTrashName } from './trash'
import { Counter } from './totals'

/** `path` has a slash between the names. A file that is only in a list has no `entry`. */
export interface ComparedFile {
  path: string
  entry?: FileEntry
}

export interface UnreadFile {
  path: string
  reason: string
}

export interface Comparison {
  equal: number
  onlyHere: ComparedFile[]
  onlyThere: ComparedFile[]
  different: ComparedFile[]
  /** These can be equal or not. */
  unread: UnreadFile[]
}

export interface CompareProgress {
  files: number
  /** Not known yet while the names are read. */
  total: number | null
  name: string
}

export interface CompareOptions {
  signal?: AbortSignal
  onProgress?(progress: CompareProgress): void
}

interface Contents {
  files: Map<string, FileEntry>
  unread: UnreadFile[]
}

/** Lists and other disks can write é in another way. */
const keyOf = (path: string) => path.normalize()

/** All files below a folder. A folder that can't be read doesn't stop the rest. */
async function contentsOf(items: Entry[], { signal, onProgress }: CompareOptions): Promise<Contents> {
  const found: Contents = { files: new Map(), unread: [] }
  const queue = items.map((entry) => ({ entry, path: entry.name }))
  for (const { entry, path } of queue) {
    signal?.throwIfAborted()
    if (entry.kind === 'file') {
      found.files.set(keyOf(path), entry)
      onProgress?.({ files: found.files.size, total: null, name: entry.name })
      continue
    }
    try {
      for (const child of await (await entry.open()).list()) queue.push({ entry: child, path: `${path}/${child.name}` })
    } catch (error) {
      signal?.throwIfAborted()
      found.unread.push({ path: keyOf(path), reason: explainError(error) })
    }
  }
  return found
}

/** What the app keeps for "Restore" is not a part of someone's files. */
const itemsIn = async (folder: Folder) => (await folder.list()).filter(({ name }) => !isTrashName(name))

const isBelow = (path: string, folders: UnreadFile[]) => folders.some((folder) => path.startsWith(`${folder.path}/`))
const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path, undefined, { numeric: true })

const nothing = (): Comparison => ({ equal: 0, onlyHere: [], onlyThere: [], different: [], unread: [] })

function sorted(result: Comparison): Comparison {
  for (const list of [result.onlyHere, result.onlyThere, result.different, result.unread]) list.sort(byPath)
  return result
}

/** Reads both at once, because they are often on two disks. */
async function hasSameContents(one: FileEntry, other: FileEntry, signal?: AbortSignal) {
  const [first, second] = await Promise.allSettled([one, other].map((entry) => checksum(entry, 'SHA-256', { signal })))
  for (const result of [first!, second!]) if (result.status === 'rejected') throw result.reason
  return (first as PromiseFulfilledResult<string>).value === (second as PromiseFulfilledResult<string>).value
}

/** Runs the check on each file. What can't be read is listed apart, and never counts as equal. */
async function checkEach<T extends { path: string; entry: FileEntry }>(
  files: T[],
  isEqual: (file: T) => Promise<boolean>,
  result: Comparison,
  { signal, onProgress }: CompareOptions,
) {
  for (const [index, file] of files.entries()) {
    signal?.throwIfAborted()
    onProgress?.({ files: index, total: files.length, name: file.entry.name })
    try {
      if (await isEqual(file)) result.equal++
      else result.different.push({ path: file.path, entry: file.entry })
    } catch (error) {
      signal?.throwIfAborted()
      result.unread.push({ path: file.path, reason: explainError(error) })
    }
  }
}

/** Compares names and sizes first, and then the contents of what is still the same. */
export async function compareFolders(
  here: Folder,
  there: Folder,
  { onlySizes = false, ...options }: CompareOptions & { onlySizes?: boolean } = {},
): Promise<Comparison> {
  const one = await contentsOf(await itemsIn(here), options)
  const other = await contentsOf(await itemsIn(there), options)
  const result = nothing()
  result.unread.push(...one.unread, ...other.unread)
  const pairs: { path: string; entry: FileEntry; other: FileEntry }[] = []
  for (const [path, entry] of one.files) {
    const match = other.files.get(path)
    if (match) pairs.push({ path, entry, other: match })
    else if (!isBelow(path, other.unread)) result.onlyHere.push({ path, entry })
  }
  for (const [path, entry] of other.files) {
    if (!one.files.has(path) && !isBelow(path, one.unread)) result.onlyThere.push({ path, entry })
  }
  const isEqual = async ({ entry, other }: (typeof pairs)[number]) => {
    const isSizeKnown = entry.size !== null && other.size !== null
    if (isSizeKnown && entry.size !== other.size) return false
    if (!onlySizes) return hasSameContents(entry, other, options.signal)
    // Reading it tells why the size isn't known.
    if (!isSizeKnown) return (await entry.read(options.signal)).size === (await other.read(options.signal)).size
    return true
  }
  await checkEach(pairs, isEqual, result, options)
  return sorted(result)
}

/**
 * Compares the files in a folder with a list of checksums that is in it. Files that are not in the
 * list only count in the folders that it is about, because a list for one download can be between
 * many other files.
 */
export async function compareWithList(
  folder: Folder,
  listName: string,
  list: ListedChecksum[],
  options: CompareOptions = {},
): Promise<Comparison> {
  const wanted = new Map(list.map((line) => [keyOf(line.path), line]))
  const tops = new Set([...wanted.keys()].map((path) => path.split('/')[0]!))
  const items = (await itemsIn(folder)).filter(({ name }) => name !== listName && tops.has(keyOf(name)))
  const { files, unread } = await contentsOf(items, options)
  const result = nothing()
  result.unread.push(...unread)
  const pairs: { path: string; entry: FileEntry; line: ListedChecksum }[] = []
  for (const [path, line] of wanted) {
    const entry = files.get(path)
    if (entry) pairs.push({ path, entry, line })
    else if (!isBelow(path, unread)) result.onlyThere.push({ path })
  }
  for (const [path, entry] of files) if (!wanted.has(path)) result.onlyHere.push({ path, entry })
  const isEqual = async ({ entry, line }: (typeof pairs)[number]) =>
    (await checksum(entry, line.algorithm, { signal: options.signal })) === line.value
  await checkEach(pairs, isEqual, result, options)
  return sorted(result)
}

/** The checksums of these items and of everything in them. Fails when one can't be read. */
export async function listChecksums(items: Entry[], algorithm: Algorithm, options: CompareOptions = {}): Promise<ListedChecksum[]> {
  const { files, unread } = await contentsOf(items, options)
  if (unread.length) throw new Error(`${unread[0]!.path}: ${unread[0]!.reason}`)
  const list: ListedChecksum[] = []
  for (const [path, entry] of files) {
    options.onProgress?.({ files: list.length, total: files.size, name: entry.name })
    list.push({ path, algorithm, value: await checksum(entry, algorithm, { signal: options.signal }) })
  }
  return list.sort(byPath)
}

// --- Copying what is missing ---------------------------------------------

/** Opens a folder below this one, and makes it when it isn't there. */
async function folderAt(target: Folder, names: string[]): Promise<Folder> {
  let folder = target
  for (const name of names) {
    const found = (await folder.list()).find((entry) => keyOf(entry.name) === name)
    if (found?.kind === 'file') throw new NameTakenError(name)
    folder = found ? await found.open() : await folder.createFolder(name)
  }
  return folder
}

/** Copies files to the same subfolders on the other side. Never replaces anything. */
export async function copyMissing(files: ComparedFile[], target: Folder, options: JobOptions = {}): Promise<Failure[]> {
  const byFolder = new Map<string, FileEntry[]>()
  for (const { path, entry } of files) {
    const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    if (entry) byFolder.set(folder, [...(byFolder.get(folder) ?? []), entry])
  }
  const total = await new Counter().count([...byFolder.values()].flat())
  if (total) options.onTotal?.(total)
  const job = new Job(options)
  const onDone: JobOptions['onDone'] = (placed) => {
    job.files++
    options.onDone?.(placed)
  }
  const waiting = [...byFolder.values()]
  let before = 0
  for (const [path, entries] of byFolder) {
    waiting.shift()
    try {
      options.signal?.throwIfAborted()
      const folder = await folderAt(target, path ? path.split('/') : [])
      const onProgress: JobOptions['onProgress'] = (progress) => options.onProgress?.({ ...progress, files: before + progress.files })
      job.failures.push(...(await copyEntries(entries, folder, { ...options, onProgress, onDone, onTotal: undefined })))
    } catch (error) {
      const isAborted = options.signal?.aborted
      const loss = isAborted ? error : await findLoss(error, target)
      if (loss) {
        const isListed = loss instanceof StoppedError
        if (isListed) job.failures.push(...loss.failures)
        if (!isAborted) job.skip([...(isListed ? [] : entries), ...waiting.flat()])
        throw job.stopped(loss)
      }
      const names = path ? [path] : entries.map(({ name }) => name)
      job.failures.push(...names.map((name) => ({ name, reason: explainError(error) })))
    }
    before += entries.length
  }
  return job.failures
}
