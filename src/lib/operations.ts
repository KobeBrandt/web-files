import { t } from '@/i18n'
import {
  BadNameError,
  AccessLostError,
  ChangedError,
  countedFile,
  DiskGoneError,
  DiskFolder,
  isNotEmpty,
  LargeFileError,
  LongNameError,
  NameTakenError,
  NoReadAccessError,
  RefusedNameError,
  removeMade,
  SourceError,
  UnclearMoveError,
  UnfinishedFileError,
  type Entry,
  type FileEntry,
  type Folder,
} from './folders'
import { exactRules, extensionOf, isGitName, NameSet, shortName } from './names'
import { isMissingPart } from './parts'
import { PdfError } from './pdf'
import { Counter, FileMeter, type Total } from './totals'

export interface Progress {
  name: string
  files: number
}

export interface Failure {
  name: string
  reason: string
  /** The name of the original item that this is about, or that it is in. */
  item?: string
  /** Another program changed it, so the original can be newer than anything that was copied. */
  changed?: boolean
}

export interface JobOptions {
  signal?: AbortSignal
  onProgress?(progress: Progress): void
  /** Called once it is known how much there is to do. The work has started by then. */
  onTotal?(total: Total): void
  /** Called with the number of bytes that were done since the last time. */
  onBytes?(count: number): void
  /** Called for each item with a complete copy, also when its original could not be removed. */
  onDone?(placed: Placed): void
  /** Called with the path of each item that got another name, because its own was taken or not allowed. */
  onNewName?(path: string): void
}

/** For a job in several parts. Each only knows its own total, so together they show none. */
export const forParts = (options: JobOptions, count: number): JobOptions =>
  count > 1 ? { ...options, onTotal: undefined } : options

/** An item in its new place, where it can have another name. */
export interface Placed {
  from: string
  to: string
  /** At least a part of the original is gone. */
  isMoved: boolean
}

/**
 * The user pressed Stop, or nothing else can work either, such as when the disk is gone or full.
 * The failures say what is not as it was before, and what was not done.
 */
export class StoppedError extends Error {
  constructor(
    readonly failures: Failure[],
    override readonly cause: unknown,
    /** How much was finished, when the user didn't press Stop. */
    readonly finished = '',
  ) {
    super('Stopped')
  }
}

/** What an error leaves behind, to show below its message. */
export function leftBehind(error: unknown): Failure[] | undefined {
  if (error instanceof StoppedError && error.failures.length) return error.failures
  if (error instanceof SourceError) return [{ name: error.file, reason: explainError(error.cause) }]
  if (error instanceof UnfinishedFileError) return [...(leftBehind(error.cause) ?? []), { name: error.file, reason: t.value.unfinishedStays }]
}

export function explainError(error: unknown): string {
  if (error instanceof UnfinishedFileError || error instanceof StoppedError || error instanceof UnclearMoveError) {
    return explainError(error.cause)
  }
  if (error instanceof AccessLostError) return t.value.errors.notAllowed
  if (error instanceof DiskGoneError) return t.value.errors.diskGone(error.folder)
  if (error instanceof SourceError) return t.value.unreadableFile
  if (error instanceof NoReadAccessError) return t.value.errors.noReadAccess
  if (error instanceof LargeFileError) return `${explainError(error.cause)} ${t.value.errors.largeFile}`
  if (error instanceof LongNameError) return t.value.errors.longName
  if (error instanceof BadNameError) return t.value.errors.badName
  if (!(error instanceof Error)) return t.value.errors.unknown
  if (isMissingPart(error)) return t.value.errors.missingPart
  if (error instanceof NameTakenError) return t.value.nameTaken
  if (error instanceof RefusedNameError) return t.value.errors.refusedName(error.message)
  if (error instanceof ChangedError) return t.value.errors.changed
  if (error instanceof PdfError) return t.value.pdfProblems[error.problem]
  switch (error.name) {
    case 'NotAllowedError':
      return t.value.errors.notAllowed
    // The browser only asks for access shortly after a click.
    case 'SecurityError':
      return t.value.errors.notAsked
    case 'NotFoundError':
      return t.value.errors.notFound
    case 'NotReadableError':
      return t.value.errors.notReadable
    case 'NoModificationAllowedError':
      return t.value.errors.inUse
    case 'QuotaExceededError':
      return t.value.errors.noSpace
    case 'InvalidStateError':
      return t.value.errors.disk
    case 'TimeoutError':
      return t.value.errors.noAnswer
    case 'AbortError':
      return t.value.errors.unsafe
    case 'OtherPasswordError':
      return t.value.errors.otherPassword
    default:
      // Other messages are technical and always in English, so they are only logged.
      console.error(error)
      return t.value.errors.unknown
  }
}

