import { computed, ref, shallowRef, watch } from 'vue'
import { t } from '@/i18n'
import { ArchiveError, isArchive, openArchive } from '@/lib/archives'
import { canChoosePlace, choosePlace, download, type Place, writeTo } from '@/lib/download'
import { asEdited, type Edit, editsOf, filesIn, type FoundFile, isEdited, markNew } from '@/lib/edits'
import {
  ChangedError,
  DiskFolder,
  fileEntry,
  SourceError,
  folderFromFiles,
  MemoryFolder,
  type Entry,
  type FileEntry,
  type Folder,
  versionOf,
} from '@/lib/folders'
import { fitsInMemory, hold, holdFile, markHeld } from '@/lib/hold'
import { nameProblem, type NameSet } from '@/lib/names'
import {
  copyEntries,
  deleteEntries,
  explainError,
  leftBehind,
  makeNew,
  moveEntries,
  renameEntry,
  type Failure,
  type JobOptions,
  type Placed,
  type Progress,
} from '@/lib/operations'
import { combine, PdfError, type MissingPages } from '@/lib/pdf'
import { findRisks, type Finding } from '@/lib/risk'
import type { Level, SearchResult } from '@/lib/search'
import { findLeftovers, type Leftover, removeLeftovers } from '@/lib/leftovers'
import { DiskTrash, MemoryTrash, TRASH } from '@/lib/trash'
import { forgetFolder, loadFolders, saveFolder } from '@/lib/storage'
import { readable, type ZipArchive, zipFile } from '@/lib/zip'
import { useDialogs } from './useDialogs'

export interface Location {
  id: string
  name: string
  folder: Folder
  onDisk: boolean
}

export type { Level }

export interface Notice {
  kind: 'done' | 'problem'
  text: string
  failures?: Failure[]
  action?: Action
  otherAction?: Action
  undoes?: Undoes
}

/** The deletion that Undo in a message brings back. */
interface Undoes {
  /** The zip or location where it was. Without it, there is nothing to put the items back in. */
  place: ZipArchive | Location | null
  /** The edits in it. Some can be downloaded by now. */
  edits: Edit[]
}

interface Action {
  label: string
  run(): void
}

/** What a message offers after a job. All are asked afterwards, when the result is known. */
interface Offer {
  undo?(): Action | undefined
  /** For what failed. */
  failed?(failures: Failure[]): Action | undefined
  /** Replaces the text for when not everything is done. */
  problem?(): string | undefined
  /** Added to that text. */
  note?(): string | undefined
  undoes?: Undoes
}

const UPLOADS = 'uploads'

const { ask } = useDialogs()

const locations = shallowRef<Location[]>([])
const current = shallowRef<Location | null>(null)
const path = shallowRef<Level[]>([])
const entries = shallowRef<Entry[]>([])
const loading = ref(false)
const selected = ref(new Set<string>())
const opened = shallowRef<FileEntry | null>(null)
const job = shallowRef<{ label: string; progress: Progress; cancel(): void } | null>(null)
const notice = shallowRef<Notice | null>(null)
/** Text typed in the editor that has not been saved yet. */
const editorChanged = ref(false)
/** Zips with edits that are not written back yet. */
const changedZips = shallowRef<ReadonlySet<ZipArchive>>(new Set())
/** Suspicious files in the opened archive. */
const archiveRisks = shallowRef<Finding[]>([])
/** Files in the open folder that were never written completely. */
const incomplete = shallowRef<Leftover[]>([])
/** How many items in the open folder have a name that the browser can't read. */
const unnamed = shallowRef(0)
/** Changed files in each working copy that have not been downloaded yet. */
const undownloaded = shallowRef<ReadonlyMap<Location, FoundFile[]>>(new Map())
/**
 * Files given to the browser with changes that only exist here. A page can't see whether the
 * browser saved or blocked them, so the person has to say that they arrived.
 */
const sent = shallowRef<{ name: string; edits: Edit[] }[]>([])

/** What the pane shows of a file on disk, to notice when another program saves it. */
const shownVersion = shallowRef<{ entry: FileEntry; version: string } | null>(null)
/** The version of the file on disk that a zip was opened from. */
const zipVersions = new WeakMap<ZipArchive, string>()

const here = computed(() => path.value.at(-1)?.folder ?? null)
const archive = computed(() => path.value.findLast((level) => level.archive)?.archive ?? null)
const archiveChanged = computed(() => !!archive.value && changedZips.value.has(archive.value))
const selection = computed(() => entries.value.filter((entry) => selected.value.has(entry.name)))
const unsaved = computed(
  () => editorChanged.value || changedZips.value.size > 0 || undownloaded.value.size > 0,
)
/** Leaves out what was saved again or deleted since: an answer can't settle that. */
const unconfirmed = computed(() => {
  const waiting = new Set([...undownloaded.value.values()].flat().flatMap(({ file }) => editsOf(file)))
  return sent.value.filter(({ edits }) => edits.some((edit) => waiting.has(edit)))
})
const editedIn = (location: Location | null) =>
  (location && undownloaded.value.get(location)?.filter(({ file }) => isEdited(file))) ?? []
/** Names in the open folder that are edited, or that have something edited inside. */
const editedHere = computed(() => {
  if (archive.value) return new Set<string>()
  const folders = path.value.slice(1).map((level) => level.folder.name)
  const below = editedIn(current.value).filter((found) => folders.every((name, index) => found.path[index] === name))
  return new Set(below.map((found) => found.path[folders.length] ?? found.file.name))
})
/** Names of the downloads to ask about. */
const downloadsToCheck = computed(() => [...new Set(unconfirmed.value.map(({ name }) => name))])
const inTrash = computed(
  () => here.value instanceof DiskFolder && path.value.some((level) => level.folder.name === TRASH),
)
/** Another program changed the open file, so the pane shows old contents. */
const openedIsOutdated = computed(() => {
  const entry = opened.value
  if (!entry?.version) return false
  const listed = entries.value.find((item) => item.name === entry.name)
  if (listed === entry || listed?.kind !== 'file' || listed.size === null) return false
  return listedVersion(listed) !== versionShown(entry)
})
const supportsDisk = 'showDirectoryPicker' in window

