<script setup lang="ts">
import {
  Archive, ChevronRight, Copy, Download, FilePlus, Files, FolderInput, FolderPlus, LayoutGrid, List,
  PackagePlus, Pencil, RefreshCw, Save, Trash2, TriangleAlert, X,
} from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import CombineDialog from '@/components/CombineDialog.vue'
import DestinationDialog from '@/components/DestinationDialog.vue'
import FileList from '@/components/FileList.vue'
import FilePane from '@/components/FilePane.vue'
import FilePicker from '@/components/FilePicker.vue'
import LocationList from '@/components/LocationList.vue'
import QuestionDialog from '@/components/QuestionDialog.vue'
import SearchResults from '@/components/SearchResults.vue'
import { useFiles, type Level } from '@/composables/useFiles'
import { t } from '@/i18n'
import { isArchive } from '@/lib/archives'
import { droppedEntries } from '@/lib/drop'
import { fileEntry, type Entry, type FileEntry, type Folder } from '@/lib/folders'
import { explainError } from '@/lib/operations'
import { fitsInPdf, isPdf } from '@/lib/pdf'
import { TRASH } from '@/lib/trash'

const files = useFiles()
const { current, path, here, archive, archiveChanged, selection, selected, opened, job, notice, unsaved, inTrash, archiveRisks, incomplete, unnamed, downloadsToCheck } = files

const search = ref('')
const below = ref(false)
const GRID_KEY = 'web-files-grid'
const grid = ref(readGrid())

function readGrid() {
  try {
    return localStorage.getItem(GRID_KEY) === 'true'
  } catch {
    return false
  }
}

function showGrid(value: boolean) {
  grid.value = value
  try {
    localStorage.setItem(GRID_KEY, String(value))
  } catch {
    // Private windows may block storage.
  }
}

type Destination =
  | { action: 'copy' | 'move'; items: Entry[] }
  | { action: 'extract'; zip: FileEntry | null }
const destination = shallowRef<Destination | null>(null)

const LABELS = { copy: 'copyHere', move: 'moveHere', extract: 'extractHere' } as const
const TITLES = { copy: 'copyTo', move: 'moveTo', extract: 'extractTo' } as const

const selectedZip = computed(() => {
  const [entry, ...others] = selection.value
  return entry?.kind === 'file' && !others.length && isArchive(entry) ? entry : null
})
/** What can become one PDF: several PDFs and images, or a single image. */
const pdfSources = computed(() => {
  const items = selection.value.filter((entry) => entry.kind === 'file' && fitsInPdf(entry.name)) as FileEntry[]
  const isUseful = items.length > 1 || (items.length === 1 && !isPdf(items[0]!.name))
  return isUseful && items.length === selection.value.length ? items : null
})
const pdfLabel = computed(() =>
  pdfSources.value?.some(({ name }) => isPdf(name)) ? t.value.combinePdfs : t.value.createPdf,
)
const combining = shallowRef<{ items: FileEntry[]; title: string } | null>(null)
/** The zip sits directly in "Opened files", so saving also downloads the result. */
const zipIsUpload = computed(
  () => !current.value?.onDisk && path.value.filter((level) => level.archive).length === 1,
)
const saveLabel = computed(() => {
  if (!archive.value?.isZip) return t.value.saveAsZip
  return zipIsUpload.value ? t.value.saveAndDownloadZip : t.value.saveZip
})

watch(here, () => (search.value = ''))

watch(notice, (shown, _, onCleanup) => {
  // Problems stay until they are dismissed.
  if (shown?.kind !== 'done') return
  const timer = setTimeout(() => (notice.value = null), shown.action ? 12_000 : 5000)
  onCleanup(() => clearTimeout(timer))
})

function choose(target: Folder, level: Level) {
  const choice = destination.value
  if (choice?.action === 'extract') files.extract(choice.zip, target, level)
  else if (choice) files.transfer(choice.action, choice.items, target, level)
}

// --- Dropping files ------------------------------------------------------

type DropState = 'ready' | 'job' | 'dialog'
const dropping = ref<DropState | null>(null)
const dropMessage = useTemplateRef('dropMessage')

const dropState = (): DropState => {
  if (job.value) return 'job'
  return document.querySelector('dialog[open]') ? 'dialog' : 'ready'
}

// As a popover it also shows above an open dialog.
watch(dropMessage, (element) => element?.showPopover(), { flush: 'post' })

const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files')

function dragOver(event: DragEvent) {
  if (!hasFiles(event)) return
  event.preventDefault()
  dropping.value = dropState()
  if (dropping.value !== 'ready') event.dataTransfer!.dropEffect = 'none'
}

function dragLeave(event: DragEvent) {
  if (!event.relatedTarget) dropping.value = null
}