/** For a changed PDF, which is made from its original file. */
export function explainSaveError(error: unknown): string {
  const isGone = error instanceof DOMException && ['NotReadableError', 'NotFoundError'].includes(error.name)
  return isGone ? t.value.pdfSourceGone : explainError(error)
}

/**
 * Makes a new item, with the next free number when the name is taken, and a shorter name when the
 * browser can't write it. Returns its name.
 */
export async function makeNew(
  name: string,
  taken: NameSet,
  make: (name: string) => Promise<unknown>,
  isFolder = false,
): Promise<string> {
  let wanted = name
  for (;;) {
    const free = taken.claim(wanted, isFolder)
    try {
      await make(free)
      return free
    } catch (error) {
      // Another program or tab took it after `taken` was made.
      if (error instanceof NameTakenError) continue
      const short = shortName(wanted, isFolder)
      if (!(error instanceof LongNameError) || short === wanted) throw error
      wanted = short
    }
  }
}

/** What was copied, so that a move removes exactly that and nothing else. */
interface Copied {
  name: string
  path: string
  /** The version that was copied, for a file on disk. */
  original?: { file: FileEntry; version: string }
  folder?: { source: Folder; children: Copied[] }
  /** The original itself is here now, so there is nothing to remove. */
  isMoved?: boolean
}

function causeOf(error: unknown): unknown {
  const isWrapped =
    error instanceof StoppedError || error instanceof UnfinishedFileError || error instanceof UnclearMoveError
  return isWrapped ? causeOf(error.cause) : error
}

const isAccessLost = (error: unknown) => causeOf(error) instanceof AccessLostError

/** Not for a file that is too large for the disk, because smaller ones can still fit. */
export const isDiskFull = (error: unknown) => {
  const cause = causeOf(error)
  return cause instanceof DOMException && cause.name === 'QuotaExceededError'
}

/** Every other file would fail for the same reason. */
const isForAll = (error: unknown) =>
  isAccessLost(error) || isDiskFull(error) || causeOf(error) instanceof DiskGoneError

/** The error that goes for everything, or null when it is only about this entry. */
export const findLoss = async (error: unknown, added?: unknown) =>
  isForAll(error) ? error : added instanceof DiskFolder ? added.whyLost() : null

/** Something the job made in the target. */
interface Made {
  folder: Folder
  name: string
  path: string
  /** For a file that was moved here. It is the only one, so it must never be removed. */
  movedFrom?: Place
}

interface Place {
  folder: DiskFolder
  name: string
}

/** Kinds that the browser first checks for viruses, and sometimes never answers for. */
const slowToMove = new Set(
  'exe com scr pif cpl msi msix msixbundle appx appinstaller jar bat cmd ps1 psm1 vbs vbe js jse wsf wsh hta sct reg msc url scf sh bash command run'.split(' '),
)

/** "partly" means that the copy is complete, but not every original could be removed. */
type Outcome = 'done' | 'partly' | 'failed'

/** Bytes. A smaller file is written at once, so only its end is told. */
const LARGE = 1024 * 1024