/** The part of the path that belongs to one zip, upload or disk folder. */
const container = computed<Level | null>(
  () => path.value.findLast((level) => level.archive) ?? path.value[0] ?? null,
)

const listedVersion = ({ size, modified }: FileEntry) =>
  versionOf({ size: size ?? -1, lastModified: modified?.getTime() ?? 0 })

const versionShown = (entry: FileEntry) =>
  shownVersion.value?.entry === entry ? shownVersion.value.version : listedVersion(entry)

/** Tells which contents of the open file the pane shows. */
function showsContents(entry: FileEntry, file: File) {
  if (entry === opened.value) shownVersion.value = { entry, version: versionOf(file) }
}

const without = <T>(set: ReadonlySet<T>, ...items: T[]) =>
  new Set([...set].filter((item) => !items.includes(item)))

function problem(text: string, failures?: Failure[]) {
  notice.value = { kind: 'problem', text, failures }
}

const isWorkingCopy = () => !archive.value && !current.value?.onDisk

/** Looks again which changes only exist here. Closing the tab can't wait for this, so it is kept. */
async function findUndownloaded() {
  const found = new Map<Location, FoundFile[]>()
  for (const location of locations.value) {
    if (location.onDisk) continue
    const changed = (await filesIn(await location.folder.list())).filter(({ file }) => editsOf(file).length)
    if (changed.length) found.set(location, changed)
  }
  undownloaded.value = found
}

const editsIn = async (items: Entry[]) => (await filesIn(items)).flatMap(({ file }) => editsOf(file))

/** Everything that exists only here, except the edits in the zip that is being saved. */
async function onlyHere(saving?: ZipArchive) {
  const zips = [...changedZips.value].filter((zip) => zip !== saving)
  const inZips = await Promise.all(zips.map(async (zip) => filesIn(await zip.root.list())))
  return [...undownloaded.value.values(), ...inZips].flat().map(({ file }) => file)
}

/** Lets the person choose where to save, when the browser can do that. */
async function chooseFor(file: File, signal?: AbortSignal, saving?: ZipArchive): Promise<{ file: File; place: Place }> {
  // Picking an original replaces it, and work in this tab may still read from that original.
  // A normal download doesn't replace a file by itself, so it is the way out.
  const isSafe = await hold(await onlyHere(saving), signal)
  if (!isSafe || !canChoosePlace(file)) return { file, place: null }
  const ready = await holdFile(file)
  signal?.throwIfAborted()
  // The dialog only opens shortly after a click, and preparing the file can take longer.
  if (navigator.userActivation?.isActive === false) {
    const answer = await ask({ title: t.value.readyToSave(file.name), confirm: t.value.chooseWhere })
    if (answer === null) return { file: ready, place: 'cancelled' }
  }
  return { file: ready, place: await choosePlace(file.name) }
}

/**
 * Saves the file in the chosen place, or else gives it to the browser as a download. Returns false
 * when that failed, after showing why.
 */
async function deliver(file: File, place: Exclude<Place, 'cancelled'>, edits: Edit[], what: string, signal?: AbortSignal) {
  try {
    if (place && (await writeTo(place, file, signal))) {
      for (const edit of edits) edit.kept = true
      notice.value = { kind: 'done', text: t.value.saved(place.name) }
      return true
    }
  } catch (error) {
    signal?.throwIfAborted()
    problem(t.value.cantSave(file.name, explainError(error)))
    return false
  }
  download(file)
  if (edits.length) sent.value = [...sent.value, { name: file.name, edits }]
  else notice.value = { kind: 'done', text: t.value.downloading(what) }
  return true
}

/** Only these versions are safe. What was changed after the download still counts. */
async function confirmDownloads() {
  for (const edit of unconfirmed.value.flatMap(({ edits }) => edits)) edit.kept = true
  sent.value = []
  await findUndownloaded()
}

function denyDownloads() {
  sent.value = []
  problem(supportsDisk ? t.value.downloadBlockedUseFolder : t.value.downloadBlocked)
}

/** Remembers the files that the action puts in a working copy. Changes in a zip belong to that zip. */
const track = <T>(folder: Folder, level: Level | null, mark: 'edited' | 'moved', action: () => Promise<T>) =>
  folder instanceof MemoryFolder && !level?.archive ? markNew(folder, mark, action) : action()

// --- Moving around -------------------------------------------------------

let listing = 0

async function refresh() {
  const folder = here.value
  const request = ++listing
  if (!folder) {
    entries.value = []
    return
  }
  loading.value = true
  try {
    const list = await folder.list()
    if (request !== listing) return
    entries.value = list
    unnamed.value = folder.unnamed ?? 0
    const names = new Set(list.map((entry) => entry.name))
    selected.value = new Set([...selected.value].filter((name) => names.has(name)))
    const found = folder instanceof DiskFolder ? await findLeftovers(folder, list) : []
    if (request === listing) incomplete.value = found
  } catch (error) {
    if (request !== listing) return
    entries.value = []
    problem(t.value.cantOpen(folder.name, explainError(error)))
  } finally {
    if (request === listing) loading.value = false
  }
}

async function show(levels: Level[]) {
  path.value = levels
  entries.value = []
  incomplete.value = []
  unnamed.value = 0
  selected.value = new Set()
  opened.value = null
  editorChanged.value = false
  await refresh()
}

// Checks again after unlocking, because the contents could not be read before.
watch(
  () => [archive.value, archive.value?.locked] as const,
  async ([zip, locked], _, onCleanup) => {
    let stopped = false
    onCleanup(() => (stopped = true))
    archiveRisks.value = []
    if (!zip) return
    const findings = await findRisks(await zip.root.list(), !locked).catch(() => [])
    if (!stopped) archiveRisks.value = findings
  },
)

