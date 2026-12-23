type Step = 'getFile' | 'create' | 'write' | 'close' | 'remove' | 'move'

interface FileNode {
  kind: 'file'
  name: string
  bytes: Uint8Array<ArrayBuffer>
  modified: number
  /** A symbolic link, to something that exists or is gone. */
  link?: 'works' | 'broken'
}

interface FolderNode {
  kind: 'directory'
  name: string
  children: Map<string, DiskNode>
}

type DiskNode = FileNode | FolderNode

/** Chromium leaves these out when it lists a folder, but they are on the disk. */
const HIDDEN = /\.(dll|ini|lnk)$/i

/** Chromium also leaves out these names, and refuses to make them. */
const REFUSED = /^$|[:/\\]|^[\s~]|[\s.]$|[\p{Cf}\u007f-\u009f]/u

const missing = () => new DOMException('Not found', 'NotFoundError')
const wrongKind = () => new DOMException('Wrong kind', 'TypeMismatchError')
const folderNode = (name: string): FolderNode => ({ kind: 'directory', name, children: new Map() })

/** A file that was deleted after the page got it. Its stream gives no reason, as in Chromium. */
export function goneFile(name: string, reason = 'NotFoundError') {
  const fail = () => Promise.reject(new DOMException('Gone', reason))
  const stream = () =>
    new ReadableStream({ start: (controller) => controller.error(new TypeError('network error')) })
  const part = { arrayBuffer: fail, stream }
  return Object.assign(new File(['gone'], name), { ...part, slice: () => part }) as File
}

/**
 * A disk in memory with the File System Access API. Names ignore case, as on Windows, or also
 * the way accents are written, as on macOS. Linux ignores nothing. `fail` makes one step go wrong.
 */
export class FakeDisk {
  readonly tree = folderNode('disk')
  permission: PermissionState = 'granted'
  answer: PermissionState = 'granted'
  private readonly failures = new Map<string, { error: string; times: number }>()

  /** Some browsers can move a file without copying it. */
  canMove = false
  private readonly stalled = new Set<string>()
  private readonly delays = new Map<string, Promise<void>>()
  private readonly events = new Map<string, () => void>()

  constructor(private readonly system: 'windows' | 'mac' | 'linux' = 'windows') {}

  /** Names with the same key are the same file. */
  key(name: string) {
    return this.system === 'linux' ? name : this.stored(name).toUpperCase()
  }

  /** Older Mac disks keep every name in this form, whatever a program asks for. */
  stored(name: string) {
    return this.system === 'mac' ? name.normalize('NFD') : name
  }

  get root(): FileSystemDirectoryHandle {
    return new FakeFolderHandle(this, this.tree) as unknown as FileSystemDirectoryHandle
  }

  /** Lets a step fail for every file with this name, always or only the first few times. */
  fail(step: Step, name: string, error: string, times = Infinity) {
    this.failures.set(`${step} ${this.key(name)}`, { error, times })
  }

  repair() {
    this.failures.clear()
  }

  /** Does something once when a step begins, such as what another program does at that moment. */
  when(step: Step, name: string, action: () => void) {
    this.events.set(`${step} ${this.key(name)}`, action)
  }

  /** Never answers a write to this file, as when access is withdrawn in the browser. */
  stall(name: string) {
    this.stalled.add(this.key(name))
  }

  /** Moves this file only after the returned function is called. */
  delayMove(name: string): () => void {
    let go = () => {}
    this.delays.set(this.key(name), new Promise((done) => (go = done)))
    return go
  }

  /** Like the browser, this replaces a file that has the name. */
  async move(node: DiskNode, target: FolderNode, name: string) {
    this.check('move', node.name)
    await this.delays.get(this.key(node.name))
    const parent = this.parentOf(node, this.tree)
    if (!parent) throw missing()
    parent.children.delete(this.key(node.name))
    node.name = this.stored(name)
    target.children.set(this.key(name), node)
  }

  private parentOf(node: DiskNode, folder: FolderNode): FolderNode | null {
    for (const child of folder.children.values()) {
      if (child === node) return folder
      const found = child.kind === 'directory' && this.parentOf(node, child)
      if (found) return found
    }
    return null
  }

  async answered(name: string) {
    if (this.stalled.has(this.key(name))) await new Promise(() => {})
  }

  check(step: Step, name: string) {
    const event = `${step} ${this.key(name)}`
    const action = this.events.get(event)
    this.events.delete(event)
    action?.()
    const failure = this.failures.get(`${step} ${this.key(name)}`)
    if (failure && failure.times-- > 0) throw new DOMException(`${step} failed`, failure.error)
  }

  /** Puts a file on the disk without the app, as another program would. */
  write(path: string, content: string, modified = Date.UTC(2026, 0, 2)) {
    const parts = path.split('/')
    const name = parts.pop()!
    const folder = parts.reduce((parent, part) => {
      const child = parent.children.get(this.key(part)) ?? folderNode(this.stored(part))
      if (child.kind !== 'directory') throw wrongKind()
      parent.children.set(this.key(part), child)
      return child
    }, this.tree)
    const bytes = new TextEncoder().encode(content)
    const existing = folder.children.get(this.key(name))
    if (existing?.kind === 'file') {
      Object.assign(existing, { bytes, modified })
      return
    }
    folder.children.set(this.key(name), { kind: 'file', name: this.stored(name), bytes, modified })
  }

