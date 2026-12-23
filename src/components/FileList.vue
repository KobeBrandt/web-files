<script setup lang="ts">
import { ArrowDown, ArrowUp } from '@lucide/vue'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useFiles } from '@/composables/useFiles'
import { t } from '@/i18n'
import { DiskFolder, type Entry } from '@/lib/folders'
import { extensionOf, formatDate, formatSize } from '@/lib/names'
import { nameRisk, riskOf, type Risk } from '@/lib/risk'
import EntryIcon from './EntryIcon.vue'
import FileThumbnail from './FileThumbnail.vue'
import RiskIcon from './RiskIcon.vue'

type Column = 'name' | 'modified' | 'size'

const PAGE = 300
const COLUMNS = [
  { key: 'name', label: 'name' },
  { key: 'modified', label: 'changed' },
  { key: 'size', label: 'size' },
] as const

const props = defineProps<{ search: string; grid: boolean }>()
const { entries, editedHere, selected, selection, opened, loading, here, path, archive, open, goUp, rename, remove } =
  useFiles()

// Newest first, because checking recent downloads is the main job.
const column = ref<Column>('modified')
const descending = ref(true)
const limit = ref(PAGE)

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare

const sortValue = (entry: Entry) =>
  column.value === 'name' || entry.kind === 'directory' ? 0 : Number(entry[column.value] ?? 0)

function compare(a: Entry, b: Entry): number {
  if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
  const order = sortValue(a) - sortValue(b)
  if (order) return descending.value ? -order : order
  return column.value === 'name' && descending.value ? byName(b.name, a.name) : byName(a.name, b.name)
}

const matches = computed(() => {
  const text = props.search.trim().toLowerCase()
  return entries.value.filter((entry) => entry.name.toLowerCase().includes(text)).sort(compare)
})
const visible = computed(() => matches.value.slice(0, limit.value))
const allSelected = computed(
  () => matches.value.length > 0 && matches.value.every((entry) => selected.value.has(entry.name)),
)

watch([here, () => props.search], () => (limit.value = PAGE))

function sortBy(key: Column) {
  if (column.value === key) descending.value = !descending.value
  else {
    column.value = key
    descending.value = key !== 'name'
  }
}

function toggle(name: string) {
  if (!selected.value.delete(name)) selected.value.add(name)
}

function selectAll(select: boolean) {
  selected.value = new Set(select ? matches.value.map((entry) => entry.name) : [])
}

/** The list can move or change after one click, so the second of a double-click may hit another item. */
function clicked(event: MouseEvent, entry: Entry) {
  if (event.detail < 2) open(entry)
}

const details = (entry: Entry) => {
  if (entry.kind === 'directory') return t.value.folder
  if (entry.size !== null) return formatSize(entry.size)
  return extensionOf(entry.name).toUpperCase() || t.value.file
}

// --- Suspicious files ----------------------------------------------------

const risks = shallowRef(new Map<string, Risk>())

watch(
  [visible, () => archive.value?.locked] as const,
  async ([shown], _, onCleanup) => {
    let stopped = false
    onCleanup(() => (stopped = true))
    const found = new Map<string, Risk>()
    const add = (name: string, risk: Risk | null) => {
      if (!risk || stopped) return
      found.set(name, risk)
      risks.value = new Map(found)
    }
    risks.value = found
    for (const entry of shown) if (entry.kind === 'file') add(entry.name, nameRisk(entry.name))
    if (archive.value?.locked) return
    for (const entry of shown) {
      if (stopped) return
      if (entry.kind === 'file' && !found.has(entry.name)) add(entry.name, await riskOf(entry))
    }
  },
  { immediate: true },
)

// --- Keyboard ------------------------------------------------------------

const list = useTemplateRef('list')
const nameButtons = () => [...(list.value?.querySelectorAll<HTMLButtonElement>('[data-entry]') ?? [])]

/** Arrow keys move over what is on screen, so the number of columns follows the layout. */
function step(key: string, from: number, buttons: HTMLButtonElement[]): number {
  if (key === 'Home') return 0
  if (key === 'End') return buttons.length - 1
  if (key === 'ArrowLeft') return from - 1
  if (key === 'ArrowRight') return from + 1
  const top = buttons[0]?.offsetParent && props.grid ? buttons[0].getBoundingClientRect().top : null
  const columns =
    top === null
      ? 1
      : Math.max(1, buttons.filter((button) => button.getBoundingClientRect().top === top).length)
  return key === 'ArrowDown' ? from + columns : from - columns
}