export class Job {
  files = 0
  readonly failures: Failure[] = []
  /** For the item that is being copied, in the order in which it was made. */
  private made: Made[] = []
  private unfinished: Made[] = []
  private newNames: string[] = []
  private isMove = false
  private item = ''
  private hasHiddenFiles = false
  private removed = 0
  /** Set when the originals are gone while they are removed. */
  private loss: unknown = null
  /** The old place of a file that may have been moved. */
  private unclear?: Place

  constructor(
    private readonly options: JobOptions,
    private readonly counter?: Counter,
  ) {}

  report(name: string, reason: string) {
    const known = this.failures.find((failure) => failure.name === name)
    if (known) known.reason += ` ${reason}`
    else this.failures.push({ name, reason, item: this.item })
  }

  private fail(name: string, error: unknown, reason = explainError(error)) {
    this.failures.push({ name, reason, item: this.item, changed: error instanceof ChangedError })
  }

  /** Lists items that the job did not get to. */
  skip(entries: Entry[]) {
    for (const { name } of entries) this.failures.push({ name, reason: t.value.notDone, item: name })
  }

  stopped(cause: unknown) {
    return new StoppedError(this.failures, cause, t.value.filesFinished(this.files))
  }

  /**
   * Copies one item. After Stop it leaves no part of the copy behind. When some files fail the
   * rest stays. With `from`, the folder of the entry, all of it or nothing arrives, and files on disk
   * can be moved instead of copied.
   */
  async copy(entry: Entry, target: Folder, name: string, taken?: NameSet, from?: Folder): Promise<Copied | null> {
    const whole = !!from
    this.made = []
    this.unfinished = []
    this.newNames = []
    this.isMove = whole
    this.item = entry.name
    const failuresBefore = this.failures.length
    const filesBefore = this.files
    try {
      const copied = await this.copyParts(entry, target, name, taken, '', from)
      if (copied && whole) await this.checkOriginals(copied)
      const isWhole = copied && this.failures.length === failuresBefore
      if (isWhole || !whole) for (const path of this.newNames) this.options.onNewName?.(path)
      if (isWhole) {
        if (!whole) this.options.onDone?.({ from: entry.name, to: copied.path, isMoved: false })
        return copied
      }
    } catch (error) {
      const isAborted = this.options.signal?.aborted
      if (!isAborted && !isForAll(error)) throw error
      const isKept = !isAborted && !whole && !isAccessLost(error)
      const isPart = isKept && this.made.length > this.unfinished.length
      if (!isAborted) this.report(entry.name, isPart ? t.value.partCopied : t.value.notDone)
      if (isKept) await this.discardUnfinished()
      else {
        await this.discard()
        this.files = filesBefore
      }
      throw isAborted ? new StoppedError(this.failures, error) : this.stopped(error)
    }
    if (whole) await this.discard()
    else await this.discardUnfinished()
    return null
  }

  private async discardUnfinished() {
    for (const { path } of await removeAll(this.unfinished)) this.report(path, t.value.unfinishedStays)
  }

  /** Before the first original is removed, so a folder with a changed file stays complete. */
  private async checkOriginals({ path, original, folder }: Copied) {
    this.options.signal?.throwIfAborted()
    try {
      if (original) await checkUnchanged(original)
    } catch (error) {
      // A file that is gone has no newer contents to lose, and the copy may be the last one.
      const isGone = error instanceof DOMException && error.name === 'NotFoundError'
      if (!isGone) this.fail(path, error, `${explainError(error)} ${t.value.originalInPlace}`)
    }
    for (const child of folder?.children ?? []) await this.checkOriginals(child)
  }

  /** Only for while the original is still complete. */
  private async discard() {
    const top = this.made[0]
    const left = await removeAll(this.made)
    if (!top || !left.length) return
    const isMoved = left.some(({ movedFrom }) => movedFrom)
    this.report(top.path, isMoved ? t.value.movedHalfway(top.folder.name) : t.value.unfinishedStays)
  }

