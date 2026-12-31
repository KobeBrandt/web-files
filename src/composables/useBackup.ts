import { watch } from 'vue'
import { t } from '@/i18n'
import {
  type Backup,
  backupChoice,
  type BackupProblem,
  Backups,
  chooseBackup,
  clearBackups,
  entryOf,
  MAX_DAYS,
  SecretError,
  supportsBackup,
  type Unsaved,
} from '@/lib/backup'
import { filesIn, hasSecret, isEdited, type TrackedFile } from '@/lib/edits'
import { holdFile } from '@/lib/hold'
import { formatDate, splitName } from '@/lib/names'
import { explainError, type Failure } from '@/lib/operations'
import { clearStorage } from '@/lib/storage'
import type { ZipArchive } from '@/lib/zip'
import { useDialogs } from './useDialogs'
import { useFiles } from './useFiles'

const MAX_ZIP_SIZE = 200 * 1024 * 1024
const SHOWN_NAMES = 20
const PERMISSIONS_HELP = 'https://github.com/KobeBrandt/web-files/wiki/Backups-and-Clear-Everything'

const { ask } = useDialogs()
const { undownloaded, changedZips, opened, editorChanged, notice, job, supportsDisk, bringBack, closeAll } = useFiles()

const backups = new Backups()

let last: Promise<unknown> = Promise.resolve()
/** One at a time, so a file is never written and removed at the same moment. */
function inTurn<T>(action: () => Promise<T>): Promise<T> {
  const turn = last.then(action)
  last = turn.catch(() => {})
  return turn
}

/** Waits for the message of what the person did, because that takes the place of an earlier one. */
async function jobDone() {
  if (job.value) {
    await new Promise<void>((resolve) => {
      const stop = watch(job, (running) => {
        if (running) return
        stop()
        resolve()
      })
    })
  }
  await new Promise((resolve) => setTimeout(resolve))
}

const editedFiles = () => [...undownloaded.value.values()].flat().map(({ file }) => file).filter(isEdited)

/** Whether a zip of this has contents that were behind a password, but are not any more. */
async function isSecret(zip: ZipArchive): Promise<boolean> {
  // The backup is a zip, and that always shows the names.
  if (zip.hasPassword) return zip.hidesNames
  return zip.isSecret || hasSecret(await zip.root.list())
}

async function unsavedZip(zip: ZipArchive): Promise<Unsaved> {
  const found = await filesIn(await zip.root.list())
  const size = found.reduce((total, { file }) => total + (file.size ?? 0), 0)
  const name = zip.isZip ? zip.name : `${splitName(zip.name).base}.zip`
  // With the password of the zip itself, so what is in it stays closed here too.
  const read = async () => {
    const file = await (await zip.toFile(name)).read()
    // It can change while it is read.
    if (await isSecret(zip)) throw new SecretError()
    return file
  }
  const refused = (await isSecret(zip)) ? 'secret' : size > MAX_ZIP_SIZE ? 'large' : undefined
  return {
    key: zip,
    name,
    version: found.flatMap(({ file, path }) => [[...path, file.name].join('/'), file.read]),
    refused,
    read,
  }
}

async function findUnsaved(): Promise<Unsaved[]> {
  // Copies share the mark and the contents, so one of them is enough.
  const edited = editedFiles()
  const files = new Map(edited.map((file) => [file.edited!, file]))
  const secrets = new Set(edited.filter(({ secret }) => secret).map((file) => file.edited))
  const zips = await Promise.all([...changedZips.value].map(unsavedZip))
  const loose = [...files].map(([key, file]): Unsaved => ({
    key,
    name: file.name,
    version: [file.name],
    refused: secrets.has(key) ? 'secret' : undefined,
    read: () => file.read(),
  }))
  return [...loose, ...zips]
}

async function askChoice() {
  const answer = await ask({
    title: t.value.backupTitle,
    body: t.value.backupBody(MAX_DAYS),
    confirm: t.value.backupYes,
    cancel: t.value.backupNo,
  })
  chooseBackup(answer === null ? 'no' : 'yes')
}