async function drop(event: DragEvent) {
  if (!hasFiles(event)) return
  event.preventDefault()
  dropping.value = null
  if (dropState() !== 'ready') return
  try {
    const dropped = await droppedEntries(event.dataTransfer!)
    if (here.value) await files.addEntries(dropped)
    else await files.openUploads(dropped)
  } catch (error) {
    notice.value = { kind: 'problem', text: explainError(error) }
  }
}

// --- Browser events ------------------------------------------------------

/** Shows new downloads when you come back to this tab. */
function comeBack() {
  if (current.value?.onDisk && !archive.value && !job.value) files.refresh()
}

function warnBeforeClosing(event: BeforeUnloadEvent) {
  if (unsaved.value || job.value) event.preventDefault()
}

onMounted(() => {
  files.restoreLocations()
  // On the window, because dialogs are outside the app element.
  window.addEventListener('dragover', dragOver)
  window.addEventListener('dragleave', dragLeave)
  window.addEventListener('drop', drop)
  window.addEventListener('focus', comeBack)
  window.addEventListener('beforeunload', warnBeforeClosing)
})
onBeforeUnmount(() => {
  window.removeEventListener('dragover', dragOver)
  window.removeEventListener('dragleave', dragLeave)
  window.removeEventListener('drop', drop)
  window.removeEventListener('focus', comeBack)
  window.removeEventListener('beforeunload', warnBeforeClosing)
})
</script>

