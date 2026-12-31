<script setup lang="ts">
import { Hash, Save, Search, WrapText } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { locale, t } from '@/i18n'
import { CodeView } from '@/lib/codeView'
import { giveFocus } from '@/lib/focus'
import { formatSize } from '@/lib/names'
import { TEXT_LIMIT, type TextContent } from '@/lib/preview'
import { setPrintText } from '@/lib/print'
import { isShortcut } from '@/lib/shortcut'
import { findMatches, matchFrom, MAX_MATCHES, replaceMatches } from '@/lib/textMatches'
import { wrapsLines } from '@/lib/wrapping'

const props = defineProps<{ name: string; content: TextContent; changed: boolean; saving: boolean }>()
const emit = defineEmits<{ change: []; save: [] }>()

/** Milliseconds. Counting in a large file takes longer than typing a letter. */
const COUNT_AFTER = 200

const host = useTemplateRef('host')
const findField = useTemplateRef('findField')
const lineField = useTemplateRef('lineField')
const findButton = useTemplateRef('findButton')
const view = shallowRef<CodeView>()
const lines = ref(1)

const panel = ref<'find' | 'line' | null>(null)
const find = ref('')
const replacement = ref('')
const matchCase = ref(false)
const matchCount = ref(0)
/** Going from match to match, so Enter in the text goes on instead of typing over the match. */
let isStepping = false
let counting: ReturnType<typeof setTimeout> | undefined

const getText = () => view.value?.text ?? props.content.text.replace(/\r\n?/g, '\n')

/**
 * Wrapped lines have heights CodeMirror can only estimate until it draws them. In a large file
 * that makes the scrollbar move away from the pointer, so the cut-off text is shown unwrapped.
 */
const canWrap = computed(() => props.content.viewOnly !== 'large')
const wraps = computed(() => canWrap.value && wrapsLines.value)

function count() {
  clearTimeout(counting)
  matchCount.value = panel.value === 'find' ? findMatches(getText(), find.value, matchCase.value).length : 0
}

onMounted(() => {
  view.value = new CodeView(host.value!, {
    text: props.content.text,
    label: () => t.value.contentsOf(props.name),
    readOnly: !!props.content.viewOnly || props.saving,
    wraps: wraps.value,
    onChange,
    onKey: stepWithEnter,
    onPointer: () => void (isStepping = false),
  })
  lines.value = view.value.lines
  setPrintText(host.value!, getText)
})
onBeforeUnmount(() => {
  clearTimeout(counting)
  view.value?.destroy()
})
watch(() => props.saving, (is) => view.value?.setReadOnly(!!props.content.viewOnly || is), { flush: 'sync' })
watch(wraps, (is) => view.value?.setWraps(is))
watch([() => props.name, locale], () => view.value?.updateLabel(), { flush: 'post' })
watch([find, matchCase, panel], count, { flush: 'sync' })

function onChange() {
  isStepping = false
  lines.value = view.value!.lines
  clearTimeout(counting)
  if (find.value && panel.value === 'find') counting = setTimeout(count, COUNT_AFTER)
  emit('change')
}

async function toggle(which: 'find' | 'line') {
  panel.value = panel.value === which ? null : which
  isStepping = false
  await nextTick()
  if (panel.value === 'find') findField.value?.focus()
  else if (panel.value === 'line') lineField.value?.focus()
  else view.value?.focus()
}

function findNext() {
  const start = matchFrom(getText(), find.value, matchCase.value, view.value?.selection.to ?? 0)
  if (start === null) return
  view.value?.select(start, start + find.value.length)
  isStepping = true
}

function stepWithEnter(event: KeyboardEvent): boolean {
  if (!isStepping || event.key === 'Shift') return false
  if (event.key !== 'Enter') {
    isStepping = false
    return false
  }
  findNext()
  return true
}

function replaceOne() {
  const { from, to } = view.value!.selection
  const isMatch = to - from === find.value.length && matchFrom(getText(), find.value, matchCase.value, from) === from
  if (isMatch) view.value!.replace(from, to, replacement.value, from + replacement.value.length)
  count()
  findNext()
}

function replaceAll() {
  const { from: caret } = view.value!.selection
  const change = replaceMatches(getText(), find.value, matchCase.value, replacement.value, caret)
  if (!change) return
  view.value!.replace(change.from, change.to, change.insert, change.caret)
  count()
}

function goToLine() {
  const line = lineField.value?.valueAsNumber
  if (!line) return
  panel.value = null
  view.value?.goToLine(line)
}