  /** Uses exactly this name when there is no `taken`. */
  private async copyParts(
    entry: Entry,
    target: Folder,
    name: string,
    taken?: NameSet,
    parentPath = '',
    from?: Folder,
  ): Promise<Copied | null> {
    let path = parentPath + name
    const place = async (make: (name: string) => Promise<unknown>, movedFrom?: () => Place | undefined) => {
      const makeAs = async (free: string) => {
        path = parentPath + free
        const item = { folder: target, name: free, path }
        try {
          await make(free)
        } catch (error) {
          if (error instanceof UnfinishedFileError) {
            this.made.push(item)
            this.unfinished.push(item)
          }
          if (error instanceof UnclearMoveError) this.made.push({ ...item, movedFrom: movedFrom?.() })
          throw error
        }
        this.made.push({ ...item, movedFrom: movedFrom?.() })
      }
      await (taken ? makeNew(name, taken, makeAs, entry.kind === 'directory') : makeAs(name))
      if (path !== parentPath + name) this.newNames.push(path)
    }
    this.options.signal?.throwIfAborted()
    this.options.onProgress?.({ name: path, files: this.files })
    try {
      if (entry.kind === 'file') {
        const version = await entry.version?.()
        let origin: Place | undefined
        const meter = new FileMeter(entry.size ?? 0, this.options.onBytes)
        const isLarge = target instanceof DiskFolder && (entry.size ?? 0) > LARGE
        const contents = isLarge && this.options.onBytes ? countedFile(entry, (count) => meter.add(count)) : entry
        try {
          await place(
            async (free) => {
              origin = await this.moveFile(entry.name, from, target, free)
              meter.restart()
              if (!origin) await target.createFile(free, contents, this.options.signal)
            },
            () => origin ?? this.unclear,
          )
        } finally {
          meter.finish()
        }
        this.files++
        if (origin) return { name: entry.name, path, isMoved: true }
        const original = version === undefined ? undefined : { file: entry, version }
        return { name: entry.name, path, original }
      }
      const source = await entry.open()
      const entries = await source.list()
      if (this.isMove) this.counter?.know(entry, entries)
      // A move notices them when it removes the original.
      if (source.unnamed && !this.isMove) this.failures.push({ name: path, reason: t.value.unnamedItems(source.unnamed), item: this.item })
      let folder!: Folder
      await place(async (free) => (folder = await target.createFolder(free)))
      const names = namesIn(folder, this.isMove ? source : undefined)
      const children: Copied[] = []
      for (const child of entries) {
        const copied = await this.copyParts(child, folder, child.name, names, `${path}/`, from && source)
        if (copied) children.push(copied)
      }
      return { name: entry.name, path, folder: { source, children } }
    } catch (error) {
      this.options.signal?.throwIfAborted()
      const loss = await findLoss(error, entry.added)
      if (loss) throw loss
      this.fail(path, error)
      return null
    }
  }

  /** Returns the old place, or undefined when the file has to be copied. */
  private async moveFile(name: string, from: Folder | undefined, target: Folder, newName: string) {
    this.unclear = undefined
    const extension = extensionOf(name)
    if (!(from instanceof DiskFolder) || !(target instanceof DiskFolder) || slowToMove.has(extension)) return
    const origin = { folder: from, name }
    try {
      if (await from.moveFile(name, target, newName, this.options.signal)) return origin
    } catch (error) {
      if (error instanceof UnclearMoveError) {
        this.unclear = origin
        // Copying now could mix up with a move that still happens, so that is for the next try.
        if (!this.options.signal?.aborted) slowToMove.add(extension)
      }
      throw error
    }
  }