const MOVES = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End'])
const GRID_MOVES = new Set(['ArrowLeft', 'ArrowRight'])

function keydown(event: KeyboardEvent) {
  const { key } = event
  const buttons = nameButtons()
  const row = (event.target as HTMLElement).closest('[data-row]')
  const index = buttons.findIndex((button) => row?.contains(button))
  const focused = visible.value[index]
  const targets = selection.value.length ? selection.value : focused ? [focused] : []

  if (MOVES.has(key) || (props.grid && GRID_MOVES.has(key))) {
    const next = index < 0 ? 0 : step(key, index, buttons)
    const entry = visible.value[next]
    if (!entry) return
    if (event.shiftKey) {
      selected.value = new Set([...selected.value, ...(focused ? [focused.name] : []), entry.name])
    }
    buttons[next]?.focus()
  } else if (key === 'Delete' && targets.length) {
    remove(targets, event.shiftKey)
  } else if (key === 'F2' && targets.length === 1) {
    rename(targets[0]!)
  } else if (key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey)) {
    selectAll(true)
  } else if (key === 'Escape' && selection.value.length) {
    selectAll(false)
  } else if (key === 'Backspace' && path.value.length > 1) {
    goUp(path.value.length - 2)
  } else {
    return
  }
  event.preventDefault()
}

// Opening a folder removes the button that had focus, so put it on the first item.
watch(here, () => {
  const stop = watch(
    loading,
    async (busy) => {
      if (busy) return
      stop()
      await nextTick()
      if (document.activeElement !== document.body) return
      // An empty folder has no items, but the keys for going back should work.
      const target = nameButtons()[0] ?? list.value
      target?.focus({ preventScroll: true })
    },
    { flush: 'post' },
  )
})
</script>

<template>
  <div ref="list" class="list" tabindex="-1" :aria-busy="loading" @keydown="keydown">
    <template v-if="matches.length && grid">
      <div class="sort">
        <label>
          <input type="checkbox" :checked="allSelected" @change="selectAll(!allSelected)" />
          {{ t.selectAll }}
        </label>
        <span role="group" :aria-label="t.sortBy">
          <button
            v-for="{ key, label } in COLUMNS"
            :key="key"
            type="button"
            :aria-pressed="column === key"
            @click="sortBy(key)"
          >
            {{ t[label] }}
            <component :is="descending ? ArrowDown : ArrowUp" v-if="column === key" aria-hidden="true" />
          </button>
        </span>
      </div>
      <ul class="grid">
        <li
          v-for="entry in visible"
          :key="entry.name"
          data-row
          :class="{ selected: selected.has(entry.name), opened: opened?.name === entry.name }"
        >
          <button type="button" data-entry :title="entry.name" @click="clicked($event, entry)">
            <!-- A changed file gets a new thumbnail. -->
            <FileThumbnail :key="entry.kind === 'file' ? `${entry.modified}${entry.size}` : ''" :entry="entry" />
            <span class="label">{{ entry.name }}</span>
            <span v-if="editedHere.has(entry.name)" class="edited" :title="t.notDownloadedHelp">{{ t.notDownloaded }}</span>
            <small>{{ details(entry) }}</small>
          </button>
          <input
            type="checkbox"
            :aria-label="t.select(entry.name)"
            :checked="selected.has(entry.name)"
            @change="toggle(entry.name)"
          />
          <RiskIcon v-if="risks.get(entry.name)" :risk="risks.get(entry.name)!" />
        </li>
      </ul>
    </template>

    <table v-else-if="matches.length">
      <thead>
        <tr>
          <th class="check">
            <input
              type="checkbox"
              :aria-label="t.selectAll"
              :checked="allSelected"
              @change="selectAll(!allSelected)"
            />
          </th>
          <th
            v-for="{ key, label } in COLUMNS"
            :key="key"
            :class="key"
            :aria-sort="column === key ? (descending ? 'descending' : 'ascending') : undefined"
          >
            <button type="button" @click="sortBy(key)">
              {{ t[label] }}
              <component :is="descending ? ArrowDown : ArrowUp" v-if="column === key" aria-hidden="true" />
            </button>
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="entry in visible"
          :key="entry.name"
          data-row
          :class="{ selected: selected.has(entry.name), opened: opened?.name === entry.name }"
        >
          <td class="check">
            <input
              type="checkbox"
              :aria-label="t.select(entry.name)"
              :checked="selected.has(entry.name)"
              @change="toggle(entry.name)"
            />
          </td>
          <td class="name">
            <div>
              <button type="button" data-entry @click="clicked($event, entry)">
                <EntryIcon :entry="entry" />
                <span class="label">{{ entry.name }}</span>
                <span v-if="editedHere.has(entry.name)" class="edited" :title="t.notDownloadedHelp">{{ t.notDownloaded }}</span>
              </button>
              <RiskIcon v-if="risks.get(entry.name)" :risk="risks.get(entry.name)!" />
            </div>
          </td>
          <td class="modified">
            {{ entry.kind === 'file' && entry.modified ? formatDate(entry.modified) : '' }}
          </td>
          <td class="size">{{ details(entry) }}</td>
        </tr>
      </tbody>
    </table>

    <p v-else-if="loading" class="state">{{ t.loadingFiles }}</p>
    <p v-else-if="search" class="state">{{ t.noMatches(search) }}</p>
    <div v-else class="state">
      <p>{{ t.emptyFolder }}</p>
      <p v-if="here instanceof DiskFolder">{{ t.hiddenHere }}</p>
    </div>

    <button v-if="matches.length > limit" type="button" class="button more" @click="limit += PAGE">
      {{ t.showMore(matches.length - limit) }}
    </button>
  </div>