async function mayCloseEditor(): Promise<boolean> {
  if (!editorChanged.value) return true
  const answer = await ask({
    title: t.value.discardTitle(opened.value?.name ?? ''),
    body: t.value.discardText,
    confirm: t.value.discard,
    cancel: t.value.keepEditing,
    danger: true,
  })
  if (answer === null) return false
  editorChanged.value = false
  return true
}

/** Asks before leaving a zip whose edits would be lost. `levels` is the new path. */
/** Takes away a message with Undo for something that is closed. */
function forgetUndo(place: ZipArchive | Location) {
  if (notice.value?.undoes?.place === place) notice.value = null
}

async function mayLeaveFor(levels: Level[]): Promise<boolean> {
  if (!(await mayCloseEditor())) return false
  const left = path.value
    .filter((level) => !levels.includes(level))
    .flatMap((level) => level.archive ?? [])
    .filter((zip) => changedZips.value.has(zip))
  if (!left.length) return true
  const answer = await ask({
    title: t.value.discardTitle(left.map((zip) => zip.name).join(', ')),
    body: t.value.discardZip,
    confirm: t.value.discard,
    cancel: t.value.keepEditing,
    danger: true,
  })
  if (answer === null) return false
  changedZips.value = without(changedZips.value, ...left)
  left.forEach(forgetUndo)
  return true
}

async function goTo(location: Location) {
  if (!(await mayLeaveFor([]))) return
  if (location.folder instanceof DiskFolder) {
    const handle = location.folder.handle
    const options = { mode: 'read' } as const
    try {
      const granted =
        (await handle.queryPermission(options)) === 'granted' ||
        (await handle.requestPermission(options)) === 'granted'
      if (!granted) return problem(t.value.allowOpen(location.name))
    } catch (error) {
      return problem(t.value.cantOpen(location.name, explainError(error)))
    }
  }
  current.value = location
  await show([{ folder: location.folder }])
}

async function goUp(index: number) {
  const levels = path.value.slice(0, index + 1)
  if (levels.length < path.value.length && (await mayLeaveFor(levels))) await show(levels)
}

async function open(entry: Entry) {
  if (entry === opened.value) return
  if (!(await mayCloseEditor())) return
  if (entry.kind === 'directory') {
    const levels = path.value
    const folder = await entry.open()
    if (path.value === levels) await show([...levels, { folder }])
  } else if (isArchive(entry)) {
    await openZip(entry)
  } else if (await unlocked(archive.value)) {
    opened.value = entry
  }
}

/** Opens an archive, asking for a password when its contents can't be listed without one. */
async function readArchive(entry: FileEntry): Promise<ZipArchive | null> {
  const fail = (error: unknown) => {
    const reason =
      error instanceof ArchiveError
        ? { damaged: t.value.zipDamaged, large: t.value.archiveLarge, password: t.value.wrongPassword }[error.problem]
        : explainError(error)
    problem(t.value.cantOpen(entry.name, reason))
    return null
  }
  try {
    const found = await entry.read()
    const isHeld = !current.value?.onDisk && fitsInMemory(found.size)
    const file = isHeld ? await holdFile(found) : found
    const remember = (zip: ZipArchive) => {
      if (entry.version) zipVersions.set(zip, versionOf(found))
      return zip
    }
    try {
      const zip = await openArchive(file, entry.name)
      if (isHeld) markHeld((await filesIn(await zip.root.list())).map((item) => item.file))
      return remember(zip)
    } catch (error) {
      if (!(error instanceof ArchiveError && error.problem === 'password')) throw error
    }
    let opened: ZipArchive | null = null
    let failure: unknown
    await askPassword(entry.name, async (password) => {
      try {
        opened = remember(await openArchive(file, entry.name, password))
      } catch (error) {
        if (error instanceof ArchiveError && error.problem === 'password') return false
        failure = error
      }
      return true
    }, t.value.wrongPasswordOrDamaged)
    return failure ? fail(failure) : opened
  } catch (error) {
    return fail(error)
  }
}

async function openZip(entry: FileEntry) {
  if (!(await unlocked(archive.value))) return
  const levels = path.value
  const openedBefore = opened.value
  loading.value = true
  const zip = await readArchive(entry)
  loading.value = false
  // Opening can take a while. Don't pull away what was opened or typed in the meantime.
  const isStillWanted = () => path.value === levels && opened.value === openedBefore
  if (zip && isStillWanted() && (await mayCloseEditor()) && isStillWanted()) await show([...levels, { folder: zip.root, archive: zip }])
}

/** Goes to where a search result is, and opens it. */
async function openResult({ entry, levels }: SearchResult) {
  if (!(await mayLeaveFor(levels))) return
  await show(levels)
  const found = entries.value.find((item) => item.name === entry.name)
  if (found) await open(found)
}

async function closeFile() {
  if (await mayCloseEditor()) opened.value = null
}

async function askPassword(
  name: string,
  check: (password: string) => Promise<boolean>,
  wrong = t.value.wrongPassword,
): Promise<boolean> {
  const answer = await ask({
    title: t.value.hasPassword(name),
    confirm: t.value.unlock,
    input: {
      label: t.value.password,
      type: 'password',
      check: async (value) => {
        try {
          return (await check(value)) ? null : wrong
        } catch (error) {
          return explainError(error)
        }
      },
    },
  })
  return answer !== null
}

const unlocked = async (zip: ZipArchive | null) =>
  !zip?.locked || askPassword(zip.name, (password) => zip.unlock(password))

// --- Locations -----------------------------------------------------------

async function restoreLocations() {
  try {
    const saved = await loadFolders()
    const folders = saved.map(({ id, handle }) => diskLocation(id, handle))
    locations.value = [...folders, ...locations.value]
  } catch {
    // Private windows may block storage. The app works, but forgets its folders.
  }
}

