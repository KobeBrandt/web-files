<script setup lang="ts">
import { FileText, Files, FolderInput, FolderPlus, HardDrive } from '@lucide/vue'
import { computed } from 'vue'
import { useFiles } from '@/composables/useFiles'
import { t } from '@/i18n'
import { fileEntry } from '@/lib/folders'
import FileName from './FileName'
import FilePicker from './FilePicker.vue'

const { locations, supportsDisk, goTo, addDiskFolder, openUploads, openFolderCopy } = useFiles()

const folders = computed(() => locations.value.filter(({ onDisk }) => onDisk))

async function addFolder() {
  const location = await addDiskFolder()
  if (location) await goTo(location)
}
</script>

<template>
  <div class="start">
    <template v-if="folders.length">
      <h2>{{ t.continueIn }}</h2>
      <ul>
        <li v-for="folder in folders" :key="folder.id">
          <button type="button" class="button" @click="goTo(folder)">
            <HardDrive aria-hidden="true" />
            <span class="text">
              <strong><FileName :name="folder.name" /></strong>
              <span class="kind">{{ t.realFiles }}</span>
            </span>
          </button>
        </li>
      </ul>
    </template>

    <h2>{{ t.welcomeTitle }}</h2>
    <ul>
      <li>
        <FilePicker @pick="(files) => openUploads(files.map((file) => fileEntry(file)))">
          <FileText aria-hidden="true" />
          <span class="text">
            <strong>{{ t.openFiles }}</strong>
            <span class="kind"><Files aria-hidden="true" />{{ t.worksOnCopy }}</span>
            <span>{{ t.openFilesHelp }}</span>
          </span>
        </FilePicker>
      </li>
      <li>
        <FilePicker folder @pick="openFolderCopy">
          <FolderInput aria-hidden="true" />
          <span class="text">
            <strong>{{ t.viewFolder }}</strong>
            <span class="kind"><Files aria-hidden="true" />{{ t.worksOnCopy }}</span>
            <span>{{ t.viewFolderHelp }}</span>
          </span>
        </FilePicker>
      </li>
      <li>
        <component
          :is="supportsDisk ? 'button' : 'div'"
          :type="supportsDisk ? 'button' : undefined"
          :class="supportsDisk ? 'button' : 'unsupported'"
          @click="supportsDisk && addFolder()"
        >
          <FolderPlus aria-hidden="true" />
          <span class="text">
            <strong>{{ t.workInFolder }}</strong>
            <span class="kind real"><HardDrive aria-hidden="true" />{{ t.changesRealFiles }}</span>
            <span>{{ supportsDisk ? t.workInFolderHelp : t.addFolderUnsupported }}</span>
          </span>
        </component>
      </li>
    </ul>
    <p>{{ t.dropAnywhere }}</p>
    <p>{{ t.uploadNote }}</p>
  </div>
</template>

<style scoped>
.start {
  width: 100%;
  max-width: 34rem;
  margin: auto;
  padding: 1.5rem 1rem;
}

h2 {
  font-size: 1.375rem;
}

ul {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.5rem;
  margin-block: 0.75rem 1.5rem;
}

ul:last-of-type {
  margin-bottom: 0.75rem;
}

li :deep(.button),
.unsupported {
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
  gap: 0.75rem;
  width: 100%;
  padding: 0.75rem;
  text-align: start;
  white-space: normal;
}

.unsupported {
  border: 1px dashed var(--line);
  border-radius: var(--radius);
}

svg {
  flex: none;
  width: 1.125rem;
  height: 1.125rem;
  margin-top: 0.125rem;
  color: var(--accent);
}

.text {
  display: grid;
  gap: 0.125rem;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--muted);
}

strong {
  font-weight: 600;
  color: var(--text);
}

.kind {
  display: flex;
  gap: 0.375rem;
  font-size: 0.8125rem;
  color: var(--accent);
}

.kind svg {
  width: 1rem;
  height: 1rem;
}

.kind.real,
.kind.real svg {
  color: var(--caution);
}

p {
  margin-top: 0.25rem;
  color: var(--muted);
}
</style>
