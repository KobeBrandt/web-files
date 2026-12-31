<script setup lang="ts">
import { CodeXml, FileText, FolderInput, FolderPlus, HardDrive, Files, Languages, Pencil, Scale, X } from '@lucide/vue'
import { nextTick, useTemplateRef } from 'vue'
import { useDropPlaces, type DropPlace } from '@/composables/useEntryDrag'
import { useFiles, type Location } from '@/composables/useFiles'
import { currentLanguage, LANGUAGES, t } from '@/i18n'
import { fileEntry } from '@/lib/folders'
import AddressLink from './AddressLink.vue'
import ClearEverything from './ClearEverything.vue'
import FileName from './FileName'
import FilePicker from './FilePicker.vue'

const { locations, current, editedIn, supportsDisk, goTo, addDiskFolder, labelLocation, removeLocation, openUploads, openFolderCopy } =
  useFiles()

/** In full, because a kiosk shows it. */
const licensesAddress = new URL('licenses.txt', window.location.href).href

async function add() {
  const location = await addDiskFolder()
  if (location) await goTo(location)
}

const { over, dropOn } = useDropPlaces()

const placeOf = (location: Location): DropPlace => ({
  key: `location ${location.id}`,
  location,
  level: { folder: location.folder },
  folder: location.folder,
  find: async () => location.folder,
})

/** Nothing is added to a working copy that way, as in the dialog for a destination. */
const dropEvents = (location: Location) => (location.onDisk ? dropOn(() => placeOf(location)) : {})

const sidebar = useTemplateRef('sidebar')

/** Goes on to the next location, because the button that was used is gone. */
async function remove(location: Location) {
  const index = locations.value.indexOf(location)
  await removeLocation(location)
  if (locations.value.includes(location)) return
  await nextTick()
  const others = sidebar.value!.querySelectorAll<HTMLElement>('.location')
  const next = others[Math.min(index, others.length - 1)] ?? sidebar.value!.querySelector<HTMLElement>('.add button')
  next?.focus()
}
</script>

<template>
  <aside ref="sidebar">
    <h1><img src="/favicon.svg" alt="" width="24" height="24" />Web Files</h1>

    <nav v-if="locations.length" :aria-label="t.locations">
      <ul>
        <li v-for="location in locations" :key="location.id" :class="{ 'current marked row': location === current, 'drop-target': over === `location ${location.id}` }" v-on="dropEvents(location)">
          <button
            type="button"
            class="location"
            :aria-current="location === current ? 'page' : undefined"
            @click="goTo(location)"
          >
            <component :is="location.onDisk ? HardDrive : Files" aria-hidden="true" />
            <span>
              <FileName :name="location.name" />
              <small>{{ location.onDisk ? t.realFiles : t.workingCopyState(editedIn(location).length) }}</small>
            </span>
          </button>
          <button
            v-if="location.onDisk"
            type="button"
            class="icon-button"
            translate="no"
            :aria-label="t.labelLocation(location.name)"
            :title="t.labelInList"
            @click="labelLocation(location)"
          >
            <Pencil aria-hidden="true" />
          </button>
          <button
            type="button"
            class="icon-button"
            translate="no"
            :aria-label="t.removeLocation(location.name)"
            :title="location.onDisk ? t.removeFromList : t.closeWorkingCopy"
            @click="remove(location)"
          >
            <X aria-hidden="true" />
          </button>
        </li>
      </ul>
    </nav>

    <div class="add">
      <FilePicker @pick="(files) => openUploads(files.map((file) => fileEntry(file)))"><FileText aria-hidden="true" />{{ t.openFiles }}</FilePicker>
      <FilePicker folder @pick="openFolderCopy">
        <FolderInput aria-hidden="true" />{{ t.viewFolder }}
      </FilePicker>
      <button v-if="supportsDisk" type="button" class="button" @click="add">
        <FolderPlus aria-hidden="true" />{{ t.addFolder }}
      </button>
    </div>

    <div class="bottom">
      <label>
        <Languages aria-hidden="true" />
        <span class="visually-hidden">{{ t.language }}</span>
        <select v-model="currentLanguage" class="field">
          <option v-for="(label, code) in LANGUAGES" :key="code" :value="code" :lang="code">
            {{ label }}
          </option>
        </select>
      </label>
      <ClearEverything />
      <p>{{ t.privacy }}</p>
      <AddressLink address="https://github.com/KobeBrandt/web-files" :label="t.sourceCode">
        <CodeXml aria-hidden="true" />
      </AddressLink>
      <AddressLink :address="licensesAddress" :label="t.licenses">
        <Scale aria-hidden="true" />
      </AddressLink>
    </div>
  </aside>
</template>

<style scoped>
aside {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  min-height: 0;
  padding: 1rem 0.75rem;
  border-inline-end: 1px solid var(--line);
  background: var(--panel);
  overflow: auto;
}

h1 {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-inline: 0.25rem;
}

li {
  display: flex;
  align-items: center;
  border-radius: var(--radius);
}

li:hover {
  background: var(--hover);
}

li.current {
  background: var(--selected);
}

.location {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 0.625rem;
  min-width: 0;
  padding: 0.375rem 0.5rem;
  border: 0;
  border-radius: var(--radius);
  background: none;
  text-align: start;
}

.location svg {
  flex: none;
  width: 1.125rem;
  color: var(--accent);
}

.location span {
  min-width: 0;
  overflow-wrap: anywhere;
}

small {
  display: block;
  font-size: 0.8125rem;
  color: var(--muted);
}

.add {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.5rem;
}

.add :deep(.button) {
  justify-content: flex-start;
  text-align: start;
  overflow-wrap: anywhere;
  white-space: normal;
}

.bottom {
  display: grid;
  gap: 0.75rem;
  margin-top: auto;
  padding-inline: 0.25rem;
  font-size: 0.8125rem;
  color: var(--muted);
}

.bottom label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  max-width: 14rem;
}

.bottom svg {
  flex: none;
  width: 1.125rem;
}

@media (max-width: 48rem) {
  aside {
    border-inline-end: 0;
    border-block-end: 1px solid var(--line);
  }

  .add {
    display: flex;
    flex-wrap: wrap;
  }
}
</style>