const diskLocation = (id: string, handle: FileSystemDirectoryHandle): Location => ({
  id,
  name: handle.name || t.value.drive,
  folder: new DiskFolder(handle),
  onDisk: true,
})

async function addDiskFolder(): Promise<Location | null> {
  let handle: FileSystemDirectoryHandle
  try {
    handle = await window.showDirectoryPicker!({ id: 'web-files', mode: 'read' })
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      problem(t.value.cantAddFolder(explainError(error)))
    }
    return null
  }
  for (const location of locations.value) {
    if (location.folder instanceof DiskFolder && (await location.folder.handle.isSameEntry(handle))) {
      return location
    }
  }
  const location = diskLocation(crypto.randomUUID(), handle)
  locations.value = [...locations.value, location]
  await saveFolder({ id: location.id, handle }).catch(() => {})
  return location
}

async function removeLocation(location: Location) {
  const isCurrent = current.value === location
  if (isCurrent && !(await mayLeaveFor([]))) return
  const { undoes } = notice.value ?? {}
  const deleted = undoes?.place === location ? undoes.edits.filter((edit) => !edit.kept) : []
  const lost = [...(undownloaded.value.get(location)?.flatMap(({ file }) => editsOf(file)) ?? []), ...deleted]
  if (lost.length) {
    const arriving = unconfirmed.value.filter(({ edits }) => edits.some((edit) => lost.includes(edit)))
    const isAllSent = lost.every((edit) => arriving.some(({ edits }) => edits.includes(edit)))
    const names = [...new Set(arriving.map(({ name }) => name))]
    const answer = await ask({
      title: t.value.closeTitle(location.name),
      body: isAllSent ? t.value.closeWhenDownloaded(names) : t.value.closeBody,
      confirm: t.value.closeConfirm,
      danger: true,
    })
    if (answer === null) return
  }
  locations.value = locations.value.filter((item) => item !== location)
  forgetUndo(location)
  await findUndownloaded()
  if (location.onDisk) await forgetFolder(location.id).catch(() => {})
  if (isCurrent) {
    current.value = null
    await show([])
  }
}

/** Opens picked or dropped items as working copies. A single item opens right away. */
async function openUploads(items: Entry[]) {
  if (!items.length || !(await mayLeaveFor([]))) return
  let location = locations.value.find((item) => item.id === UPLOADS)
  if (!location) {
    const folder = new MemoryFolder(() => t.value.openedFiles)
    location = {
      id: UPLOADS,
      get name() {
        return folder.name
      },
      folder,
      onDisk: false,
    }
    locations.value = [...locations.value, location]
  }
  const before = new Set(await location.folder.names())
  await copyEntries(items, location.folder)
  await goTo(location)
  const only = items.length === 1 && entries.value.find((entry) => !before.has(entry.name))
  if (only) await open(only)
}

async function openFolderCopy(files: File[]) {
  if (!files.length) return problem(t.value.emptyPick)
  const name = files[0]!.webkitRelativePath.split('/')[0]
  if (!name) {
    // Some browsers, mostly on phones, let you pick separate files instead of a folder.
    problem(t.value.noFolderPick)
    return openUploads(files.map((file) => fileEntry(file)))
  }
  const folder = folderFromFiles(name, files)
  const location = { id: crypto.randomUUID(), name, folder, onDisk: false }
  locations.value = [...locations.value, location]
  await goTo(location)
}

// --- Changing files ------------------------------------------------------

function markChanged(level: Level | null) {
  if (level?.archive) changedZips.value = new Set([...changedZips.value, level.archive])
}

async function runJob(
  label: string,
  /** A function when the name is only known afterwards, and null when something else tells the result. */
  done: string | ((placed: Placed[], newNames: string[]) => string) | null,
  action: (options: JobOptions) => Promise<Failure[]>,
  offer: Offer = {},
) {
  if (job.value) return
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const placed: Placed[] = []
  const newNames: string[] = []
  const withNote = (text: string) => [text, namesNote(newNames), offer.note?.()].filter(Boolean).join(' ')
  job.value = { label, progress: { name: '', files: 0 }, cancel }
  notice.value = null
  try {
    const failures = await action({
      signal: controller.signal,
      onProgress: (progress) => (job.value = { label, progress, cancel }),
      onDone: (item) => placed.push(item),
      onNewName: (path) => newNames.push(path),
    })
    if (failures.length) {
      const text = withNote(offer.problem?.() ?? t.value.someFailed)
      const [action, otherAction] = [offer.failed?.(failures), offer.undo?.()]
      notice.value = { kind: 'problem', text, failures, action, otherAction }
    } else if (done) {
      const text = typeof done === 'string' ? done : done(placed, newNames)
      notice.value = { kind: 'done', text, action: offer.undo?.() }
    }
  } catch (error) {
    const text = withNote(controller.signal.aborted ? t.value.stopped : explainError(error))
    notice.value = { kind: 'problem', text, failures: leftBehind(error), otherAction: offer.undo?.() }
  } finally {
    await findUndownloaded()
    job.value = null
    if (offer.undo?.()) notice.value = { ...notice.value!, undoes: offer.undoes }
    const result = notice.value
    await refresh()
    // Without access the list fails too, but what happened to the job matters more.
    if (result?.kind === 'problem' && notice.value?.kind === 'problem') notice.value = result
  }
}

async function canChange(folder: Folder | null): Promise<boolean> {
  if (!folder) return false
  try {
    if (await folder.allowChanges()) return true
    problem(t.value.allowChanges(folder.name))
  } catch (error) {
    problem(explainError(error))
  }
  return false
}

const count = (items: Entry[]) => (items.length === 1 ? items[0]!.name : t.value.items(items.length))

const namesNote = (names: string[]) => (names.length ? t.value.namesChanged(names.length, names[0]!) : '')