  /** Copies an entry, and removes the original only when everything in it was copied. */
  async move(
    entry: Entry,
    source: Folder,
    target: Folder,
    name: string,
    taken?: NameSet,
  ): Promise<Outcome> {
    this.item = entry.name
    try {
      const git = target instanceof DiskFolder && (await findGit(entry, this.options.signal))
      if (git) throw new RefusedNameError(git)
    } catch (error) {
      this.options.signal?.throwIfAborted()
      const loss = await findLoss(error, entry.added)
      if (loss) {
        this.skip([entry])
        throw this.stopped(loss)
      }
      if (error instanceof RefusedNameError) this.fail(error.message, new RefusedNameError('.git'))
      else this.fail(entry.name, error)
      return 'failed'
    }
    const copied = await this.copy(entry, target, name, taken, source)
    if (!copied) return 'failed'
    // From here on the copy may be the only one, so it always stays.
    this.hasHiddenFiles = false
    this.removed = 0
    const isRemoved = await this.removeOriginals(copied, source, entry.name)
    if (this.hasHiddenFiles) this.failures.push({ name: entry.name, reason: t.value.hiddenFilesStay, item: entry.name })
    this.options.onDone?.({ from: entry.name, to: copied.path, isMoved: this.removed > 0 })
    if (this.loss) throw this.stopped(this.loss)
    return isRemoved ? 'done' : 'partly'
  }

  /** Goes on after a problem, so no other file stays behind in both places. */
  private async removeOriginals(
    { name, original, folder, isMoved }: Copied,
    parent: Folder,
    path: string,
  ): Promise<boolean> {
    if (isMoved) {
      this.removed++
      return true
    }
    let isEmpty = true
    for (const child of folder?.children ?? []) {
      const isRemoved = await this.removeOriginals(child, folder!.source, `${path}/${child.name}`)
      isEmpty &&= isRemoved
      if (this.loss) return false
    }
    if (!isEmpty) return false
    try {
      if (original) await checkUnchanged(original)
      await parent.removeSingle(name)
      this.removed++
      return true
    } catch (error) {
      if (folder && isNotEmpty(error)) this.hasHiddenFiles = true
      else {
        this.loss = await findLoss(error, parent)
        this.fail(path, error, t.value.originalStays(explainError(this.loss ?? error)))
      }
      return false
    }
  }
}

/** Looks before anything is copied, because a move that can't be finished must not begin. */
async function findGit(entry: Entry, signal?: AbortSignal): Promise<string | null> {
  if (isGitName(entry.name)) return entry.name
  if (entry.kind !== 'directory') return null
  const folder = await entry.open()
  const path = folder instanceof DiskFolder && (await folder.findGit(signal))
  return path ? `${entry.name}/${path}` : null
}

/** Returns true when the file is in its old place. */
async function moveBack({ folder, name }: Made, old: Place): Promise<boolean> {
  try {
    if (await old.folder.fileNamed(old.name)) return true
    return folder instanceof DiskFolder && (await folder.moveFile(name, old.folder, old.name))
  } catch {
    return false
  }
}

/** Newest first, so a folder is empty when it is its turn. Returns what could not be removed. */
async function removeAll(made: Made[]): Promise<Made[]> {
  const left: Made[] = []
  for (const item of [...made].reverse()) {
    const isUndone = await (item.movedFrom ? moveBack(item, item.movedFrom) : removeMade(item.folder, item.name))
    if (!isUndone) left.push(item)
  }
  return left
}

async function checkUnchanged({ file, version }: NonNullable<Copied['original']>) {
  if ((await file.version?.()) !== version) throw new ChangedError()
}

const isInside = async (entry: Entry, target: Folder) =>
  entry.kind === 'directory' && (await entry.open()).contains(target)

/** Copies entries without ever replacing an existing file. */
export async function copyEntries(
  entries: Entry[],
  target: Folder,
  options: JobOptions = {},
): Promise<Failure[]> {
  return transfer(entries, target, options)
}

/** Copies first, and deletes the original only when everything in it was copied. */
export async function moveEntries(
  entries: Entry[],
  source: Folder,
  target: Folder,
  options: JobOptions = {},
  /** The name that is wanted in the target. */
  nameOf?: (entry: Entry) => string,
): Promise<Failure[]> {
  if ((await source.contains(target)) && (await target.contains(source))) return []
  return transfer(entries, target, options, source, nameOf)
}