  /** Makes a symbolic link. The browser hides it, and refuses to remove its folder. */
  link(path: string, link: FileNode['link'] = 'works') {
    this.write(path, '')
    const node = path.split('/').reduce<DiskNode>(
      (parent, part) => (parent as FolderNode).children.get(this.key(part))!,
      this.tree,
    )
    Object.assign(node, { link })
  }

  /** Everything on the disk by path, hidden files included. Folders end with a slash. */
  contents(): Record<string, string> {
    const found: Record<string, string> = {}
    const visit = (folder: FolderNode, path: string) => {
      for (const child of folder.children.values()) {
        if (child.kind === 'file') found[path + child.name] = new TextDecoder().decode(child.bytes)
        else {
          if (!child.children.size) found[`${path}${child.name}/`] = ''
          visit(child, `${path}${child.name}/`)
        }
      }
    }
    visit(this.tree, '')
    return found
  }
}

function checkEmpty({ children }: FolderNode) {
  if (!children.size) return
  const isBroken = [...children.values()].every((child) => child.kind === 'file' && child.link === 'broken')
  throw new DOMException('Not empty', isBroken ? 'InvalidStateError' : 'InvalidModificationError')
}

function removeUnlinked({ children }: FolderNode) {
  for (const [key, child] of children) {
    if (child.kind === 'directory') removeUnlinked(child)
    const isLeft = child.kind === 'directory' ? child.children.size : child.link
    if (!isLeft) children.delete(key)
  }
}

class FakeHandle {
  constructor(
    protected readonly disk: FakeDisk,
    readonly node: DiskNode,
  ) {}

  get kind() {
    return this.node.kind
  }

  get name() {
    return this.node.name
  }

  async isSameEntry(other: FakeHandle) {
    return other.node === this.node
  }

  async queryPermission() {
    return this.disk.permission
  }

  async requestPermission() {
    return (this.disk.permission = this.disk.answer)
  }
}

class FakeFileHandle extends FakeHandle {
  declare readonly node: FileNode
  readonly move?: (folder: FakeFolderHandle, name: string) => Promise<void>

  constructor(disk: FakeDisk, node: FileNode) {
    super(disk, node)
    if (disk.canMove) this.move = (folder, name) => disk.move(node, folder.node, name)
  }

  async getFile() {
    this.disk.check('getFile', this.name)
    return new File([this.node.bytes], this.name, { lastModified: this.node.modified })
  }

  /** Like the browser, this fills a temporary file that replaces the real one on close. */
  async createWritable() {
    this.disk.check('create', this.name)
    if (this.name.length + '.crswap'.length > 255) throw new DOMException('Too long', 'InvalidStateError')
    const parts: Uint8Array<ArrayBuffer>[] = []
    return new WritableStream<Uint8Array<ArrayBuffer>>({
      write: async (part) => {
        this.disk.check('write', this.name)
        await this.disk.answered(this.name)
        parts.push(part.slice())
      },
      close: async () => {
        this.disk.check('close', this.name)
        this.node.bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
        this.node.modified = Date.now()
      },
    })
  }
}

class FakeFolderHandle extends FakeHandle {
  declare readonly node: FolderNode

  async *values() {
    if (this.disk.permission !== 'granted') throw new DOMException('No access', 'NotAllowedError')
    for (const child of [...this.node.children.values()]) {
      const isHidden = HIDDEN.test(child.name) || (child.name && REFUSED.test(child.name)) || (child.kind === 'file' && child.link)
      if (!isHidden) yield this.handleOf(child)
    }
  }

  async *keys() {
    for await (const child of this.values()) yield child.name
  }

  getFileHandle(name: string, options?: { create?: boolean }) {
    return this.get(name, options, () => ({
      kind: 'file',
      name: this.disk.stored(name),
      bytes: new Uint8Array(),
      modified: Date.now(),
    }))
  }

  getDirectoryHandle(name: string, options?: { create?: boolean }) {
    return this.get(name, options, () => folderNode(this.disk.stored(name)))
  }

  async removeEntry(name: string, options?: { recursive?: boolean }) {
    this.disk.check('remove', name)
    const node = this.node.children.get(this.disk.key(name))
    if (!node) throw missing()
    if (node.kind === 'directory' && !options?.recursive) checkEmpty(node)
    if (node.kind === 'directory') {
      removeUnlinked(node)
      if (node.children.size) throw new DOMException('Has links', 'InvalidModificationError')
    }
    this.node.children.delete(this.disk.key(name))
  }

  async resolve(other: FakeHandle): Promise<string[] | null> {
    const search = (node: DiskNode, path: string[]): string[] | null => {
      if (node === other.node) return path
      if (node.kind === 'file') return null
      for (const child of node.children.values()) {
        const found = search(child, [...path, child.name])
        if (found) return found
      }
      return null
    }
    return search(this.node, [])
  }

  private handleOf(node: DiskNode) {
    return node.kind === 'file'
      ? new FakeFileHandle(this.disk, node)
      : new FakeFolderHandle(this.disk, node)
  }

  private async get(name: string, options: { create?: boolean } | undefined, make: () => DiskNode) {
    if (REFUSED.test(name)) throw new TypeError('Name is not allowed')
    const wanted = make()
    let node = this.node.children.get(this.disk.key(name))
    if (!node) {
      if (!options?.create) throw missing()
      if (this.disk.key(name) === this.disk.key('.git')) throw new DOMException('Refused', 'SecurityError')
      node = wanted
      this.node.children.set(this.disk.key(name), node)
    }
    if (node.kind !== wanted.kind) throw wrongKind()
    return this.handleOf(node)
  }
}