/** Adds the new name of a single item, or how many names changed. */
const withNewNames = (text: string) => (placed: Placed[], names: string[]) => {
  const isSingle = placed.length === 1 && names.length === 1 && names[0] === placed[0]!.to
  const note = isSingle ? t.value.gotName(names[0]!) : namesNote(names)
  return note ? `${text} ${note}` : text
}

async function createFolder() {
  const folder = here.value
  if (!folder) return
  const taken = folder.nameSet(await folder.names())
  const name = await ask({
    title: t.value.newFolder,
    confirm: t.value.createFolder,
    input: {
      label: t.value.name,
      check: (value) => taken.problem(value),
    },
  })
  if (name === null || !(await canChange(folder))) return
  const level = container.value
  await runJob(t.value.creatingFolder, t.value.created(name), async () => {
    await folder.createFolder(name)
    markChanged(level)
    return []
  })
}

async function addEntries(added: Entry[]) {
  const folder = here.value
  if (!folder || !added.length || !(await canChange(folder))) return
  const level = container.value
  await runJob(t.value.addingFiles, withNewNames(t.value.added(count(added))), (options) => {
    markChanged(level)
    return copyEntries(added, folder, options)
  })
}

async function rename(entry: Entry) {
  const folder = here.value
  if (!folder || !(await mayCloseEditor())) return
  opened.value = null
  const taken = folder.nameSet((await folder.names()).filter((name) => name !== entry.name))
  const name = await ask({
    title: t.value.renameTitle(entry.name),
    confirm: t.value.rename,
    input: {
      label: t.value.newName,
      value: entry.name,
      check: (value) => taken.problem(value),
    },
  })
  if (name === null || name === entry.name) return
  if (!(await unlocked(archive.value)) || !(await canChange(folder))) return
  const level = container.value
  await runJob(t.value.renaming, t.value.renamed(name), (options) => {
    markChanged(level)
    return track(folder, level, 'moved', () => renameEntry(entry, name, folder, options))
  })
}

/**
 * Moves items to a folder for deleted files, so this can be undone. Deletes for good when
 * asked to, or when the items are already in that folder.
 */
async function remove(
  chosen: Entry[],
  forGood = false,
  folder = here.value,
  level = container.value,
) {
  if (!folder || !chosen.length || !(await mayCloseEditor())) return
  const onDisk = folder instanceof DiskFolder
  const isTrash = ({ name }: Entry) => onDisk && folder.handle === folder.root && name === TRASH
  const others = chosen.filter((item) => !isTrash(item))
  const permanent = onDisk && (forGood || inTrash.value || !others.length)
  // Select all includes the earlier deleted files. Those stay, so everything can still come back.
  const items = permanent ? chosen : others
  if (permanent) {
    const answer = await ask({
      title: t.value.deleteTitle(count(items)),
      body: others.length ? t.value.deleteFromDisk : t.value.emptyTrash,
      list: items.length > 1 ? items.slice(0, SHOWN_NAMES).map(({ name }) => ({ name, text: '' })) : [],
      more: items.length - SHOWN_NAMES,
      confirm: t.value.deleteForGood,
      danger: true,
    })
    if (answer === null) return
  }
  if (!(await canChange(folder))) return
  if (folder === here.value && items.some((item) => item.name === opened.value?.name)) {
    opened.value = null
  }

  if (permanent) {
    await runJob(t.value.deleting, t.value.deleted(count(items)), (options) =>
      deleteEntries(items, folder, options),
    )
    return
  }

  /**
   * Only what could not be deleted, even when something else is open or selected by then. A file
   * that another program just changed is left out, because its new contents exist nowhere else.
   */
  const offerRest = (failures: Failure[]) => {
    const changed = new Set(failures.flatMap((failure) => (failure.changed ? [failure.item] : [])))
    if (failures.every(({ item }) => changed.has(item))) return
    const removeRest = async () => {
      const names = new Set(await folder.names())
      const rest = items.filter(({ name }) => names.has(name) && !changed.has(name))
      await remove(rest, true, folder, level)
    }
    // For example when there is no room for a copy.
    return { label: t.value.deleteForGood, run: removeRest }
  }
  const trash = onDisk ? new DiskTrash(folder.root) : new MemoryTrash()
  const edits = onDisk ? [] : await editsIn(items)
  // An Undo that fails, such as on a full disk, can be tried again for the rest.
  const offerUndo: Offer = {
    undoes: { place: level?.archive ?? current.value, edits },
    undo: () => (trash.canRestore ? { label: t.value.undo, run: undo } : undefined),
    note: () => (onDisk && trash.canRestore ? t.value.restInTrash(TRASH) : undefined),
  }
  const undo = () => {
    const restore = (options: JobOptions) => trash.restore(folder, options)
    return runJob(t.value.restoring, withNewNames(t.value.restored(count(items))), restore, offerUndo)
  }
  await runJob(
    t.value.deleting,
    onDisk ? t.value.movedToTrash(count(items), TRASH) : t.value.deleted(count(items)),
    (options) => {
      markChanged(level)
      return trash.take(items, folder, options)
    },
    { ...offerUndo, failed: onDisk ? offerRest : undefined },
  )
}

/** Edits that are copied to a folder on this PC are safe there. */
async function copyToKeep(items: Entry[], target: Folder, options: JobOptions) {
  const failures = await copyEntries(items, target, options)
  if (target instanceof DiskFolder && !current.value?.onDisk && !failures.length) {
    for (const edit of await editsIn(items)) edit.kept = true
  }
  return failures
}

/** Removes the empty files that an interrupted copy left in the open folder. */
async function removeIncomplete() {
  const folder = here.value
  const found = incomplete.value
  if (!(folder instanceof DiskFolder) || !found.length) return
  const answer = await ask({
    title: t.value.removeIncompleteTitle,
    body: t.value.removeIncompleteBody(TRASH),
    list: found.slice(0, SHOWN_NAMES).map(({ name }) => ({ name, text: '' })),
    more: found.length - SHOWN_NAMES,
    confirm: t.value.removeIncomplete,
    danger: true,
  })
  if (answer === null || !(await canChange(folder))) return
  if (found.some(({ name }) => name === opened.value?.name)) {
    if (!(await mayCloseEditor())) return
    opened.value = null
  }
  await runJob(t.value.deleting, t.value.incompleteRemoved, () => removeLeftovers(folder, found))
}