/**
 * A zip can hold two names that Windows sees as one. What moves from disk to disk keeps its name,
 * unless the disk itself then says that it is taken.
 */
const namesIn = (target: Folder, source?: Folder, names?: string[]) =>
  source instanceof DiskFolder && target instanceof DiskFolder ? new NameSet(names, exactRules) : target.nameSet(names)

async function transfer(
  entries: Entry[],
  target: Folder,
  options: JobOptions,
  source?: Folder,
  nameOf = ({ name }: Entry) => name,
): Promise<Failure[]> {
  const counter = new Counter()
  const job = new Job(options, counter)
  if (options.onTotal) void counter.count(entries).then((total) => total && options.onTotal?.(total))
  let started = 0
  try {
    const taken = namesIn(target, source, await target.names())
    for (const entry of entries) {
      started++
      if (await isInside(entry, target)) {
        job.failures.push({ name: entry.name, reason: t.value.insideItself })
        continue
      }
      if (source) await job.move(entry, source, target, nameOf(entry), taken)
      else await job.copy(entry, target, entry.name, taken)
    }
    return job.failures
  } catch (error) {
    if (options.signal?.aborted) throw error
    const loss = started ? isForAll(error) : await findLoss(error, target)
    if (!loss) throw error
    job.skip(entries.slice(started))
    throw started ? error : job.stopped(loss)
  } finally {
    counter.stop()
  }
}

export async function renameEntry(
  entry: Entry,
  newName: string,
  folder: Folder,
  options: JobOptions = {},
): Promise<Failure[]> {
  if (entry.name === newName) return []
  const names = await folder.names()
  const taken = folder.nameSet(names)
  const isSame = (name: string, other: string) => folder.nameSet([name]).has(other)
  const isSameFile = isSame(entry.name, newName)
  // Linux can have both "a.txt" and "A.txt".
  if (names.includes(newName) || (!isSameFile && taken.has(newName))) {
    return [{ name: newName, reason: t.value.nameTaken }]
  }

  // "a.txt" and "A.txt" are one file on Windows, so go through a temporary name.
  // On macOS that also goes for the two ways to write "é".
  const steps = isSameFile ? [taken.claim(newName, entry.kind === 'directory'), newName] : [newName]
  let current = entry
  for (const [index, name] of steps.entries()) {
    const job = new Job(options)
    let outcome: Outcome = 'failed'
    try {
      outcome = await job.move(current, folder, folder, name)
    } finally {
      if (outcome !== 'done' && index) job.report(current.name, t.value.renamedHalfway(entry.name))
    }
    if (outcome === 'partly' && name !== newName) job.report(name, t.value.renamedHalfway(entry.name))
    if (outcome !== 'done') return job.failures
    const items = await folder.list()
    current = items.find((item) => item.name === name) ?? items.find((item) => isSame(name, item.name)) ?? current
  }
  return []
}

export async function deleteEntries(
  entries: Entry[],
  folder: Pick<Folder, 'remove'>,
  { signal, onProgress, onTotal }: JobOptions = {},
): Promise<Failure[]> {
  const failures: Failure[] = []
  onTotal?.({ files: entries.length, bytes: null })
  for (const [files, entry] of entries.entries()) {
    signal?.throwIfAborted()
    onProgress?.({ name: entry.name, files })
    try {
      await folder.remove(entry.name)
    } catch (error) {
      const hasHiddenFiles = entry.kind === 'directory' && isNotEmpty(error)
      const loss = hasHiddenFiles ? null : await findLoss(error, folder)
      if (loss) {
        const finished = t.value.itemsFinished(files - failures.length)
        const rest = entries.slice(files).map(({ name }) => ({ name, reason: t.value.notDone }))
        throw new StoppedError([...failures, ...rest], loss, finished)
      }
      failures.push({ name: entry.name, reason: hasHiddenFiles ? t.value.hiddenFilesLeft : explainError(error) })
    }
  }
  return failures
}