function save() {
  if (!props.changed || props.saving) return
  emit('save')
  // Save can't have focus while it is disabled.
  giveFocus(() => findButton.value)
}

function useShortcut(event: KeyboardEvent) {
  if (isShortcut(event, 's')) save()
  else if (isShortcut(event, 'f')) toggle('find')
  else if (isShortcut(event, 'g')) toggle('line')
  else return
  event.preventDefault()
}

defineExpose({ getText, makeFile: async () => props.content.encode(getText(), props.name) })
</script>

<template>
  <div class="editor" @keydown="useShortcut">
    <p v-if="content.viewOnly" class="note" :data-print="content.viewOnly === 'large' ? '' : undefined">
      {{ content.viewOnly === 'large' ? t.viewOnly.large(formatSize(TEXT_LIMIT)) : t.viewOnly[content.viewOnly] }}
    </p>

    <form v-if="panel === 'find'" class="find" @submit.prevent="findNext" @keydown.esc="toggle('find')">
      <label>
        {{ t.find }}
        <input ref="findField" v-model="find" class="field" autocomplete="off" spellcheck="false" writingsuggestions="false" />
      </label>
      <label v-if="!content.viewOnly">
        {{ t.replaceWith }}
        <input v-model="replacement" class="field" autocomplete="off" spellcheck="false" writingsuggestions="false" />
      </label>
      <div class="options">
        <label class="case"><input v-model="matchCase" type="checkbox" />{{ t.matchCase }}</label>
        <span role="status">{{ !find ? '' : matchCount < MAX_MATCHES ? t.matchCount(matchCount) : t.manyMatches(MAX_MATCHES.toLocaleString(locale)) }}</span>
      </div>
      <div class="actions">
        <button class="button" :disabled="!matchCount">{{ t.findNext }}</button>
        <template v-if="!content.viewOnly">
          <button type="button" class="button" :disabled="!matchCount || saving" @click="replaceOne">
            {{ t.replace }}
          </button>
          <button type="button" class="button" :disabled="!matchCount || saving" @click="replaceAll">
            {{ t.replaceAll }}
          </button>
        </template>
      </div>
    </form>

    <form v-else-if="panel === 'line'" class="find line" @submit.prevent="goToLine" @keydown.esc="toggle('line')">
      <label>
        {{ t.lineNumber(lines.toLocaleString(locale)) }}
        <input ref="lineField" class="field" type="number" min="1" :max="lines" required autocomplete="off" />
      </label>
      <button class="button">{{ t.goToLine }}</button>
    </form>

    <div class="frame">
      <div ref="host" class="area" data-print data-text-field translate="no"></div>
    </div>

    <footer>
      <button ref="findButton" type="button" class="button" :aria-pressed="panel === 'find'" @click="toggle('find')">
        <Search aria-hidden="true" />{{ t.findAndReplace }}
      </button>
      <button type="button" class="icon-button" :title="t.goToLine" :aria-label="t.goToLine" :aria-pressed="panel === 'line'" @click="toggle('line')">
        <Hash aria-hidden="true" />
      </button>
      <button v-if="canWrap" type="button" class="icon-button" :title="t.wrapLines" :aria-label="t.wrapLines" :aria-pressed="wraps" @click="wrapsLines = !wrapsLines">
        <WrapText aria-hidden="true" />
      </button>
      <template v-if="!content.viewOnly">
        <span role="status">{{ changed ? t.notSaved : '' }}</span>
        <button type="button" class="button primary" :disabled="!changed || saving" @click="save">
          <Save aria-hidden="true" />{{ t.save }}
        </button>
      </template>
    </footer>
  </div>
</template>

<style scoped>
.editor {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
}

.note {
  padding: 0 1rem 0.75rem;
  color: var(--muted);
}

.find {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
  gap: 0.5rem;
  padding: 0 1rem 0.75rem;
}

.options,
.actions {
  display: flex;
  flex-wrap: wrap;
  grid-column: 1 / -1;
  gap: 0.5rem 1rem;
}

.actions {
  gap: 0.5rem;
}

.options span {
  color: var(--muted);
}

.case {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.line {
  grid-template-columns: minmax(8rem, 16rem) auto;
  align-items: end;
  justify-content: start;
}

/* The text is placed on top of it, so a long text doesn't make it higher. */
.frame {
  position: relative;
  flex: 1 0 12rem;
  border-block: 1px solid var(--line);
}

.area {
  position: absolute;
  inset: 0;
}

footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.75rem;
  padding: 0.625rem 1rem;
  color: var(--muted);
}

footer .button:not(.primary) {
  color: var(--text);
}

footer span {
  margin-inline-start: auto;
}
</style>