/** `level` is the zip or location that `target` belongs to. */
async function transfer(action: 'copy' | 'move', items: Entry[], target: Folder, level: Level) {
  const source = here.value
  if (!source || !(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  if (archive.value && target instanceof DiskFolder && !(await acceptsRisks(items))) return
  if (!(await canChange(target)) || (action === 'move' && !(await canChange(source)))) return
  opened.value = null
  // What comes out of an archive, or leaves this PC, has no original outside this tab.
  const mark = archive.value || source instanceof DiskFolder ? 'edited' : 'moved'
  if (action === 'move') {
    await runJob(t.value.moving, withNewNames(t.value.moved(count(items), target.name)), (options) => {
      markChanged(level)
      return track(target, level, mark, () => moveEntries(items, source, target, options))
    })
  } else {
    await runJob(t.value.copying, withNewNames(t.value.copied(count(items), target.name)), (options) => {
      markChanged(level)
      const copy = () => (level.archive ? copyEntries(items, target, options) : copyToKeep(items, target, options))
      // A copy from this PC is like adding a file: the original stays where it was.
      return source instanceof DiskFolder && !archive.value ? copy() : track(target, level, mark, copy)
    })
  }
}

const SHOWN_NAMES = 8

/** Warns before suspicious files are put on this PC. */
async function acceptsRisks(items: Entry[]): Promise<boolean> {
  const findings = await findRisks(items, true).catch(() => [])
  if (!findings.length) return true
  const shown = findings.slice(0, SHOWN_NAMES)
  const answer = await ask({
    title: t.value.risksTitle(findings.length),
    body: t.value.risksBody,
    list: shown.map(({ path, risk }) => ({ name: path, text: t.value.risks[risk.reason](risk.actual) })),
    more: findings.length - shown.length,
    confirm: t.value.continueAnyway,
    danger: true,
  })
  return answer !== null
}

/** Unpacks an archive into a new folder named after it. */
async function extract(entry: FileEntry | null, target: Folder, level: Level) {
  if (!(await unlocked(archive.value))) return
  const zip = entry ? await readArchive(entry) : archive.value
  if (!zip || !(await unlocked(zip)) || !(await acceptsRisks(await zip.root.list())) || !(await canChange(target))) return
  const folderName = zip.baseName || t.value.extractedFolder
  const extracted = ([folder]: Placed[], names: string[]) => {
    const name = folder?.to ?? folderName
    // The new name of the folder itself is in the text already.
    return [t.value.extracted(name), namesNote(names.filter((path) => path !== name))].filter(Boolean).join(' ')
  }
  await runJob(t.value.extracting, extracted, (options) => {
    markChanged(level)
    const folder: Entry = { kind: 'directory', name: folderName, open: async () => zip.root }
    return track(target, level, 'edited', () => copyEntries([folder], target, options))
  })
}

/** Writes a new or changed zip. In memory it may not depend on its sources, so build it first. */
const putZip = async (
  folder: Folder,
  name: string,
  zip: FileEntry,
  signal?: AbortSignal,
  write: 'put' | 'createFile' = 'put',
) =>
  folder[write](name, folder instanceof MemoryFolder ? fileEntry(await zip.read(signal)) : zip, signal)

async function createZip(items: Entry[]) {
  const folder = here.value
  if (!folder || !items.length || !(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  const taken = folder.nameSet(await folder.names())
  const only = items.length === 1 ? items[0]!.name.replace(/\.\w+$/, '') : folder.name.replace(/\.zip$/i, '')
  const withEnding = (name: string) => (/\.zip$/i.test(name) ? name : `${name}.zip`)
  const answer = await ask({
    title: t.value.createZip,
    confirm: t.value.createZip,
    input: {
      label: t.value.name,
      value: folder.nameSet(await folder.names()).claim(`${only}.zip`),
      check: (value) =>
        nameProblem(value) ?? taken.problem(withEnding(value)),
    },
  })
  if (answer === null || !(await canChange(folder))) return
  let name = withEnding(answer)
  const level = container.value
  const skipped: Failure[] = []
  const action = async ({ signal, onProgress }: JobOptions) => {
    onProgress?.({ name, files: 0 })
    const zip = zipFile(name, items, undefined, { onUnnamed: skipUnnamed(skipped) })
    const make = () => makeNew(name, taken, (free) => putZip(folder, free, zip, signal, 'createFile'))
    name = await track(folder, level, 'edited', make)
    markChanged(level)
    return skipped
  }
  const problem = () => (skipped.length ? t.value.created(name) : undefined)
  await runJob(t.value.creatingZip, () => t.value.created(name), action, { problem })
}

const skipUnnamed = (skipped: Failure[]) => (path: string, count: number) =>
  // A zip is sometimes built again, for example under another name.
  skipped.some(({ name }) => name === path) || skipped.push({ name: path, reason: t.value.unnamedItems(count) })

const withPdfEnding = (name: string) => (/\.pdf$/i.test(name) ? name : `${name}.pdf`)

/** Returns why a new PDF can't have this name here, or null when it can. */
const newPdfProblem = (name: string, taken: NameSet) =>
  nameProblem(name) ?? taken.problem(withPdfEnding(name))

/** Puts a new PDF in the open folder. */
async function addPdf(typed: string, make: (name: string, options: JobOptions) => Promise<File>) {
  const folder = here.value
  if (!folder || !(await canChange(folder))) return
  let name = withPdfEnding(typed)
  const level = container.value
  const inWorkingCopy = isWorkingCopy()
  await runJob(t.value.creatingPdf, () => t.value.created(name), async (options) => {
    try {
      const made = fileEntry(await make(name, options))
      const pdf = inWorkingCopy ? asEdited(made) : made
      const taken = folder.nameSet(await folder.names())
      name = await makeNew(name, taken, (free) => folder.createFile(free, pdf, options.signal))
    } catch (error) {
      if (error instanceof PdfError && error.file) return [{ name: error.file, reason: explainError(error) }]
      throw error
    }
    markChanged(level)
    return []
  })
}

/** Asks whether to go on without the pages of a damaged PDF that can't be read. */
async function acceptsMissing({ name, readable, total }: MissingPages) {
  const answer = await ask({
    title: t.value.missingPagesTitle(name),
    body: t.value.missingPagesBody(readable, total),
    confirm: t.value.continueAnyway,
    danger: true,
  })
  return answer !== null
}

/** Makes one PDF from PDFs and images, in this order. */
async function combinePdfs(items: FileEntry[], name: string) {
  if (!(await mayCloseEditor()) || !(await unlocked(archive.value))) return
  await addPdf(name, (fullName, options) => combine(items, fullName, { ...options, acceptsMissing }))
}

/** Asks for a name, and saves a PDF made from the open file next to it. */
async function savePdfCopy(suggestion: string, make: (name: string) => Promise<File>) {
  const folder = here.value
  if (!folder) return
  const taken = folder.nameSet(await folder.names())
  const name = await ask({
    title: t.value.extractPages,
    confirm: t.value.save,
    input: {
      label: t.value.name,
      value: folder.nameSet(await folder.names()).claim(suggestion),
      check: (value) => newPdfProblem(value, taken),
    },
  })
  if (name !== null) await addPdf(name, make)
}

/** Saved versions that the editor already shows. */
const justSaved = new WeakSet<FileEntry>()
/** True once for each saved version, when it takes the place of the old one. */
const isJustSaved = (entry: FileEntry) => justSaved.delete(entry)

/**
 * Asks what to do when another program changed the open file. Returns null when cancelled, and
 * otherwise the version that may be replaced.
 */
async function mayOverwrite(folder: DiskFolder, entry: FileEntry) {
  let known: string | null = versionShown(entry)
  for (;;) {
    const version = await folder.versionOf(entry.name)
    if (version === null || version === known) return { version, asCopy: false }
    const answer = await ask({
      title: t.value.changedTitle(entry.name),
      body: t.value.changedBody,
      confirm: t.value.overwrite,
      alternative: { label: t.value.saveAsCopy, value: 'copy' },
      danger: true,
    })
    if (answer === null) return null
    if (answer === 'copy') return { version, asCopy: true }
    // It can change once more while the question is open.
    known = version
  }
}

/** Checks once more right before the new contents take the place of the old. */
const unlessChanged = (contents: FileEntry, folder: DiskFolder, name: string, version: string): FileEntry => ({
  ...contents,
  writeTo: async (target, signal) => {
    await contents.writeTo(target, signal)
    const now = await folder.versionOf(name)
    if (now !== null && now !== version) throw new ChangedError()
  },
})

/** Saves the open file on disk. Returns the name it got, or null when cancelled. */
async function saveOnDisk(folder: DiskFolder, entry: FileEntry, file: File): Promise<string | null> {
  const choice = await mayOverwrite(folder, entry)
  if (!choice) return null
  const { version, asCopy } = choice
  const contents = fileEntry(file)
  let name = entry.name
  if (asCopy) {
    const taken = folder.nameSet(await folder.names())
    name = await makeNew(name, taken, (free) => folder.createFile(free, contents))
  } else if (version === null) await folder.put(name, contents)
  else await folder.put(name, unlessChanged(contents, folder, name, version))
  const written = await folder.versionOf(name).catch(() => null)
  // With another size, another program was there right after, so ask again next time.
  const isOurs = written?.startsWith(`${file.size} `)
  shownVersion.value = { entry, version: isOurs ? written! : '' }
  return name
}

async function saveFile(file: File) {
  const folder = here.value
  const entry = opened.value
  let name = entry?.name
  const level = container.value
  const saving = isWorkingCopy() ? asEdited(fileEntry(file)) : fileEntry(file)
  if (!folder || !entry || !name || !(await canChange(folder))) return false
  try {
    if (folder instanceof DiskFolder) {
      const savedName = await saveOnDisk(folder, entry, file)
      if (savedName === null) return false
      name = savedName
    } else await folder.put(name, saving)
  } catch (error) {
    problem(t.value.cantSave(name, explainError(error)))
    return false
  }
  if (opened.value === entry) editorChanged.value = false
  markChanged(level)
  await findUndownloaded()
  notice.value = { kind: 'done', text: t.value.saved(name) }
  await refresh()
  // Point at the saved version, so a download or copy doesn't use the old contents.
  // Something else may be open by now.
  if (here.value !== folder || opened.value !== entry) return true
  const saved = entries.value.find((item) => item.name === name)
  if (saved?.kind === 'file') {
    justSaved.add(saved)
    if (shownVersion.value?.entry === entry) shownVersion.value = { ...shownVersion.value, entry: saved }
    opened.value = saved
  }
  return true
}

/** The zip on this PC, that the other files in it are read from, is not the one that was opened. */
const isSourceGone = (error: unknown) =>
  !(error instanceof DOMException) || ['NotReadableError', 'NotFoundError'].includes(error.name)

/** Writes the edits back into the zip file itself, in the folder that holds it. */
async function saveZip() {
  const zip = archive.value
  if (!zip || !(await mayCloseEditor()) || !(await unlocked(zip))) return
  const before = path.value
  const index = before.findIndex((level) => level.archive === zip)
  const parent = before[index - 1]!.folder
  if (!(await canChange(parent))) return
  const outer = before.slice(0, index).findLast((level) => level.archive) ?? null
  const inside = before.slice(index + 1).map((level) => level.folder.name)
  const isUpload = !outer && !current.value?.onDisk

  // Other archives can't be written, so those become a new zip next to the original.
  let name = zip.isZip ? zip.name : `${zip.baseName}.zip`
  const version = zip.isZip && parent instanceof DiskFolder ? zipVersions.get(zip) : undefined
  const outdated = [{ name, reason: t.value.zipOutdated }]

  const done = isUpload ? null : () => t.value.saved(name)
  await runJob(t.value.savingZip, done, async ({ signal }) => {
    // The save dialog shows the name, so it has to be known before that.
    if (isUpload && !zip.isZip) name = parent.nameSet(await parent.names()).claim(name)
    const zipped = await zip.toFile(name)
    let contents: File | null = null
    try {
      if (!current.value?.onDisk) contents = await zipped.read(signal)
    } catch (error) {
      if (signal?.aborted || !isSourceGone(error)) throw error
      return [{ name, reason: t.value.zipSourceGone }]
    }
    const chosen = isUpload && contents ? await chooseFor(new File([contents], name), signal, zip) : null
    if (chosen?.place === 'cancelled') return []
    const file = contents ? fileEntry(contents) : zipped
    const write = async () => {
      if (version !== undefined && parent instanceof DiskFolder) {
        const now = await parent.versionOf(name)
        if (now !== null && now !== version) throw new ChangedError()
        return parent.put(name, unlessChanged(file, parent, name, version), signal)
      }
      if (zip.isZip) return putZip(parent, name, file, signal)
      const taken = parent.nameSet(await parent.names())
      name = await makeNew(name, taken, (free) => putZip(parent, free, file, signal, 'createFile'))
    }
    try {
      await (isUpload ? markNew(parent, 'edited', write) : write())
    } catch (error) {
      if (error instanceof ChangedError && version !== undefined) return outdated
      throw error
    }
    changedZips.value = without(changedZips.value, zip)
    markChanged(outer)

    // The old contents point at the replaced file, so continue in the new one.
    const saved = (await parent.list()).find((item) => item.name === name) as FileEntry
    const written = await saved.read()
    const fresh = await openArchive(written, name)
    fresh.unlockLike(zip)
    if (saved.version) zipVersions.set(fresh, versionOf(written))
    const levels: Level[] = [...before.slice(0, index), { folder: fresh.root, archive: fresh }]
    for (const depth of inside.keys()) {
      levels.push({ folder: fresh.root.descend(inside.slice(0, depth + 1)) })
    }
    if (path.value === before) await show(levels)
    if (chosen) await deliver(chosen.file, chosen.place, editsOf(saved), name, signal)
    return []
  })
}

/** Saves items on this PC, outside the app. Several items become one zip. */
async function downloadItems(items: Entry[]) {
  if (!items.length || !(await unlocked(archive.value))) return
  if (archive.value && !(await acceptsRisks(items))) return
  const zipName = items.length === 1 ? items[0]!.name : here.value?.name.replace(/\.zip$/i, '')
  await sendItems(items, zipName ?? t.value.downloadName)
}

/** Downloads every edited file in this working copy, and nothing else. */
async function downloadEdited() {
  const found = editedIn(current.value)
  const [only, ...others] = found
  if (only && !others.length) return sendItems([only.file], only.file.name)
  // Keeps the folders, because two files can have the same name.
  const folder = new MemoryFolder('')
  for (const { file, path } of found) folder.add(path, file)
  await sendItems(await folder.list(), current.value?.name ?? t.value.downloadName)
}

/** `isRest`: leaves out the files that can't be read, and says which ones. */
async function sendItems(items: Entry[], baseName: string, isRest = false) {
  const only = items.length === 1 ? items[0]! : null
  const zipName = `${baseName}.zip`
  const skipped: Failure[] = []
  const onFile = isRest ? (error: SourceError) => skipped.push(...leftBehind(error)!) : undefined
  const skipping = { onFile, onUnnamed: skipUnnamed(skipped) }
  let isSent = false

  const send = async ({ signal }: JobOptions) => {
    const [name, contents] =
      only?.kind === 'file'
        ? [only.name, await readable(only, only.name, signal)]
        : [zipName, await zipFile(zipName, items, undefined, skipping).read(signal)]
    const isSkipped = ({ file, path }: FoundFile) => skipped.some((item) => item.name === [...path, file.name].join('/'))
    const included = (await filesIn(items)).filter((found) => !isSkipped(found))
    if (skipped.length && !included.length) return skipped
    const edits = current.value?.onDisk ? [] : included.flatMap(({ file }) => editsOf(file))
    const prepared = new File([contents], name, { type: 'application/octet-stream' })
    const { file, place } = await chooseFor(prepared, signal)
    if (place === 'cancelled') return []
    isSent = await deliver(file, place, edits, count(items), signal)
    return isSent ? skipped : []
  }
  const action = (options: JobOptions) =>
    send(options).catch((error: unknown) => {
      if (error instanceof SourceError) return leftBehind(error)!
      throw error
    })
  const others = { label: t.value.downloadOthers, run: () => sendItems(items, baseName, true) }
  await runJob(t.value.preparingDownload, null, action, {
    problem: () => (isSent ? t.value.downloadedRest : undefined),
    failed: () => (only?.kind === 'file' || isRest || isSent ? undefined : others),
  })
}

export const useFiles = () => ({
  locations, current, path, entries, loading, selected, opened, openedIsOutdated, showsContents, job, notice, editorChanged,
  here, archive, archiveChanged, container, selection, unsaved, supportsDisk, inTrash, archiveRisks, incomplete, unnamed, downloadsToCheck, editedIn, editedHere,
  refresh, goTo, goUp, open, openResult, closeFile, mayCloseEditor,
  restoreLocations, addDiskFolder, removeLocation, openUploads, openFolderCopy,
  createFolder, addEntries, rename, remove, removeIncomplete, transfer, extract, createZip, combinePdfs, newPdfProblem, savePdfCopy, saveFile, isJustSaved, saveZip, downloadItems, downloadEdited, confirmDownloads, denyDownloads,
})