<template>
  <div class="app" :class="{ 'with-pane': opened }">
    <LocationList :inert="!!job" />

    <main :inert="!!job">
      <template v-if="here">
        <nav class="path" :aria-label="t.path">
          <ol>
            <li v-for="(level, index) in path" :key="index">
              <ChevronRight v-if="index" aria-hidden="true" />
              <button
                type="button"
                :aria-current="index === path.length - 1 ? 'page' : undefined"
                @click="files.goUp(index)"
              >
                {{ index ? level.folder.name : current?.name }}
              </button>
            </li>
          </ol>
          <button type="button" class="icon-button" :title="t.refresh" :aria-label="t.refresh" @click="files.refresh">
            <RefreshCw aria-hidden="true" />
          </button>
        </nav>

        <div v-if="archive" class="zip">
          <span>{{ archiveChanged ? t.zipChanged : archive.isZip ? t.insideZip : t.insideArchive }}</span>
          <button type="button" class="button" @click="destination = { action: 'extract', zip: null }">
            <Archive aria-hidden="true" />{{ t.extractAll }}
          </button>
          <button type="button" class="button primary" :disabled="!archiveChanged && archive.isZip" @click="files.saveZip">
            <Save aria-hidden="true" />{{ saveLabel }}
          </button>
        </div>
        <div v-else-if="files.editedIn(current).length" class="zip">
          <span>{{ t.onlyInTab(files.editedIn(current).length) }}</span>
          <button type="button" class="button primary" @click="files.downloadEdited">
            <Download aria-hidden="true" />{{ t.downloadEdited }}
          </button>
        </div>
        <p v-else-if="!current?.onDisk" class="zip">
          {{ t.workingCopyHelp }}
        </p>
        <p v-else-if="inTrash" class="zip">{{ t.inTrash }}</p>
        <p v-else class="zip">{{ t.onDiskHelp(TRASH) }}</p>

        <div v-if="archive && archiveRisks.length" class="risks">
          <TriangleAlert aria-hidden="true" />
          <p>
            {{ t.risksInArchive(archiveRisks.length) }}
            <strong>{{ archiveRisks.slice(0, 3).map(({ path: file }) => file).join(', ') }}</strong>
            <template v-if="archiveRisks.length > 3">&hellip;</template>
          </p>
        </div>

        <div v-if="incomplete.length" class="risks incomplete">
          <TriangleAlert aria-hidden="true" />
          <p>
            {{ t.incompleteFiles(incomplete.length) }}
            <strong>{{ incomplete.slice(0, 3).map(({ name }) => name).join(', ') }}</strong>
            <template v-if="incomplete.length > 3">&hellip;</template>
          </p>
          <button type="button" class="button" @click="files.removeIncomplete">{{ t.removeIncomplete }}</button>
        </div>

        <div v-if="unnamed" class="risks">
          <TriangleAlert aria-hidden="true" />
          <p>{{ t.unnamedItems(unnamed) }}</p>
        </div>

        <div class="tools">
          <template v-if="selection.length">
            <span class="count">{{ t.selectedCount(selection.length) }}</span>
            <button v-if="selectedZip" type="button" class="button" @click="destination = { action: 'extract', zip: selectedZip }">
              <Archive aria-hidden="true" />{{ t.extract }}
            </button>
            <button type="button" class="button" @click="files.downloadItems(selection)">
              <Download aria-hidden="true" />{{ selection.length > 1 ? t.downloadAsZip : t.download }}
            </button>
            <button type="button" class="button" @click="files.createZip(selection)">
              <PackagePlus aria-hidden="true" />{{ t.createZip }}
            </button>
            <button v-if="pdfSources" type="button" class="button" @click="combining = { items: pdfSources, title: pdfLabel }">
              <Files aria-hidden="true" />{{ pdfLabel }}
            </button>
            <button type="button" class="button" @click="destination = { action: 'copy', items: selection }">
              <Copy aria-hidden="true" />{{ t.copyTo }}
            </button>
            <button type="button" class="button" @click="destination = { action: 'move', items: selection }">
              <FolderInput aria-hidden="true" />{{ t.moveTo }}
            </button>
            <button v-if="selection.length === 1" type="button" class="button" title="F2" @click="files.rename(selection[0]!)">
              <Pencil aria-hidden="true" />{{ t.rename }}
            </button>
            <button type="button" class="button" title="Delete" @click="files.remove(selection)">
              <Trash2 aria-hidden="true" />{{ inTrash ? t.deleteForGood : t.delete }}
            </button>
            <button type="button" class="icon-button" :title="t.clearSelection" :aria-label="t.clearSelection" @click="selected = new Set()">
              <X aria-hidden="true" />
            </button>
          </template>
          <template v-else>
            <input v-model="search" class="field" type="search" :placeholder="t.search" :aria-label="t.search" />
            <FilePicker @pick="(picked) => files.addEntries(picked.map((file) => fileEntry(file)))"><FilePlus aria-hidden="true" />{{ t.addFiles }}</FilePicker>
            <button type="button" class="button" @click="files.createFolder">
              <FolderPlus aria-hidden="true" />{{ t.newFolder }}
            </button>
            <span class="view" role="group" :aria-label="t.view">
              <button type="button" class="icon-button" :title="t.listView" :aria-label="t.listView" :aria-pressed="!grid" @click="showGrid(false)">
                <List aria-hidden="true" />
              </button>
              <button type="button" class="icon-button" :title="t.gridView" :aria-label="t.gridView" :aria-pressed="grid" @click="showGrid(true)">
                <LayoutGrid aria-hidden="true" />
              </button>
            </span>
            <label v-if="search.trim()" class="below">
              <input v-model="below" type="checkbox" />{{ t.searchBelow }}
            </label>
          </template>
        </div>

        <SearchResults v-if="below && search.trim() && !selection.length" :search="search" />
        <FileList v-else :search="search" :grid="grid" />
      </template>

      <div v-else class="welcome">
        <h2>{{ t.welcomeTitle }}</h2>
        <dl>
          <dt>{{ t.openFiles }}</dt>
          <dd>{{ t.openFilesHelp }}</dd>
          <dt>{{ t.checkDownloads }}</dt>
          <dd>{{ t.checkDownloadsHelp }}</dd>
          <dt>{{ t.addFolder }}</dt>
          <dd>{{ files.supportsDisk ? t.addFolderHelp : t.addFolderUnsupported }}</dd>
        </dl>
      </div>
    </main>

    <FilePane v-if="opened" :inert="!!job" />

    <div class="status" aria-live="polite">
      <div v-if="job" class="toast">
        <div>
          <strong>{{ job.label }}</strong>
          <p class="progress">{{ job.progress.name }}</p>
          <p v-if="job.progress.files">{{ t.filesDone(job.progress.files) }}</p>
        </div>
        <button type="button" class="button" @click="job.cancel">{{ t.stop }}</button>
      </div>
      <div v-else-if="notice" class="toast" :class="notice.kind">
        <div>
          <p>{{ notice.text }}</p>
          <ul v-if="notice.failures">
            <li v-for="failure in notice.failures" :key="failure.name">
              <strong>{{ failure.name }}</strong>: {{ failure.reason }}
            </li>
          </ul>
        </div>
        <button v-if="notice.otherAction" type="button" class="button" @click="notice.otherAction.run">
          {{ notice.otherAction.label }}
        </button>
        <button v-if="notice.action" type="button" class="button" @click="notice.action.run">
          {{ notice.action.label }}
        </button>
        <button type="button" class="icon-button" :aria-label="t.dismiss" @click="notice = null">
          <X aria-hidden="true" />
        </button>
      </div>
      <div v-else-if="downloadsToCheck.length" class="toast">
        <div>
          <p>{{ t.checkDownload(downloadsToCheck) }}</p>
          <div class="answers">
            <button type="button" class="button primary" @click="files.confirmDownloads">
              {{ t.downloadArrived(downloadsToCheck.length) }}
            </button>
            <button type="button" class="button" @click="files.denyDownloads">{{ t.no }}</button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="dropping" ref="dropMessage" class="drop" popover="manual">
      <template v-if="dropping === 'job'">{{ t.dropDuringJob }}</template>
      <template v-else-if="dropping === 'dialog'">{{ t.dropDuringDialog }}</template>
      <template v-else>{{ here ? t.dropToAdd(here.name) : t.dropToOpen }}</template>
    </div>
  </div>

  <DestinationDialog
    v-if="destination"
    :title="t[TITLES[destination.action]]"
    :confirm="t[LABELS[destination.action]]"
    :move="destination.action === 'move'"
    @choose="choose"
    @close="destination = null"
  />
  <CombineDialog
    v-if="combining"
    :items="combining.items"
    :title="combining.title"
    @combine="files.combinePdfs"
    @close="combining = null"
  />
  <QuestionDialog />