/** Next to what the app was telling, because that can have the Undo button. */
function tell(problems: BackupProblem[]) {
  const texts = { full: t.value.backupFull, large: t.value.backupLarge, failed: t.value.backupFailed }
  // Unpacking can give very many of them at once.
  const [secret, ...otherSecrets] = problems.filter(({ reason }) => reason === 'secret')
  const others = problems.flatMap(({ name, reason }) => (reason === 'secret' ? [] : texts[reason](name)))
  const text = [...others, ...(secret ? [t.value.backupSecret(secret.name, otherSecrets.length)] : [])].join(' ')
  const before = notice.value ?? { kind: 'problem' as const, text: '' }
  if (text) notice.value = { ...before, text: `${before.text} ${text}`.trim() }
}

async function keep() {
  if (backupChoice() === 'no') return
  const unsaved = await findUnsaved()
  if (unsaved.some(({ refused }) => refused !== 'secret') && backupChoice() === null) await askChoice()
  tell(await backups.keep(unsaved))
}

async function offer(left: Backup[]) {
  const answer = await ask({
    title: t.value.bringBackTitle(left.length),
    body: t.value.bringBackBody(MAX_DAYS),
    list: left.slice(0, SHOWN_NAMES).map(({ name, time }) => ({ name, text: formatDate(new Date(time)) })),
    more: left.length - SHOWN_NAMES,
    confirm: t.value.bringBack,
    cancel: t.value.notNow,
    alternative: { label: t.value.delete, value: 'delete', danger: true },
  })
  if (answer === 'delete') await inTurn(() => backups.forget(left))
  else if (answer !== null) await inTurn(() => putBack(left))
}

async function putBack(left: Backup[]) {
  const ready: { backup: Backup; entry: TrackedFile }[] = []
  const failures: Failure[] = []
  for (const backup of left) {
    try {
      // The backup goes away after downloading, and the file has to work after that.
      ready.push({ backup, entry: entryOf(backup, await holdFile(backup.file)) })
    } catch (error) {
      failures.push({ name: backup.name, reason: explainError(error) })
    }
  }
  await bringBack(ready.map(({ entry }) => entry))
  // Someone can keep typing in another file instead. The rest is offered again later.
  const marks = new Set(editedFiles().map(({ edited }) => edited))
  for (const { backup, entry } of ready) {
    if (marks.has(entry.edited)) backups.adopt(entry.edited!, backup, [entry.name])
  }
  if (failures.length) notice.value = { kind: 'problem', text: t.value.someFailed, failures }
}

async function start() {
  if (!(await supportsBackup())) return
  // At once, because the answer of the browser can take longer than the first save.
  watch([undownloaded, changedZips], () => jobDone().then(() => inTurn(keep)).catch(() => {}), { immediate: true })
  const offerAndTell = (left: Backup[]) =>
    offer(left).catch((error: unknown) => {
      notice.value = { kind: 'problem', text: `${t.value.someFailed} ${explainError(error)}` }
    })
  // Without a question there is nothing to tell when the browser breaks its own storage.
  await backups.findLeft(offerAndTell).catch(() => {})
}

const forgetAll = () => inTurn(() => backups.forgetAll()).catch(() => {})

async function clearEverything() {
  const names = [...editedFiles(), ...changedZips.value, ...(editorChanged.value && opened.value ? [opened.value] : [])]
    .map(({ name }) => name)
  const lost = [...new Set(names)]
  const answer = await ask({
    title: t.value.clearTitle,
    body: lost.length ? t.value.clearBodyUnsaved : t.value.clearBody,
    list: lost.slice(0, SHOWN_NAMES).map((name) => ({ name, text: '' })),
    more: lost.length - SHOWN_NAMES,
    confirm: t.value.clearEverything,
    danger: true,
  })
  if (answer === null) return
  try {
    await closeAll()
    await inTurn(() => clearBackups(clearStorage))
    const help = { label: t.value.browserPermissions, run: () => void window.open(PERMISSIONS_HELP, '_blank', 'noopener') }
    notice.value = { kind: 'done', text: t.value.cleared, action: supportsDisk ? help : undefined }
  } catch (error) {
    notice.value = { kind: 'problem', text: t.value.cantClear(explainError(error)) }
  }
}

export const useBackup = () => ({ start, forgetAll, clearEverything })