</template>

<style scoped>
.list {
  flex: 1;
  outline: none;
  min-height: 0;
  overflow: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}

th {
  position: sticky;
  z-index: 1;
  top: 0;
  background: var(--surface);
  box-shadow: inset 0 -1px var(--line);
  font-weight: 400;
  text-align: start;
}

th button {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 2.25rem;
  padding: 0 0.25rem;
  border: 0;
  background: none;
  color: var(--muted);
}

th button:hover {
  color: var(--text);
}

th svg {
  width: 0.875rem;
}

td {
  height: 2.5rem;
  padding: 0;
  border-block-end: 1px solid var(--line);
}

tbody tr:hover {
  background: var(--hover);
}

tbody tr.opened,
tbody tr.selected {
  background: var(--selected);
}

.check {
  width: 2.75rem;
  text-align: center;
}

.check input {
  width: 1.125rem;
  height: 1.125rem;
  vertical-align: middle;
}

td.name div {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

td.name button {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 0.625rem;
  min-width: 0;
  min-height: 2.5rem;
  padding: 0.25rem;
  border: 0;
  background: none;
  text-align: start;
}

td.name button:focus-visible {
  outline-offset: -2px;
}

td.name .label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.edited {
  align-self: center;
  flex: none;
  padding: 0 0.375rem;
  border: 1px solid var(--accent);
  border-radius: var(--radius);
  font-size: 0.8125rem;
}

.modified {
  width: 12rem;
}

.size {
  width: 6rem;
  padding-inline-end: 1rem;
  text-align: end;
}

td.modified,
td.size {
  overflow: hidden;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

td.modified {
  padding-inline-start: 0.25rem;
}

.sort {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0 1rem;
  padding-inline: 1rem;
  color: var(--muted);
}

.sort label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.sort button {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 2.25rem;
  padding: 0 0.5rem;
  border: 0;
  background: none;
}

.sort button:hover,
.sort button[aria-pressed='true'] {
  color: var(--text);
}

.sort svg {
  width: 0.875rem;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
  gap: 0.5rem;
  padding: 0.25rem 1rem 1rem;
}

.grid li {
  position: relative;
  border-radius: var(--radius);
}

.grid li:hover {
  background: var(--hover);
}

.grid li.selected,
.grid li.opened {
  background: var(--selected);
}

.grid button {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  padding: 0.5rem;
  border: 0;
  border-radius: var(--radius);
  background: none;
}

.grid .label {
  display: -webkit-box;
  width: 100%;
  margin-top: 0.5rem;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow-wrap: anywhere;
}

.grid small {
  width: 100%;
  font-size: 0.8125rem;
  color: var(--muted);
}

.grid input {
  position: absolute;
  top: 0.5rem;
  left: 0.5rem;
  width: 1.25rem;
  height: 1.25rem;
  margin: 0;
}

.grid li > span {
  position: absolute;
  top: 0.5rem;
  right: 0.5rem;
  padding: 0.125rem;
  border-radius: 4px;
  background: var(--surface);
}

.state {
  padding: 3rem 1rem;
  color: var(--muted);
  text-align: center;
}

.more {
  display: flex;
  margin: 1rem auto;
}

@container (max-width: 34rem) {
  .modified {
    display: none;
  }
}
</style>