</template>

<style scoped>
.app {
  display: grid;
  grid-template-columns: 15rem minmax(0, 1fr);
  height: 100dvh;
}

.app.with-pane {
  grid-template-columns: 15rem minmax(0, 1fr) minmax(20rem, 38%);
}

main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  container-type: inline-size;
}

.path {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.75rem 1rem 0.5rem 0.75rem;
}

.path ol,
.path li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  min-width: 0;
}

.path li svg {
  width: 1rem;
  color: var(--muted);
}

.path li button {
  padding: 0.25rem;
  border: 0;
  border-radius: var(--radius);
  background: none;
  color: var(--muted);
  overflow-wrap: anywhere;
  text-align: start;
}

.path li button:hover {
  background: var(--hover);
  color: var(--text);
}

.path li button[aria-current] {
  font-weight: 600;
  color: var(--text);
}

.zip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin: 0 1rem 0.5rem;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius);
  background: var(--selected);
}

.zip span {
  flex: 1 1 14rem;
}

.risks {
  display: flex;
  gap: 0.625rem;
  margin: 0 1rem 0.5rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--caution);
  border-radius: var(--radius);
  overflow-wrap: anywhere;
}

.risks svg {
  flex: none;
  width: 1.125rem;
  color: var(--caution);
}

.risks strong {
  font-weight: 600;
}

.incomplete {
  flex-wrap: wrap;
  align-items: center;
}

/* Leaves room for the icon, so the button goes below the text on a small screen. */
.incomplete p {
  flex: 1 1 14rem;
}

.view {
  display: flex;
}

.view [aria-pressed='true'] {
  background: var(--selected);
  color: var(--text);
}

.below {
  display: flex;
  flex-basis: 100%;
  align-items: center;
  gap: 0.5rem;
}

.tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding: 0.25rem 1rem 0.75rem;
}

.tools .field {
  flex: 1 1 12rem;
  width: auto;
}

.count {
  margin-inline-end: 0.25rem;
  font-variant-numeric: tabular-nums;
}

.welcome {
  max-width: 34rem;
  margin: auto;
  padding: 2rem;
}

.welcome h2 {
  font-size: 1.375rem;
}

dt {
  margin-top: 1.25rem;
  font-weight: 600;
}

dd {
  margin: 0.125rem 0 0;
  color: var(--muted);
}

.status {
  position: fixed;
  z-index: 2;
  bottom: 1rem;
  left: 50%;
  width: min(30rem, calc(100vw - 2rem));
  transform: translateX(-50%);
}

.toast {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.75rem 0.75rem 0.75rem 1rem;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: 0 6px 20px rgb(0 0 0 / 0.18);
  overflow-wrap: anywhere;
}

.toast > div {
  flex: 1;
  min-width: 0;
  padding-block: 0.375rem;
}

.answers {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.5rem;
}

.toast.problem {
  border-color: var(--danger);
  background: var(--danger-surface);
}

.toast ul {
  max-height: 10rem;
  margin-top: 0.5rem;
  overflow: auto;
}

.progress {
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drop {
  position: fixed;
  z-index: 3;
  inset: 0.75rem;
  display: grid;
  place-items: center;
  width: auto;
  height: auto;
  margin: 0;
  padding: 1rem;
  color: var(--text);
  text-align: center;
  border: 2px dashed var(--accent);
  border-radius: 10px;
  background: color-mix(in oklab, var(--selected) 92%, transparent);
  font-size: 1.375rem;
  font-weight: 600;
  pointer-events: none;
}

@media (max-width: 64rem) {
  .app.with-pane {
    grid-template-columns: 15rem minmax(0, 1fr);
  }

  .app.with-pane main {
    display: none;
  }
}

@media (max-width: 48rem) {
  .app,
  .app.with-pane {
    grid-template-rows: auto minmax(0, 1fr);
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
