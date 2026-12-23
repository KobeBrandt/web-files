<script setup lang="ts">
import { ArrowDown, ArrowUp } from '@lucide/vue'
import { computed, nextTick, onMounted, ref, shallowRef, useTemplateRef } from 'vue'
import { useFiles } from '@/composables/useFiles'
import { t } from '@/i18n'
import type { FileEntry } from '@/lib/folders'
import { NameSet, splitName } from '@/lib/names'
import { isPdf } from '@/lib/pdf'

const props = defineProps<{ items: FileEntry[]; title: string }>()
const emit = defineEmits<{ combine: [items: FileEntry[], name: string]; close: [] }>()

const { here, newPdfProblem } = useFiles()
const dialog = useTemplateRef('dialog')
const list = useTemplateRef('list')
const order = shallowRef(
  props.items.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
)
const hasPdf = computed(() => props.items.some(({ name }) => isPdf(name)))
const name = ref('')
const taken = shallowRef(new NameSet())
const problem = ref<string | null>(null)

async function move(index: number, step: 1 | -1) {
  const next = [...order.value]
  next.splice(index + step, 0, ...next.splice(index, 1))
  order.value = next
  await nextTick()
  // Keep the focus on the moved file. At either end only the other button still works.
  const buttons = list.value?.children[index + step]?.querySelectorAll('button')
  const [up, down] = buttons ?? []
  const wanted = step < 0 ? up : down
  ;(wanted?.disabled ? (step < 0 ? down : up) : wanted)?.focus()
}

function submit() {
  problem.value = newPdfProblem(name.value, taken.value)
  if (problem.value) return
  emit('combine', order.value, name.value)
  dialog.value?.close()
}

onMounted(async () => {
  dialog.value?.showModal()
  const names = (await here.value?.names().catch(() => [])) ?? []
  const nameSet = () => here.value?.nameSet(names) ?? new NameSet(names)
  taken.value = nameSet()
  const base = props.items.length === 1 ? splitName(props.items[0]!.name).base : t.value.combinedName
  name.value = nameSet().claim(`${base}.pdf`)
})
</script>

<template>
  <dialog ref="dialog" aria-labelledby="combine-title" @close="emit('close')">
    <form @submit.prevent="submit">
      <h2 id="combine-title">{{ title }}</h2>
      <p v-if="order.length > 1" class="help">{{ t.combineHelp }}</p>
      <p v-if="hasPdf" class="help">{{ t.combineLoss }}</p>
      <ol ref="list">
        <li v-for="(item, index) in order" :key="item.name">
          <span class="number">{{ index + 1 }}</span>
          <span class="name">{{ item.name }}</span>
          <template v-if="order.length > 1">
            <button type="button" class="icon-button" :title="t.moveUp(item.name)" :aria-label="t.moveUp(item.name)" :disabled="!index" @click="move(index, -1)">
              <ArrowUp aria-hidden="true" />
            </button>
            <button type="button" class="icon-button" :title="t.moveDown(item.name)" :aria-label="t.moveDown(item.name)" :disabled="index === order.length - 1" @click="move(index, 1)">
              <ArrowDown aria-hidden="true" />
            </button>
          </template>
        </li>
      </ol>
      <label for="combine-name">{{ t.name }}</label>
      <input
        id="combine-name"
        v-model="name"
        class="field"
        autocomplete="off"
        spellcheck="false"
        :aria-invalid="!!problem"
        aria-describedby="combine-problem"
        @input="problem = null"
      />
      <p id="combine-problem" class="problem" role="alert">{{ problem }}</p>
      <div class="dialog-actions">
        <button type="button" class="button" @click="dialog?.close()">{{ t.cancel }}</button>
        <button class="button primary">{{ title }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.help {
  margin-top: 0.5rem;
  color: var(--muted);
}

ol {
  max-height: 16rem;
  margin-block: 0.75rem;
  padding: 0.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: auto;
}

li {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 2.25rem;
  padding-inline-start: 0.5rem;
}

.number {
  min-width: 1.75rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.name {
  flex: 1;
  min-width: 0;
}

label {
  display: block;
  margin-bottom: 0.25rem;
}

.problem {
  min-height: 1.45em;
  margin-top: 0.25rem;
  color: var(--danger);
}
</style>
