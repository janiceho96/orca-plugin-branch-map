// Interactive Sandboxed Panel for Branch Map.
// Strict XSS hygiene: pure DOM/SVG APIs only, zero dynamic code execution, zero external runtime deps.

import type { OrcaFrameApi } from 'orca/frame'
import { sanitizeJsonPayload, type BoardLoadInput } from '../protocol.ts'
import {
  DEFAULT_TLA_STATES,
  MAX_TLA_STATES,
  NODE_KINDS,
  createStarterTlaModel,
  toTlaModuleName,
  type BoardDocument,
  type BoardSummary,
  type MindMapNode,
  type NodeKind,
  type StarterTemplateId,
  type TlaAction,
  type TlaFormula,
  type TlaModel,
  type TlaScalar,
  type TlaVariable
} from '../schema.ts'
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type BoardOp,
  type HistoryStack
} from '../ops.ts'
import {
  compileToTla,
  exploreModel,
  getEnabledSteps,
  lintModel,
  type ExplorationReport,
  type TlaState,
  type VariableDiff
} from '../tla.ts'
import {
  layoutMindMap,
  layoutStateGraph,
  type MindMapLayout,
  type StateGraphLayout
} from '../layout.ts'

declare global {
  interface Window {
    orca?: OrcaFrameApi
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const VIEW_STORAGE_KEY = 'branch-map:view-state'

type IndexFilter = 'all' | 'decision' | 'question' | 'parked'
type TlaLens = 'counterexample' | 'debugger' | 'graph'
type EditorTab = 'variables' | 'actions' | 'invariants' | 'goals' | 'settings'

interface BoardViewState {
  panX: number
  panY: number
  zoom: number
  tlaPanX: number
  tlaPanY: number
  tlaZoom: number
  collapsedIds: string[]
  selectedNodeId: string | null
  selectedModelId: string | null
  activeLens: TlaLens
  indexOpen: boolean
  indexFilter: IndexFilter
  editorOpen: boolean
  editorTab: EditorTab
}

interface StoredViewMap {
  [slug: string]: BoardViewState
}

interface DebugHistoryEntry {
  actionName: string
  diffs: VariableDiff[]
  state: TlaState
}

function defaultViewState(): BoardViewState {
  return {
    panX: 20,
    panY: 20,
    zoom: 1,
    tlaPanX: 20,
    tlaPanY: 20,
    tlaZoom: 1,
    collapsedIds: [],
    selectedNodeId: 'n-root',
    selectedModelId: null,
    activeLens: 'counterexample',
    indexOpen: true,
    indexFilter: 'all',
    editorOpen: false,
    editorTab: 'variables'
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>,
  text?: string
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v))
    }
  }
  if (text !== undefined) node.textContent = text
  return node
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(1, maxChars - 1)) + '…'
}

function formatDiffSummary(diffs: readonly VariableDiff[]): string {
  if (diffs.length === 0) return 'unchanged'
  return diffs
    .map((d) => `${d.variable}: ${JSON.stringify(d.before)}→${JSON.stringify(d.after)}`)
    .join(', ')
}

function parseScalarInput(raw: string): TlaScalar {
  const trimmed = raw.trim()
  if (trimmed === 'TRUE' || trimmed === 'true') return true
  if (trimmed === 'FALSE' || trimmed === 'false') return false
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isSafeInteger(n)) return n
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      // treat as raw string
    }
  }
  return trimmed
}

function formatScalarForInput(val: TlaScalar): string {
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE'
  return String(val)
}

function cloneModel(model: TlaModel): TlaModel {
  const cloned: TlaModel = {
    id: model.id,
    name: model.name,
    moduleName: model.moduleName,
    variables: model.variables.map((v) => {
      const nextVar: TlaVariable = { name: v.name, initial: v.initial }
      if (v.allowedValues !== undefined) nextVar.allowedValues = [...v.allowedValues]
      return nextVar
    }),
    actions: model.actions.map((a) => {
      const nextAct: TlaAction = {
        id: a.id,
        name: a.name,
        guard: a.guard,
        updates: { ...a.updates }
      }
      if (a.sourceNodeId !== undefined) nextAct.sourceNodeId = a.sourceNodeId
      return nextAct
    }),
    invariants: model.invariants.map((f) => ({ id: f.id, name: f.name, expr: f.expr })),
    goals: model.goals.map((f) => ({ id: f.id, name: f.name, expr: f.expr })),
    maxStates: model.maxStates
  }
  if (model.sourceNodeId !== undefined) cloned.sourceNodeId = model.sourceNodeId
  if (model.terminalExpr !== undefined) cloned.terminalExpr = model.terminalExpr
  return cloned
}

class BranchMapPanel {
  private readonly root: HTMLElement
  private readonly orca: OrcaFrameApi

  private boards: BoardSummary[] = []
  private activeSlug: string | null = null
  private board: BoardDocument | null = null
  private history: HistoryStack<BoardDocument> | null = null
  private viewMap: StoredViewMap = {}
  private view: BoardViewState = defaultViewState()

  private syncState: 'live' | 'syncing' | 'error' = 'syncing'
  private toast: { kind: 'info' | 'success' | 'error'; text: string } | null = null
  private promptPreview: string | null = null
  private showNewBoardSheet = false
  private showNewModelSheet = false

  private pulsingNodeIds = new Set<string>()
  private pulseTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private saveViewTimer: ReturnType<typeof setTimeout> | null = null
  private visibilityTimer: ReturnType<typeof setInterval> | null = null

  private modelReports = new Map<string, ExplorationReport>()
  private debuggerModelId: string | null = null
  private debugHistory: DebugHistoryEntry[] = []

  private mindSvgHost: HTMLElement | null = null
  private stateSvgHost: HTMLElement | null = null

  constructor(root: HTMLElement, orca: OrcaFrameApi) {
    this.root = root
    this.orca = orca
  }

  async init(): Promise<void> {
    this.orca.on('theme', ({ colorScheme }) => {
      document.documentElement.classList.toggle('light', colorScheme === 'light')
      document.documentElement.classList.toggle('dark', colorScheme === 'dark')
    })

    this.orca.plugin.on('boards.changed', (payload) => {
      this.boards = payload.boards
      this.activeSlug = payload.activeSlug
      this.render()
    })

    this.orca.plugin.on('board.changed', (payload) => {
      if (!this.board || payload.slug === this.board.id) {
        const isExternal = payload.source === 'external'
        this.applyIncomingBoard(payload.board, payload.changedNodeIds ?? [], isExternal)
      }
    })

    document.addEventListener('visibilitychange', () => {
      void this.notifyVisibility(!document.hidden)
    })
    window.addEventListener('pagehide', () => {
      void this.notifyVisibility(false)
    })

    await this.loadViewMap()
    await this.notifyVisibility(!document.hidden)
    this.visibilityTimer = setInterval(() => {
      if (!document.hidden) {
        void this.notifyVisibility(true)
      }
    }, 20_000)

    await this.loadInitialBoard()
  }

  private async notifyVisibility(visible: boolean): Promise<void> {
    try {
      await this.orca.plugin.request('panel.visibility', {
        visible: Boolean(visible),
        activeSlug: this.board?.id ?? this.activeSlug ?? null
      })
    } catch {
      // ignore transient startup visibility errors
    }
  }

  private async loadViewMap(): Promise<void> {
    try {
      const stored = await this.orca.storage.get(VIEW_STORAGE_KEY)
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        this.viewMap = stored as unknown as StoredViewMap
      }
    } catch {
      this.viewMap = {}
    }
  }

  private restoreViewForBoard(board: BoardDocument): void {
    const saved = this.viewMap[board.id]
    this.view = saved ? { ...defaultViewState(), ...saved } : defaultViewState()
    if (!this.view.selectedNodeId || !board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
      this.view.selectedNodeId = board.nodes[0]?.id ?? null
    }
    if (
      !this.view.selectedModelId ||
      !board.tlaModels.some((m) => m.id === this.view.selectedModelId)
    ) {
      this.view.selectedModelId = board.tlaModels[0]?.id ?? null
    }
  }

  private schedulePersistView(): void {
    if (!this.board) return
    this.viewMap[this.board.id] = { ...this.view }
    if (this.saveViewTimer) clearTimeout(this.saveViewTimer)
    this.saveViewTimer = setTimeout(() => {
      this.saveViewTimer = null
      void this.orca.storage
        .set(VIEW_STORAGE_KEY, sanitizeJsonPayload(this.viewMap))
        .catch(() => {})
    }, 200)
  }

  private setToast(kind: 'info' | 'success' | 'error', text: string): void {
    this.toast = { kind, text }
    this.render()
  }

  private async loadInitialBoard(): Promise<void> {
    this.syncState = 'syncing'
    this.render()
    try {
      const list = await this.orca.plugin.request('boards.list')
      this.boards = list.boards
      this.activeSlug = list.activeSlug
      const loadInput: BoardLoadInput = list.activeSlug ? { slug: list.activeSlug } : {}
      const loaded = await this.orca.plugin.request('board.load', loadInput)
      this.activeSlug = loaded.activeSlug
      this.setBoard(loaded.board, true)
      const refreshedList = await this.orca.plugin.request('boards.list')
      this.boards = refreshedList.boards
      this.syncState = 'live'
      this.render()
    } catch (err) {
      this.syncState = 'error'
      this.setToast('error', `Failed to load board: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async switchBoard(slug: string): Promise<void> {
    this.syncState = 'syncing'
    this.render()
    try {
      const res = await this.orca.plugin.request('board.setActive', { slug })
      this.activeSlug = res.activeSlug
      this.setBoard(res.board, true)
      this.syncState = 'live'
      this.render()
    } catch (err) {
      this.syncState = 'error'
      this.setToast('error', `Unable to switch board: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private setBoard(board: BoardDocument, resetHistory: boolean): void {
    this.board = board
    if (resetHistory || !this.history) {
      this.history = createHistory(board, 40)
    } else if (this.history.present.revision !== board.revision) {
      this.history = pushHistory(this.history, board)
    }
    this.restoreViewForBoard(board)
    this.recomputeReports()
    this.resetDebuggerIfNeeded()
  }

  private applyIncomingBoard(
    board: BoardDocument,
    changedNodeIds: string[],
    isExternal: boolean
  ): void {
    const prevRev = this.board?.revision
    this.board = board
    if (!this.history || this.history.present.id !== board.id) {
      this.history = createHistory(board, 40)
    } else if (prevRev !== board.revision) {
      this.history = pushHistory(this.history, board)
    }

    if (!this.view.selectedNodeId || !board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
      this.view.selectedNodeId = board.nodes[0]?.id ?? null
    }
    if (
      !this.view.selectedModelId ||
      !board.tlaModels.some((m) => m.id === this.view.selectedModelId)
    ) {
      this.view.selectedModelId = board.tlaModels[0]?.id ?? null
    }

    if (isExternal && changedNodeIds.length > 0) {
      for (const id of changedNodeIds) {
        this.triggerNodePulse(id)
      }
      this.toast = {
        kind: 'info',
        text: `Live sync: updated ${changedNodeIds.length} branch${changedNodeIds.length === 1 ? '' : 'es'} (rev ${board.revision}).`
      }
    }

    this.recomputeReports()
    this.resetDebuggerIfNeeded()
    this.syncState = 'live'
    this.render()
  }

  private triggerNodePulse(nodeId: string): void {
    this.pulsingNodeIds.add(nodeId)
    const existing = this.pulseTimers.get(nodeId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pulsingNodeIds.delete(nodeId)
      this.pulseTimers.delete(nodeId)
      this.render()
    }, 3000)
    this.pulseTimers.set(nodeId, timer)
  }

  private recomputeReports(): void {
    this.modelReports.clear()
    if (!this.board) return
    for (const model of this.board.tlaModels) {
      this.modelReports.set(model.id, exploreModel(model))
    }
  }

  private getSelectedModel(): TlaModel | null {
    if (!this.board || !this.view.selectedModelId) return null
    return this.board.tlaModels.find((m) => m.id === this.view.selectedModelId) ?? null
  }

  private resetDebuggerIfNeeded(force = false): void {
    const model = this.getSelectedModel()
    if (!model) {
      this.debuggerModelId = null
      this.debugHistory = []
      return
    }
    if (force || this.debuggerModelId !== model.id || this.debugHistory.length === 0) {
      const initState: TlaState = {}
      for (const v of model.variables) initState[v.name] = v.initial
      this.debuggerModelId = model.id
      this.debugHistory = [{ actionName: 'Init', diffs: [], state: initState }]
    }
  }

  private async runOps(ops: BoardOp[], successMsg?: string): Promise<boolean> {
    if (!this.board) return false
    this.syncState = 'syncing'
    this.render()
    try {
      const cleanOps = sanitizeJsonPayload(ops) as unknown as BoardOp[]
      const res = await this.orca.plugin.request('board.applyOps', {
        slug: this.board.id,
        expectedRevision: this.board.revision,
        ops: cleanOps
      })
      this.board = res.board
      this.history = this.history
        ? pushHistory(this.history, res.board)
        : createHistory(res.board, 40)
      if (!this.board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
        this.view.selectedNodeId = this.board.nodes[0]?.id ?? null
      }
      if (!this.board.tlaModels.some((m) => m.id === this.view.selectedModelId)) {
        this.view.selectedModelId = this.board.tlaModels[0]?.id ?? null
      }
      this.recomputeReports()
      this.resetDebuggerIfNeeded(res.changedModelIds.length > 0)
      this.syncState = 'live'
      if (successMsg) this.toast = { kind: 'success', text: successMsg }
      this.schedulePersistView()
      this.render()
      return true
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'conflict') {
        this.toast = {
          kind: 'error',
          text: 'Board changed externally (revision conflict). Reloading latest snapshot…'
        }
        await this.loadInitialBoard()
      } else {
        this.syncState = 'error'
        this.setToast('error', err instanceof Error ? err.message : String(err))
      }
      return false
    }
  }

  private async applyHistoryBoard(target: BoardDocument): Promise<void> {
    if (!this.board) return
    // Sync snapshot by replacing nodes/links/models cleanly via ops is complex; instead compute targeted ops
    // For title/mode + nodes/models delta, rebuild cleanly:
    const ops: BoardOp[] = []
    if (target.title !== this.board.title) ops.push({ op: 'setTitle', title: target.title })
    if (target.mode !== this.board.mode) ops.push({ op: 'setMode', mode: target.mode })

    const curNodeIds = new Set(this.board.nodes.map((n) => n.id))
    const targetNodeIds = new Set(target.nodes.map((n) => n.id))

    // Add missing nodes (BFS order from roots so parents exist first)
    const remaining = target.nodes.filter((n) => !curNodeIds.has(n.id))
    let guard = 0
    while (remaining.length > 0 && guard < 1000) {
      guard++
      const idx = remaining.findIndex(
        (n) => n.parentId !== null && (curNodeIds.has(n.parentId) || !remaining.some((r) => r.id === n.parentId))
      )
      if (idx < 0) break
      const n = remaining.splice(idx, 1)[0]
      if (n.parentId !== null) {
        ops.push({
          op: 'addNode',
          id: n.id,
          parentId: n.parentId,
          label: n.label,
          summary: n.summary,
          kind: n.kind,
          source: n.source
        })
        curNodeIds.add(n.id)
      }
    }

    // Update modified nodes
    const curNodeMap = new Map(this.board.nodes.map((n) => [n.id, n]))
    for (const tn of target.nodes) {
      const cn = curNodeMap.get(tn.id)
      if (!cn) continue
      if (cn.parentId !== tn.parentId && tn.parentId !== null) {
        ops.push({ op: 'reparentNode', id: tn.id, newParentId: tn.parentId })
      }
      if (cn.label !== tn.label || cn.summary !== tn.summary || cn.kind !== tn.kind) {
        ops.push({
          op: 'updateNode',
          id: tn.id,
          label: tn.label,
          summary: tn.summary,
          kind: tn.kind
        })
      }
    }

    // Delete extra nodes (leaves first)
    const toDelete = this.board.nodes.filter((n) => !targetNodeIds.has(n.id) && n.parentId !== null)
    for (const dn of toDelete.reverse()) {
      ops.push({ op: 'deleteNode', id: dn.id, deleteSubtree: false })
    }

    // Sync TLA+ models
    const targetModelIds = new Set(target.tlaModels.map((m) => m.id))
    for (const tm of target.tlaModels) {
      const cm = this.board.tlaModels.find((m) => m.id === tm.id)
      if (!cm || JSON.stringify(cm) !== JSON.stringify(tm)) {
        ops.push({ op: 'upsertTlaModel', model: tm })
      }
    }
    for (const cm of this.board.tlaModels) {
      if (!targetModelIds.has(cm.id)) {
        ops.push({ op: 'deleteTlaModel', modelId: cm.id })
      }
    }

    if (ops.length === 0) return

    try {
      const cleanOps = sanitizeJsonPayload(ops) as unknown as BoardOp[]
      const res = await this.orca.plugin.request('board.applyOps', {
        slug: this.board.id,
        expectedRevision: this.board.revision,
        ops: cleanOps
      })
      this.board = res.board
      this.recomputeReports()
      this.resetDebuggerIfNeeded(true)
      this.render()
    } catch (err) {
      this.setToast('error', `History step failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async handleUndo(): Promise<void> {
    if (!this.history || !canUndo(this.history)) return
    const next = undoHistory(this.history)
    this.history = next
    await this.applyHistoryBoard(next.present)
  }

  private async handleRedo(): Promise<void> {
    if (!this.history || !canRedo(this.history)) return
    const next = redoHistory(this.history)
    this.history = next
    await this.applyHistoryBoard(next.present)
  }

  private async copyText(text: string, label: string): Promise<void> {
    let copied = false
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text)
        copied = true
      } catch {
        copied = false
      }
    }
    if (copied) {
      this.promptPreview = text
      this.setToast('success', `${label} copied to clipboard.`)
    } else {
      this.promptPreview = text
      this.setToast('info', `${label} ready below (select & copy).`)
    }
  }

  private async exportTlaFile(kind: 'tla' | 'cfg'): Promise<void> {
    const model = this.getSelectedModel()
    if (!this.board || !model) return
    const bundle = compileToTla(model)
    const fileName = kind === 'tla' ? bundle.tlaFileName : bundle.cfgFileName
    const content = kind === 'tla' ? bundle.tla : bundle.cfg

    if (this.orca.files && typeof this.orca.files.saveAs === 'function') {
      try {
        const res = await this.orca.files.saveAs({
          suggestedName: fileName,
          mimeType: 'text/plain',
          data: content
        })
        if (res.status === 'saved') {
          this.setToast('success', `Saved ${fileName}.`)
          return
        }
        this.setToast('info', `Save cancelled for ${fileName}.`)
        return
      } catch {
        // Fall through to copy fallback
      }
    }
    await this.copyText(content, fileName)
  }

  private centerOnMindNode(nodeId: string, layout: MindMapLayout): void {
    const target = layout.nodes.find((n) => n.id === nodeId)
    if (!target || !this.mindSvgHost) return
    const rect = this.mindSvgHost.getBoundingClientRect()
    const cx = target.x + target.width / 2
    const cy = target.y + target.height / 2
    this.view.panX = rect.width / 2 - cx * this.view.zoom
    this.view.panY = rect.height / 2 - cy * this.view.zoom
    this.schedulePersistView()
    this.render()
  }

  private async promoteBranchToTla(node: MindMapNode): Promise<void> {
    if (!this.board) return
    const modelId = `m-${node.id.replace(/[^a-zA-Z0-9_-]/g, '')}-${this.board.tlaModels.length + 1}`
    const modName = toTlaModuleName(node.label)
    const children = this.board.nodes.filter((n) => n.parentId === node.id)
    const actions: TlaAction[] =
      children.length > 0
        ? children.slice(0, 6).map((c, idx) => ({
            id: `act-${idx + 1}`,
            name: toTlaModuleName(c.label) || `Step${idx + 1}`,
            guard: 'phase = "start"',
            updates: { phase: `"${c.id}"`, steps: 'steps + 1' },
            sourceNodeId: c.id
          }))
        : [
            {
              id: 'act-progress',
              name: 'Advance',
              guard: 'phase = "start"',
              updates: { phase: '"done"', steps: 'steps + 1' }
            }
          ]
    const allowedPhases = [
      'start',
      ...(children.length > 0 ? children.slice(0, 6).map((c) => c.id) : ['done'])
    ]
    const newModel: TlaModel = {
      id: modelId,
      name: node.label,
      moduleName: modName,
      sourceNodeId: node.id,
      variables: [
        { name: 'phase', initial: 'start', allowedValues: allowedPhases },
        { name: 'steps', initial: 0, allowedValues: [0, 1, 2, 3, 4] }
      ],
      actions,
      invariants: [
        { id: 'inv-steps', name: 'BoundedSteps', expr: 'steps <= 4' }
      ],
      goals: [
        {
          id: 'goal-left-start',
          name: 'ProgressMade',
          expr: 'phase /= "start"'
        }
      ],
      terminalExpr: 'phase /= "start"',
      maxStates: DEFAULT_TLA_STATES
    }

    const ok = await this.runOps(
      [
        { op: 'upsertTlaModel', model: newModel },
        { op: 'setMode', mode: 'tla' }
      ],
      `Promoted "${node.label}" to TLA+ model "${modName}".`
    )
    if (ok) {
      this.view.selectedModelId = modelId
      this.view.activeLens = 'counterexample'
      this.resetDebuggerIfNeeded(true)
      this.schedulePersistView()
      this.render()
    }
  }

  // -------------------------------------------------------------------------
  // Render Root
  // -------------------------------------------------------------------------

  private render(): void {
    const frag = document.createDocumentFragment()
    frag.appendChild(this.renderTopBar())

    if (this.toast) {
      const bar = el('div', `bm-toast ${this.toast.kind}`)
      bar.appendChild(el('span', undefined, this.toast.text))
      const closeBtn = el('button', 'bm-btn bm-btn-sm', '×')
      closeBtn.addEventListener('click', () => {
        this.toast = null
        this.render()
      })
      bar.appendChild(closeBtn)
      frag.appendChild(bar)
    }

    if (this.showNewBoardSheet) {
      frag.appendChild(this.renderNewBoardSheet())
    }

    if (this.promptPreview) {
      frag.appendChild(this.renderPromptPreview())
    }

    if (!this.board) {
      frag.appendChild(el('div', 'bm-empty', 'Loading Branch Map…'))
    } else if (this.board.mode === 'mindmap') {
      frag.appendChild(this.renderMindMapView(this.board))
    } else {
      frag.appendChild(this.renderTlaView(this.board))
    }

    this.root.replaceChildren(frag)
  }

  private renderTopBar(): HTMLElement {
    const bar = el('div', 'bm-topbar')

    const picker = el('select', 'bm-select bm-board-select')
    picker.setAttribute('aria-label', 'Select board')
    for (const b of this.boards) {
      const opt = el('option', undefined, `${b.title} (${b.nodeCount})`)
      opt.value = b.id
      if (this.board && b.id === this.board.id) opt.selected = true
      picker.appendChild(opt)
    }
    picker.addEventListener('change', () => {
      if (picker.value) void this.switchBoard(picker.value)
    })
    bar.appendChild(picker)

    const newBtn = el('button', 'bm-btn', '+ New Board')
    newBtn.addEventListener('click', () => {
      this.showNewBoardSheet = !this.showNewBoardSheet
      this.render()
    })
    bar.appendChild(newBtn)

    // Mode switch
    const seg = el('div', 'bm-segmented')
    const mindBtn = el(
      'button',
      `bm-seg-btn${this.board?.mode === 'mindmap' ? ' active' : ''}`,
      'Mind Map'
    )
    mindBtn.addEventListener('click', () => {
      if (this.board && this.board.mode !== 'mindmap') {
        void this.runOps([{ op: 'setMode', mode: 'mindmap' }])
      }
    })
    const tlaBtn = el(
      'button',
      `bm-seg-btn${this.board?.mode === 'tla' ? ' active' : ''}`,
      `TLA+${this.board && this.board.tlaModels.length > 0 ? ` (${this.board.tlaModels.length})` : ''}`
    )
    tlaBtn.addEventListener('click', () => {
      if (this.board && this.board.mode !== 'tla') {
        void this.runOps([{ op: 'setMode', mode: 'tla' }])
      }
    })
    seg.appendChild(mindBtn)
    seg.appendChild(tlaBtn)
    bar.appendChild(seg)

    const undoBtn = el('button', 'bm-btn bm-btn-sm', '↶')
    undoBtn.title = 'Undo'
    undoBtn.disabled = !this.history || !canUndo(this.history)
    undoBtn.addEventListener('click', () => void this.handleUndo())
    bar.appendChild(undoBtn)

    const redoBtn = el('button', 'bm-btn bm-btn-sm', '↷')
    redoBtn.title = 'Redo'
    redoBtn.disabled = !this.history || !canRedo(this.history)
    redoBtn.addEventListener('click', () => void this.handleRedo())
    bar.appendChild(redoBtn)

    bar.appendChild(el('div', 'bm-spacer'))

    const pill = el('div', 'bm-sync-pill')
    const dot = el(
      'span',
      `bm-sync-dot${this.syncState === 'syncing' ? ' syncing' : this.syncState === 'error' ? ' error' : ''}`
    )
    pill.appendChild(dot)
    pill.appendChild(
      el(
        'span',
        undefined,
        this.board ? `rev ${this.board.revision}` : this.syncState
      )
    )
    bar.appendChild(pill)

    return bar
  }

  private renderNewBoardSheet(): HTMLElement {
    const sheet = el('div', 'bm-sheet')
    sheet.appendChild(el('strong', undefined, 'Create New Brainstorm Board'))

    const row = el('div', 'bm-row')
    const titleInput = el('input', 'bm-input')
    titleInput.placeholder = 'Board title (e.g. Auth Session Flow)'
    titleInput.style.flex = '1'
    row.appendChild(titleInput)

    const templateSel = el('select', 'bm-select')
    for (const [val, lbl] of [
      ['blank', 'Blank Mind Map'],
      ['retry-queue', 'Starter: Retry Queue (TLA+)'],
      ['worker-lock', 'Starter: Worker Lock (TLA+)']
    ] as const) {
      const opt = el('option', undefined, lbl)
      opt.value = val
      templateSel.appendChild(opt)
    }
    row.appendChild(templateSel)

    const createBtn = el('button', 'bm-btn bm-btn-primary', 'Create')
    createBtn.addEventListener('click', async () => {
      const title = titleInput.value.trim()
      if (!title) {
        this.setToast('error', 'Please enter a board title.')
        return
      }
      try {
        const res = await this.orca.plugin.request('board.create', {
          title,
          template: templateSel.value as StarterTemplateId
        })
        this.boards = res.boards
        this.activeSlug = res.activeSlug
        this.showNewBoardSheet = false
        this.setBoard(res.board, true)
        this.setToast('success', `Created board "${res.board.id}".`)
      } catch (err) {
        this.setToast('error', err instanceof Error ? err.message : String(err))
      }
    })
    row.appendChild(createBtn)

    const cancelBtn = el('button', 'bm-btn', 'Cancel')
    cancelBtn.addEventListener('click', () => {
      this.showNewBoardSheet = false
      this.render()
    })
    row.appendChild(cancelBtn)

    sheet.appendChild(row)
    return sheet
  }

  private renderPromptPreview(): HTMLElement {
    const sheet = el('div', 'bm-sheet')
    const head = el('div', 'bm-drawer-header')
    head.appendChild(el('strong', undefined, 'Agent Focus Prompt (Ancestry Breadcrumb)'))
    const closeBtn = el('button', 'bm-btn bm-btn-sm', 'Close')
    closeBtn.addEventListener('click', () => {
      this.promptPreview = null
      this.render()
    })
    head.appendChild(closeBtn)
    sheet.appendChild(head)

    const area = el('textarea', 'bm-textarea bm-code')
    area.rows = 5
    area.readOnly = true
    area.value = this.promptPreview ?? ''
    sheet.appendChild(area)
    return sheet
  }

  // -------------------------------------------------------------------------
  // Mind Map View
  // -------------------------------------------------------------------------

  private renderMindMapView(board: BoardDocument): HTMLElement {
    const container = el('div', 'bm-tla-wrap')
    const collapsedSet = new Set(this.view.collapsedIds)
    const layout = layoutMindMap(board.nodes, board.links, collapsedSet)

    const main = el('div', 'bm-main')

    if (this.view.indexOpen) {
      main.appendChild(this.renderQuickBranchIndex(board, layout))
    }

    const canvasWrap = el('div', 'bm-canvas-wrap')
    this.mindSvgHost = canvasWrap

    // Left toggle for Quick Branch Index
    const leftControls = el('div', 'bm-canvas-controls-left')
    const toggleIdxBtn = el(
      'button',
      'bm-btn bm-btn-sm',
      this.view.indexOpen ? '◧ Hide Index' : '◧ Index'
    )
    toggleIdxBtn.addEventListener('click', () => {
      this.view.indexOpen = !this.view.indexOpen
      this.schedulePersistView()
      this.render()
    })
    leftControls.appendChild(toggleIdxBtn)
    canvasWrap.appendChild(leftControls)

    // Right zoom/fit controls
    const controls = el('div', 'bm-canvas-controls')
    const zoomOut = el('button', 'bm-btn bm-btn-sm', '−')
    zoomOut.addEventListener('click', () => {
      this.view.zoom = Math.max(0.35, Number((this.view.zoom - 0.15).toFixed(2)))
      this.schedulePersistView()
      this.render()
    })
    const zoomReset = el('button', 'bm-btn bm-btn-sm', `${Math.round(this.view.zoom * 100)}%`)
    zoomReset.addEventListener('click', () => {
      this.view.panX = 20
      this.view.panY = 20
      this.view.zoom = 1
      this.schedulePersistView()
      this.render()
    })
    const zoomIn = el('button', 'bm-btn bm-btn-sm', '+')
    zoomIn.addEventListener('click', () => {
      this.view.zoom = Math.min(2.2, Number((this.view.zoom + 0.15).toFixed(2)))
      this.schedulePersistView()
      this.render()
    })
    controls.appendChild(zoomOut)
    controls.appendChild(zoomReset)
    controls.appendChild(zoomIn)
    canvasWrap.appendChild(controls)

    const svg = this.renderMindMapSvg(layout)
    this.attachPanZoom(canvasWrap, svg, 'mindmap')
    canvasWrap.appendChild(svg)

    main.appendChild(canvasWrap)
    container.appendChild(main)

    const selectedNode =
      board.nodes.find((n) => n.id === this.view.selectedNodeId) ?? board.nodes[0] ?? null
    if (selectedNode) {
      container.appendChild(this.renderNodeInspector(board, selectedNode))
    }

    return container
  }

  private renderQuickBranchIndex(board: BoardDocument, layout: MindMapLayout): HTMLElement {
    const sidebar = el('aside', 'bm-index')
    const head = el('div', 'bm-index-head')
    head.appendChild(el('strong', undefined, `Branches (${board.nodes.length})`))

    const filters = el('div', 'bm-filter-row')
    for (const f of ['all', 'decision', 'question', 'parked'] as const) {
      const chip = el('button', `bm-chip${this.view.indexFilter === f ? ' active' : ''}`, f)
      chip.addEventListener('click', () => {
        this.view.indexFilter = f
        this.schedulePersistView()
        this.render()
      })
      filters.appendChild(chip)
    }
    head.appendChild(filters)
    sidebar.appendChild(head)

    const list = el('div', 'bm-index-list')
    const matching = board.nodes.filter((n) =>
      this.view.indexFilter === 'all' ? true : n.kind === this.view.indexFilter
    )

    if (matching.length === 0) {
      list.appendChild(el('div', 'bm-empty', `No ${this.view.indexFilter} branches yet.`))
    } else {
      for (const n of matching) {
        const item = el(
          'button',
          `bm-index-item${this.view.selectedNodeId === n.id ? ' selected' : ''}`
        )
        item.appendChild(el('span', 'bm-index-item-title', n.label))
        item.appendChild(
          el('span', 'bm-index-item-meta', `${n.kind} · ${n.source}${n.id ? ` · ${n.id}` : ''}`)
        )
        item.addEventListener('click', () => {
          this.view.selectedNodeId = n.id
          // Auto-expand any collapsed ancestor so the clicked node is visible
          let cur: MindMapNode | undefined = n
          let changed = false
          const set = new Set(this.view.collapsedIds)
          while (cur && cur.parentId) {
            if (set.delete(cur.parentId)) changed = true
            cur = board.nodes.find((x) => x.id === cur!.parentId)
          }
          if (changed) this.view.collapsedIds = [...set]
          const freshLayout = changed
            ? layoutMindMap(board.nodes, board.links, new Set(this.view.collapsedIds))
            : layout
          this.centerOnMindNode(n.id, freshLayout)
        })
        list.appendChild(item)
      }
    }

    sidebar.appendChild(list)
    return sidebar
  }

  private renderMindMapSvg(layout: MindMapLayout): SVGSVGElement {
    const svg = svgEl('svg', { class: 'bm-svg' })
    const viewport = svgEl('g', {
      'data-viewport': '1',
      transform: `translate(${this.view.panX}, ${this.view.panY}) scale(${this.view.zoom})`
    })

    // Tree edges (smooth cubic curves)
    for (const edge of layout.edges) {
      const midX = (edge.x1 + edge.x2) / 2
      const d = `M ${edge.x1} ${edge.y1} C ${midX} ${edge.y1}, ${midX} ${edge.y2}, ${edge.x2} ${edge.y2}`
      viewport.appendChild(svgEl('path', { d, class: 'bm-edge' }))
    }

    // Cross-branch links
    for (const cl of layout.crossLinks) {
      const midX = (cl.x1 + cl.x2) / 2
      const midY = (cl.y1 + cl.y2) / 2 - 28
      const d = `M ${cl.x1} ${cl.y1} Q ${midX} ${midY}, ${cl.x2} ${cl.y2}`
      viewport.appendChild(svgEl('path', { d, class: 'bm-cross-edge' }))
      if (cl.link.label) {
        viewport.appendChild(
          svgEl(
            'text',
            { x: midX, y: midY - 4, class: 'bm-state-edge-label', 'text-anchor': 'middle' },
            truncateText(cl.link.label, 24)
          )
        )
      }
    }

    // Nodes
    for (const item of layout.nodes) {
      const isSelected = this.view.selectedNodeId === item.id
      const isPulsing = this.pulsingNodeIds.has(item.id)
      const g = svgEl('g', {
        class: `bm-node-group kind-${item.node.kind}${isSelected ? ' selected' : ''}${isPulsing ? ' node-pulse' : ''}`,
        transform: `translate(${item.x}, ${item.y})`
      })

      g.appendChild(
        svgEl('rect', {
          class: 'bm-node-rect',
          width: item.width,
          height: item.height
        })
      )

      g.appendChild(
        svgEl(
          'text',
          { class: 'bm-node-label', x: 12, y: 24 },
          truncateText(item.node.label, 25)
        )
      )

      const metaLine = `${item.node.kind} · ${item.node.source}`
      g.appendChild(
        svgEl('text', { class: 'bm-node-meta', x: 12, y: 42 }, metaLine)
      )

      if (item.node.summary) {
        g.appendChild(
          svgEl(
            'text',
            { class: 'bm-node-meta', x: 12, y: 55 },
            truncateText(item.node.summary, 30)
          )
        )
      }

      g.addEventListener('click', (ev) => {
        ev.stopPropagation()
        this.view.selectedNodeId = item.id
        this.schedulePersistView()
        this.render()
      })

      if (item.hasChildren) {
        const btn = svgEl('g', {
          class: 'bm-collapse-btn',
          transform: `translate(${item.width}, ${item.height / 2})`
        })
        btn.appendChild(svgEl('circle', { class: 'bm-collapse-circle', r: 10 }))
        btn.appendChild(
          svgEl(
            'text',
            { class: 'bm-collapse-text', x: 0, y: 0 },
            item.collapsed ? `+${item.hiddenDescendantCount}` : '−'
          )
        )
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          const set = new Set(this.view.collapsedIds)
          if (set.has(item.id)) set.delete(item.id)
          else set.add(item.id)
          this.view.collapsedIds = [...set]
          this.schedulePersistView()
          this.render()
        })
        g.appendChild(btn)
      }

      viewport.appendChild(g)
    }

    svg.appendChild(viewport)
    return svg
  }

  private renderNodeInspector(board: BoardDocument, node: MindMapNode): HTMLElement {
    const drawer = el('section', 'bm-drawer')

    const header = el('div', 'bm-drawer-header')
    const left = el('div', 'bm-row')
    left.appendChild(el('strong', undefined, 'Branch Inspector'))
    left.appendChild(el('span', 'bm-badge accent', node.id))
    left.appendChild(el('span', 'bm-badge', node.source))
    header.appendChild(left)

    const actions = el('div', 'bm-row')
    const focusBtn = el('button', 'bm-btn bm-btn-primary bm-btn-sm', 'Focus Branch')
    focusBtn.title = 'Copy token-efficient Ancestry Breadcrumb Prompt for your agent'
    focusBtn.addEventListener('click', async () => {
      try {
        const res = await this.orca.plugin.request('board.focusPrompt', {
          slug: board.id,
          nodeId: node.id
        })
        await this.copyText(res.prompt, 'Focus Branch prompt')
      } catch (err) {
        this.setToast('error', err instanceof Error ? err.message : String(err))
      }
    })
    actions.appendChild(focusBtn)

    const promoteBtn = el('button', 'bm-btn bm-btn-sm', 'Promote → TLA+')
    promoteBtn.addEventListener('click', () => void this.promoteBranchToTla(node))
    actions.appendChild(promoteBtn)

    if (node.parentId !== null) {
      const delBtn = el('button', 'bm-btn bm-btn-danger bm-btn-sm', 'Prune')
      delBtn.addEventListener('click', () => {
        void this.runOps(
          [{ op: 'deleteNode', id: node.id, deleteSubtree: true }],
          `Pruned "${node.label}".`
        )
      })
      actions.appendChild(delBtn)
    }

    header.appendChild(actions)
    drawer.appendChild(header)

    // Edit fields
    const editRow = el('div', 'bm-row')
    const labelInput = el('input', 'bm-input')
    labelInput.value = node.label
    labelInput.style.flex = '2'
    labelInput.placeholder = 'Branch label'

    const kindSelect = el('select', 'bm-select')
    for (const k of NODE_KINDS) {
      if (k === 'root' && node.parentId !== null) continue
      const opt = el('option', undefined, k)
      opt.value = k
      if (node.kind === k) opt.selected = true
      kindSelect.appendChild(opt)
    }
    if (node.parentId === null) kindSelect.disabled = true

    const saveBtn = el('button', 'bm-btn bm-btn-sm', 'Save')
    saveBtn.addEventListener('click', () => {
      const nextLabel = labelInput.value.trim()
      if (!nextLabel) return
      void this.runOps(
        [
          {
            op: 'updateNode',
            id: node.id,
            label: nextLabel,
            summary: summaryInput.value,
            kind: kindSelect.value as NodeKind,
            source: 'user'
          }
        ],
        'Saved branch.'
      )
    })

    editRow.appendChild(labelInput)
    editRow.appendChild(kindSelect)
    editRow.appendChild(saveBtn)
    drawer.appendChild(editRow)

    const summaryInput = el('textarea', 'bm-textarea')
    summaryInput.rows = 2
    summaryInput.value = node.summary
    summaryInput.placeholder = 'Concise summary or reasoning for this branch…'
    drawer.appendChild(summaryInput)

    // Quick add child row
    const addRow = el('div', 'bm-row')
    const childInput = el('input', 'bm-input')
    childInput.placeholder = `Add child under "${truncateText(node.label, 24)}"…`
    childInput.style.flex = '1'

    const childKind = el('select', 'bm-select')
    for (const k of ['idea', 'question', 'decision', 'pro', 'con', 'parked'] as const) {
      const opt = el('option', undefined, k)
      opt.value = k
      childKind.appendChild(opt)
    }

    const addChildBtn = el('button', 'bm-btn bm-btn-sm', '+ Add Child')
    const submitChild = () => {
      const label = childInput.value.trim()
      if (!label) return
      void this.runOps(
        [
          {
            op: 'addNode',
            parentId: node.id,
            label,
            kind: childKind.value as Exclude<NodeKind, 'root'>,
            source: 'user'
          }
        ],
        `Added "${label}".`
      )
    }
    addChildBtn.addEventListener('click', submitChild)
    childInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitChild()
    })

    addRow.appendChild(childInput)
    addRow.appendChild(childKind)
    addRow.appendChild(addChildBtn)
    drawer.appendChild(addRow)

    return drawer
  }

  // -------------------------------------------------------------------------
  // TLA+ View (Multi-model + 3 Lenses + Linter + Editor + Export)
  // -------------------------------------------------------------------------

  private renderTlaView(board: BoardDocument): HTMLElement {
    const wrap = el('div', 'bm-tla-wrap')

    // Subbar: Model switcher + Add model + Lens selector + Editor toggle + Export
    const subbar = el('div', 'bm-tla-subbar')

    const modelSel = el('select', 'bm-select')
    modelSel.setAttribute('aria-label', 'Select TLA+ model')
    for (const m of board.tlaModels) {
      const rep = this.modelReports.get(m.id)
      const statusTag = rep
        ? rep.violations.length > 0
          ? `✗ ${rep.violations.length} inv`
          : rep.deadlocks.length > 0
            ? `⚠ ${rep.deadlocks.length} dlk`
            : `✓ ${rep.stats.statesExplored}s`
        : ''
      const opt = el('option', undefined, `${m.name} (${statusTag})`)
      opt.value = m.id
      if (m.id === this.view.selectedModelId) opt.selected = true
      modelSel.appendChild(opt)
    }
    modelSel.addEventListener('change', () => {
      this.view.selectedModelId = modelSel.value
      this.resetDebuggerIfNeeded(true)
      this.schedulePersistView()
      this.render()
    })
    subbar.appendChild(modelSel)

    const addModelBtn = el('button', 'bm-btn bm-btn-sm', '+ Model')
    addModelBtn.addEventListener('click', () => {
      this.showNewModelSheet = !this.showNewModelSheet
      this.render()
    })
    subbar.appendChild(addModelBtn)

    // 3 View Lenses
    const lensSeg = el('div', 'bm-segmented')
    for (const [id, label] of [
      ['counterexample', 'Counterexample'],
      ['debugger', 'Debugger'],
      ['graph', 'State Graph']
    ] as const) {
      const b = el(
        'button',
        `bm-seg-btn${this.view.activeLens === id ? ' active' : ''}`,
        label
      )
      b.addEventListener('click', () => {
        this.view.activeLens = id
        this.schedulePersistView()
        this.render()
      })
      lensSeg.appendChild(b)
    }
    subbar.appendChild(lensSeg)

    const editToggle = el(
      'button',
      `bm-btn bm-btn-sm${this.view.editorOpen ? ' bm-btn-primary' : ''}`,
      this.view.editorOpen ? 'Hide Editor' : 'Edit Model'
    )
    editToggle.addEventListener('click', () => {
      this.view.editorOpen = !this.view.editorOpen
      this.schedulePersistView()
      this.render()
    })
    subbar.appendChild(editToggle)

    const exportTlaBtn = el('button', 'bm-btn bm-btn-sm', 'Export .tla')
    exportTlaBtn.addEventListener('click', () => void this.exportTlaFile('tla'))
    subbar.appendChild(exportTlaBtn)

    const exportCfgBtn = el('button', 'bm-btn bm-btn-sm', 'Export .cfg')
    exportCfgBtn.addEventListener('click', () => void this.exportTlaFile('cfg'))
    subbar.appendChild(exportCfgBtn)

    wrap.appendChild(subbar)

    if (this.showNewModelSheet) {
      wrap.appendChild(this.renderNewModelSheet(board))
    }

    const model = this.getSelectedModel()
    if (!model) {
      const empty = el('div', 'bm-empty')
      empty.appendChild(
        el(
          'p',
          undefined,
          'No TLA+ models on this board yet. Click "+ Model" above or promote any Mind Map branch.'
        )
      )
      wrap.appendChild(empty)
      return wrap
    }

    const report = this.modelReports.get(model.id) ?? exploreModel(model)

    if (this.view.activeLens === 'graph') {
      wrap.appendChild(this.renderTlaGraphLens(model, report))
    } else {
      const body = el('div', 'bm-tla-body')
      body.appendChild(this.renderTlaSummaryBar(board, model, report))

      if (report.lint.diagnostics.length > 0) {
        body.appendChild(this.renderLintCard(report))
      }

      if (this.view.activeLens === 'counterexample') {
        body.appendChild(this.renderCounterexampleLens(board, report))
      } else {
        body.appendChild(this.renderDebuggerLens(model, report))
      }

      wrap.appendChild(body)
    }

    if (this.view.editorOpen) {
      wrap.appendChild(this.renderModelEditor(board, model))
    }

    return wrap
  }

  private renderNewModelSheet(board: BoardDocument): HTMLElement {
    const sheet = el('div', 'bm-sheet')
    sheet.appendChild(el('strong', undefined, 'Add TLA+ Model'))

    const row = el('div', 'bm-row')
    const nameInput = el('input', 'bm-input')
    nameInput.placeholder = 'Model name (for blank template)'
    nameInput.style.flex = '1'

    const tpl = el('select', 'bm-select')
    for (const [v, l] of [
      ['retry-queue', 'Starter: Retry Queue'],
      ['worker-lock', 'Starter: Worker Lock'],
      ['blank', 'Blank Model']
    ] as const) {
      const opt = el('option', undefined, l)
      opt.value = v
      tpl.appendChild(opt)
    }

    const addBtn = el('button', 'bm-btn bm-btn-primary', 'Add')
    addBtn.addEventListener('click', async () => {
      let model: TlaModel
      const suffix = board.tlaModels.length + 1
      if (tpl.value === 'retry-queue' || tpl.value === 'worker-lock') {
        const starter = createStarterTlaModel(tpl.value)
        model = {
          ...starter,
          id: `${starter.id}-${suffix}`,
          name: nameInput.value.trim() || starter.name
        }
      } else {
        const name = nameInput.value.trim() || `Model ${suffix}`
        model = {
          id: `model-${suffix}`,
          name,
          moduleName: toTlaModuleName(name),
          variables: [{ name: 'state', initial: 'init', allowedValues: ['init', 'done'] }],
          actions: [
            {
              id: 'act-finish',
              name: 'Finish',
              guard: 'state = "init"',
              updates: { state: '"done"' }
            }
          ],
          invariants: [{ id: 'inv-1', name: 'ValidState', expr: 'state \\in {"init", "done"}' }],
          goals: [{ id: 'goal-1', name: 'ReachedDone', expr: 'state = "done"' }],
          terminalExpr: 'state = "done"',
          maxStates: DEFAULT_TLA_STATES
        }
      }
      const ok = await this.runOps(
        [{ op: 'upsertTlaModel', model }],
        `Added TLA+ model "${model.name}".`
      )
      if (ok) {
        this.showNewModelSheet = false
        this.view.selectedModelId = model.id
        this.resetDebuggerIfNeeded(true)
        this.schedulePersistView()
        this.render()
      }
    })

    const cancel = el('button', 'bm-btn', 'Cancel')
    cancel.addEventListener('click', () => {
      this.showNewModelSheet = false
      this.render()
    })

    row.appendChild(nameInput)
    row.appendChild(tpl)
    row.appendChild(addBtn)
    row.appendChild(cancel)
    sheet.appendChild(row)
    return sheet
  }

  private renderTlaSummaryBar(
    board: BoardDocument,
    model: TlaModel,
    report: ExplorationReport
  ): HTMLElement {
    const card = el('div', 'bm-card')
    const row = el('div', 'bm-row')
    row.appendChild(el('strong', undefined, `${model.name} (${model.moduleName})`))
    row.appendChild(el('span', 'bm-badge accent', `${report.stats.statesExplored} states`))
    row.appendChild(el('span', 'bm-badge', `${report.stats.transitionsExplored} transitions`))

    const invBadge = el(
      'span',
      `bm-badge ${report.violations.length > 0 ? 'err' : 'ok'}`,
      report.violations.length > 0
        ? `${report.violations.length} invariant failure${report.violations.length === 1 ? '' : 's'}`
        : 'Invariants OK'
    )
    row.appendChild(invBadge)

    const dlkBadge = el(
      'span',
      `bm-badge ${report.deadlocks.length > 0 ? 'warn' : 'ok'}`,
      report.deadlocks.length > 0
        ? `${report.deadlocks.length} deadlock${report.deadlocks.length === 1 ? '' : 's'}`
        : 'No deadlocks'
    )
    row.appendChild(dlkBadge)

    const reachedGoals = report.goals.filter((g) => g.reachable).length
    if (report.goals.length > 0) {
      row.appendChild(
        el(
          'span',
          `bm-badge ${reachedGoals === report.goals.length ? 'ok' : 'warn'}`,
          `Goals ${reachedGoals}/${report.goals.length}`
        )
      )
    }

    if (report.truncated) {
      row.appendChild(el('span', 'bm-badge warn', `Bounded (${report.truncationReason})`))
    }

    row.appendChild(el('div', 'bm-spacer'))

    const copyPromptBtn = el('button', 'bm-btn bm-btn-sm', 'Focus Model Prompt')
    copyPromptBtn.addEventListener('click', async () => {
      try {
        const res = await this.orca.plugin.request('board.focusPrompt', {
          slug: board.id,
          modelId: model.id
        })
        await this.copyText(res.prompt, 'TLA+ analysis prompt')
      } catch (err) {
        this.setToast('error', err instanceof Error ? err.message : String(err))
      }
    })
    row.appendChild(copyPromptBtn)

    card.appendChild(row)
    return card
  }

  private renderLintCard(report: ExplorationReport): HTMLElement {
    const hasErr = !report.lint.ok
    const card = el('div', `bm-card ${hasErr ? 'err' : 'warn'}`)
    card.appendChild(
      el('div', 'bm-card-title', hasErr ? 'Static Linter Errors' : 'Static Linter Warnings')
    )
    for (const d of report.lint.diagnostics) {
      const line = el('div', 'bm-code')
      const hint = d.suggestion ? ` — ${d.suggestion}` : ''
      line.textContent = `[${d.severity.toUpperCase()}] ${d.location}: ${d.message}${hint}`
      card.appendChild(line)
    }
    return card
  }

  private renderCounterexampleLens(
    _board: BoardDocument,
    report: ExplorationReport
  ): HTMLElement {
    const frag = el('div', 'bm-tla-body')
    frag.style.padding = '0'

    for (const warn of report.warnings) {
      const wCard = el('div', 'bm-card warn')
      wCard.appendChild(el('span', undefined, warn))
      frag.appendChild(wCard)
    }

    if (report.violations.length === 0 && report.deadlocks.length === 0 && report.lint.ok) {
      const okCard = el('div', 'bm-card ok')
      okCard.appendChild(
        el(
          'div',
          'bm-card-title',
          'All invariants hold across every explored state with zero deadlocks.'
        )
      )
      frag.appendChild(okCard)
    }

    for (const v of report.violations) {
      const card = el('div', 'bm-card err')
      const title = el('div', 'bm-card-title')
      title.appendChild(el('span', undefined, `Invariant Violated: ${v.invariantName}`))
      title.appendChild(el('span', 'bm-badge err', `State ${v.stateId}`))
      card.appendChild(title)

      if (v.trace.length === 0) {
        card.appendChild(el('div', 'bm-code', `Initial state s0: ${JSON.stringify(v.state)}`))
      } else {
        for (let i = 0; i < v.trace.length; i++) {
          const step = v.trace[i]
          const stepDiv = el('div', 'bm-trace-step')
          stepDiv.appendChild(
            el('strong', undefined, `${i + 1}. ${step.actionName} (${step.fromStateId} → ${step.toStateId})`)
          )
          stepDiv.appendChild(el('span', 'bm-diff-pill', formatDiffSummary(step.diffs)))
          card.appendChild(stepDiv)
        }
        card.appendChild(el('div', 'bm-code', `Failing state ${v.stateId}: ${JSON.stringify(v.state)}`))
      }
      frag.appendChild(card)
    }

    for (const d of report.deadlocks) {
      const card = el('div', 'bm-card warn')
      const title = el('div', 'bm-card-title')
      title.appendChild(el('span', undefined, `Deadlock at ${d.stateId}`))
      title.appendChild(el('span', 'bm-badge warn', '0 enabled actions'))
      card.appendChild(title)
      for (let i = 0; i < d.trace.length; i++) {
        const step = d.trace[i]
        const stepDiv = el('div', 'bm-trace-step')
        stepDiv.appendChild(
          el('strong', undefined, `${i + 1}. ${step.actionName} (${step.fromStateId} → ${step.toStateId})`)
        )
        stepDiv.appendChild(el('span', 'bm-diff-pill', formatDiffSummary(step.diffs)))
        card.appendChild(stepDiv)
      }
      card.appendChild(el('div', 'bm-code', `Deadlocked state: ${JSON.stringify(d.state)}`))
      frag.appendChild(card)
    }

    // Goals card
    if (report.goals.length > 0) {
      const gCard = el('div', 'bm-card')
      gCard.appendChild(el('div', 'bm-card-title', 'Goal Reachability'))
      for (const g of report.goals) {
        const row = el('div', 'bm-row')
        row.appendChild(
          el('span', `bm-badge ${g.reachable ? 'ok' : 'warn'}`, g.reachable ? 'Reachable' : 'Unreachable')
        )
        row.appendChild(el('strong', undefined, g.goalName))
        if (g.reachable) {
          row.appendChild(
            el('span', 'bm-index-item-meta', `via ${g.trace.length} step${g.trace.length === 1 ? '' : 's'} (${g.stateId})`)
          )
        }
        gCard.appendChild(row)
      }
      frag.appendChild(gCard)
    }

    // Dead actions card
    if (report.deadActions.length > 0) {
      const daCard = el('div', 'bm-card warn')
      daCard.appendChild(el('div', 'bm-card-title', 'Never-Enabled (Dead) Actions'))
      const row = el('div', 'bm-row')
      for (const a of report.deadActions) {
        row.appendChild(el('span', 'bm-badge warn', a.actionName))
      }
      daCard.appendChild(row)
      frag.appendChild(daCard)
    }

    return frag
  }

  private renderDebuggerLens(model: TlaModel, _report: ExplorationReport): HTMLElement {
    this.resetDebuggerIfNeeded()
    const current = this.debugHistory[this.debugHistory.length - 1]
    const enabled = getEnabledSteps(model, current.state)

    const wrap = el('div', 'bm-tla-body')
    wrap.style.padding = '0'

    const stateCard = el('div', 'bm-card')
    const head = el('div', 'bm-card-title')
    head.appendChild(
      el('span', undefined, `Step ${this.debugHistory.length - 1}: ${current.actionName}`)
    )
    const btns = el('div', 'bm-row')
    const backBtn = el('button', 'bm-btn bm-btn-sm', '← Back')
    backBtn.disabled = this.debugHistory.length <= 1
    backBtn.addEventListener('click', () => {
      if (this.debugHistory.length > 1) {
        this.debugHistory.pop()
        this.render()
      }
    })
    const resetBtn = el('button', 'bm-btn bm-btn-sm', 'Reset Init')
    resetBtn.addEventListener('click', () => {
      this.resetDebuggerIfNeeded(true)
      this.render()
    })
    btns.appendChild(backBtn)
    btns.appendChild(resetBtn)
    head.appendChild(btns)
    stateCard.appendChild(head)

    const varsBox = el('div', 'bm-code')
    varsBox.textContent = model.variables
      .map((v) => `${v.name} = ${JSON.stringify(current.state[v.name])}`)
      .join('\n')
    stateCard.appendChild(varsBox)
    wrap.appendChild(stateCard)

    const nextCard = el('div', 'bm-card')
    nextCard.appendChild(
      el('div', 'bm-card-title', `Enabled Actions (${enabled.length})`)
    )
    if (enabled.length === 0) {
      nextCard.appendChild(
        el('div', 'bm-empty', 'No actions enabled in this state (terminal or deadlock).')
      )
    } else {
      for (const step of enabled) {
        const btn = el('button', 'bm-btn')
        btn.style.justifyContent = 'space-between'
        btn.style.width = '100%'
        btn.appendChild(el('strong', undefined, `▶ ${step.actionName}`))
        btn.appendChild(el('span', 'bm-diff-pill', formatDiffSummary(step.diffs)))
        btn.addEventListener('click', () => {
          this.debugHistory.push({
            actionName: step.actionName,
            diffs: step.diffs,
            state: step.nextState
          })
          this.render()
        })
        nextCard.appendChild(btn)
      }
    }
    wrap.appendChild(nextCard)

    return wrap
  }

  private renderTlaGraphLens(_model: TlaModel, report: ExplorationReport): HTMLElement {
    const canvasWrap = el('div', 'bm-canvas-wrap')
    this.stateSvgHost = canvasWrap

    const controls = el('div', 'bm-canvas-controls')
    const zOut = el('button', 'bm-btn bm-btn-sm', '−')
    zOut.addEventListener('click', () => {
      this.view.tlaZoom = Math.max(0.35, Number((this.view.tlaZoom - 0.15).toFixed(2)))
      this.schedulePersistView()
      this.render()
    })
    const zReset = el('button', 'bm-btn bm-btn-sm', `${Math.round(this.view.tlaZoom * 100)}%`)
    zReset.addEventListener('click', () => {
      this.view.tlaPanX = 20
      this.view.tlaPanY = 20
      this.view.tlaZoom = 1
      this.schedulePersistView()
      this.render()
    })
    const zIn = el('button', 'bm-btn bm-btn-sm', '+')
    zIn.addEventListener('click', () => {
      this.view.tlaZoom = Math.min(2.2, Number((this.view.tlaZoom + 0.15).toFixed(2)))
      this.schedulePersistView()
      this.render()
    })
    controls.appendChild(zOut)
    controls.appendChild(zReset)
    controls.appendChild(zIn)
    canvasWrap.appendChild(controls)

    if (!report.lint.ok || report.states.length === 0) {
      canvasWrap.appendChild(
        el('div', 'bm-empty', 'Fix static lint errors to view the state graph.')
      )
      return canvasWrap
    }

    const layout: StateGraphLayout = layoutStateGraph(report)
    const svg = svgEl('svg', { class: 'bm-svg' })

    // Arrowhead marker
    const defs = svgEl('defs')
    const marker = svgEl('marker', {
      id: 'bm-arrow',
      viewBox: '0 0 10 10',
      refX: 9,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: 'auto-start-reverse'
    })
    marker.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--bm-muted)' }))
    defs.appendChild(marker)
    svg.appendChild(defs)

    const viewport = svgEl('g', {
      'data-viewport': '1',
      transform: `translate(${this.view.tlaPanX}, ${this.view.tlaPanY}) scale(${this.view.tlaZoom})`
    })

    for (const edge of layout.edges) {
      let pathD: string
      let labelX: number
      let labelY: number

      if (edge.isSelfLoop) {
        const r = edge.curveOffset
        pathD = `M ${edge.x1 - 12} ${edge.y1} C ${edge.x1 - r} ${edge.y1 - r * 1.5}, ${edge.x1 + r} ${edge.y1 - r * 1.5}, ${edge.x1 + 12} ${edge.y1}`
        labelX = edge.x1
        labelY = edge.y1 - r * 1.25
      } else {
        const midX = (edge.x1 + edge.x2) / 2
        const midY = (edge.y1 + edge.y2) / 2 + edge.curveOffset
        pathD = `M ${edge.x1} ${edge.y1} Q ${midX} ${midY}, ${edge.x2} ${edge.y2}`
        labelX = midX
        labelY = midY - 4
      }

      viewport.appendChild(
        svgEl('path', {
          d: pathD,
          class: `bm-state-edge${edge.isBackEdge ? ' back' : ''}`,
          'marker-end': 'url(#bm-arrow)'
        })
      )

      const diffLabel =
        edge.transition.diffs.length > 0
          ? `${edge.transition.actionName} [${truncateText(formatDiffSummary(edge.transition.diffs), 26)}]`
          : edge.transition.actionName
      viewport.appendChild(
        svgEl(
          'text',
          {
            x: labelX,
            y: labelY,
            class: 'bm-state-edge-label',
            'text-anchor': 'middle'
          },
          diffLabel
        )
      )
    }

    for (const item of layout.nodes) {
      const s = item.state
      const cls = [
        'bm-state-group',
        s.isInitial ? 'initial' : '',
        s.isTerminal ? 'terminal' : '',
        s.satisfiedGoals.length > 0 ? 'goal' : '',
        s.violatedInvariants.length > 0 ? 'violation' : '',
        s.isDeadlock ? 'deadlock' : ''
      ]
        .filter(Boolean)
        .join(' ')

      const g = svgEl('g', {
        class: cls,
        transform: `translate(${item.x}, ${item.y})`
      })
      g.appendChild(
        svgEl('rect', {
          class: 'bm-state-rect',
          width: item.width,
          height: item.height
        })
      )

      const tag = s.violatedInvariants.length > 0
        ? `${s.id} ✗`
        : s.isDeadlock
          ? `${s.id} ⚠`
          : s.isInitial
            ? `${s.id} (Init)`
            : s.isTerminal
              ? `${s.id} (End)`
              : s.id
      g.appendChild(svgEl('text', { class: 'bm-node-label', x: 10, y: 18 }, tag))

      const entries = Object.entries(s.values).slice(0, 3)
      entries.forEach(([k, v], idx) => {
        g.appendChild(
          svgEl(
            'text',
            { class: 'bm-node-meta', x: 10, y: 34 + idx * 13 },
            truncateText(`${k}=${JSON.stringify(v)}`, 24)
          )
        )
      })
      viewport.appendChild(g)
    }

    svg.appendChild(viewport)
    this.attachPanZoom(canvasWrap, svg, 'tla')
    canvasWrap.appendChild(svg)
    return canvasWrap
  }

  private renderModelEditor(board: BoardDocument, model: TlaModel): HTMLElement {
    const drawer = el('section', 'bm-drawer')
    const draft = cloneModel(model)

    const head = el('div', 'bm-drawer-header')
    const tabs = el('div', 'bm-row')
    for (const [id, label] of [
      ['variables', `Vars (${model.variables.length})`],
      ['actions', `Actions (${model.actions.length})`],
      ['invariants', `Invariants (${model.invariants.length})`],
      ['goals', `Goals (${model.goals.length})`],
      ['settings', 'Settings']
    ] as const) {
      const btn = el(
        'button',
        `bm-chip${this.view.editorTab === id ? ' active' : ''}`,
        label
      )
      btn.addEventListener('click', () => {
        this.view.editorTab = id
        this.schedulePersistView()
        this.render()
      })
      tabs.appendChild(btn)
    }
    head.appendChild(tabs)

    const delBtn = el('button', 'bm-btn bm-btn-danger bm-btn-sm', 'Delete Model')
    delBtn.addEventListener('click', () => {
      void this.runOps(
        [{ op: 'deleteTlaModel', modelId: model.id }],
        `Deleted model "${model.name}".`
      )
    })
    head.appendChild(delBtn)
    drawer.appendChild(head)

    const commitModel = (updated: TlaModel, msg: string) => {
      const lint = lintModel(updated)
      void this.runOps(
        [{ op: 'upsertTlaModel', model: updated }],
        lint.ok ? msg : `${msg} (${lint.diagnostics.length} lint note(s))`
      )
    }

    if (this.view.editorTab === 'variables') {
      for (let i = 0; i < draft.variables.length; i++) {
        const v = draft.variables[i]
        const row = el('div', 'bm-row')
        row.appendChild(el('span', 'bm-badge accent', v.name))
        row.appendChild(el('span', 'bm-code', `init=${JSON.stringify(v.initial)}`))
        if (v.allowedValues) {
          row.appendChild(el('span', 'bm-index-item-meta', `∈ {${v.allowedValues.join(', ')}}`))
        }
        const rm = el('button', 'bm-btn bm-btn-sm bm-btn-danger', '×')
        rm.addEventListener('click', () => {
          const next = cloneModel(model)
          next.variables.splice(i, 1)
          commitModel(next, `Removed variable "${v.name}".`)
        })
        row.appendChild(rm)
        drawer.appendChild(row)
      }

      const addRow = el('div', 'bm-row')
      const nameIn = el('input', 'bm-input')
      nameIn.placeholder = 'varName'
      const initIn = el('input', 'bm-input')
      initIn.placeholder = 'initial (0, TRUE, "idle")'
      const allowedIn = el('input', 'bm-input')
      allowedIn.placeholder = 'allowed (comma-separated, opt)'
      const addBtn = el('button', 'bm-btn bm-btn-primary bm-btn-sm', '+ Var')
      addBtn.addEventListener('click', () => {
        const name = nameIn.value.trim()
        if (!name) return
        const nextVar: TlaVariable = {
          name,
          initial: parseScalarInput(initIn.value || '0')
        }
        if (allowedIn.value.trim()) {
          nextVar.allowedValues = allowedIn.value
            .split(',')
            .map((s) => parseScalarInput(s))
        }
        const next = cloneModel(model)
        next.variables.push(nextVar)
        commitModel(next, `Added variable "${name}".`)
      })
      addRow.appendChild(nameIn)
      addRow.appendChild(initIn)
      addRow.appendChild(allowedIn)
      addRow.appendChild(addBtn)
      drawer.appendChild(addRow)
    } else if (this.view.editorTab === 'actions') {
      for (let i = 0; i < draft.actions.length; i++) {
        const a = draft.actions[i]
        const row = el('div', 'bm-row')
        row.appendChild(el('strong', undefined, a.name))
        row.appendChild(el('span', 'bm-code', `guard: ${a.guard}`))
        row.appendChild(
          el(
            'span',
            'bm-index-item-meta',
            Object.entries(a.updates)
              .map(([k, v]) => `${k}'=${v}`)
              .join(', ')
          )
        )
        const rm = el('button', 'bm-btn bm-btn-sm bm-btn-danger', '×')
        rm.addEventListener('click', () => {
          const next = cloneModel(model)
          next.actions.splice(i, 1)
          commitModel(next, `Removed action "${a.name}".`)
        })
        row.appendChild(rm)
        drawer.appendChild(row)
      }

      const addRow = el('div', 'bm-row')
      const aName = el('input', 'bm-input')
      aName.placeholder = 'ActionName'
      const aGuard = el('input', 'bm-input')
      aGuard.placeholder = 'guard (e.g. attempts < 3)'
      aGuard.style.flex = '1'
      const aUpd = el('input', 'bm-input')
      aUpd.placeholder = 'updates (e.g. attempts=attempts+1; status="done")'
      aUpd.style.flex = '1'
      const addBtn = el('button', 'bm-btn bm-btn-primary bm-btn-sm', '+ Action')
      addBtn.addEventListener('click', () => {
        const name = aName.value.trim()
        if (!name) return
        const updates: Record<string, string> = {}
        for (const piece of aUpd.value.split(';')) {
          const eqIdx = piece.indexOf('=')
          if (eqIdx > 0) {
            const k = piece.slice(0, eqIdx).trim()
            const expr = piece.slice(eqIdx + 1).trim()
            if (k && expr) updates[k] = expr
          }
        }
        const next = cloneModel(model)
        next.actions.push({
          id: `act-${Date.now().toString(36)}`,
          name,
          guard: aGuard.value.trim() || 'TRUE',
          updates
        })
        commitModel(next, `Added action "${name}".`)
      })
      addRow.appendChild(aName)
      addRow.appendChild(aGuard)
      addRow.appendChild(aUpd)
      addRow.appendChild(addBtn)
      drawer.appendChild(addRow)
    } else if (this.view.editorTab === 'invariants' || this.view.editorTab === 'goals') {
      const field = this.view.editorTab
      const list = draft[field]
      for (let i = 0; i < list.length; i++) {
        const f = list[i]
        const row = el('div', 'bm-row')
        row.appendChild(el('strong', undefined, f.name))
        row.appendChild(el('span', 'bm-code', f.expr))
        const rm = el('button', 'bm-btn bm-btn-sm bm-btn-danger', '×')
        rm.addEventListener('click', () => {
          const next = cloneModel(model)
          next[field].splice(i, 1)
          commitModel(next, `Removed ${field.slice(0, -1)} "${f.name}".`)
        })
        row.appendChild(rm)
        drawer.appendChild(row)
      }

      const addRow = el('div', 'bm-row')
      const fName = el('input', 'bm-input')
      fName.placeholder = field === 'invariants' ? 'InvariantName' : 'GoalName'
      const fExpr = el('input', 'bm-input')
      fExpr.placeholder = 'TLA+ boolean expression'
      fExpr.style.flex = '1'
      const addBtn = el(
        'button',
        'bm-btn bm-btn-primary bm-btn-sm',
        field === 'invariants' ? '+ Invariant' : '+ Goal'
      )
      addBtn.addEventListener('click', () => {
        const name = fName.value.trim()
        const expr = fExpr.value.trim()
        if (!name || !expr) return
        const next = cloneModel(model)
        const entry: TlaFormula = { id: `${field[0]}-${Date.now().toString(36)}`, name, expr }
        next[field].push(entry)
        commitModel(next, `Added "${name}".`)
      })
      addRow.appendChild(fName)
      addRow.appendChild(fExpr)
      addRow.appendChild(addBtn)
      drawer.appendChild(addRow)
    } else {
      const grid = el('div', 'bm-field-grid')
      const nameWrap = el('div')
      nameWrap.appendChild(el('div', 'bm-field-label', 'Model Name'))
      const nameIn = el('input', 'bm-input')
      nameIn.value = model.name
      nameIn.style.width = '100%'
      nameWrap.appendChild(nameIn)

      const modWrap = el('div')
      modWrap.appendChild(el('div', 'bm-field-label', 'TLA+ Module Name'))
      const modIn = el('input', 'bm-input')
      modIn.value = model.moduleName
      modIn.style.width = '100%'
      modWrap.appendChild(modIn)

      const termWrap = el('div')
      termWrap.appendChild(el('div', 'bm-field-label', 'Terminal State Expr (non-deadlock)'))
      const termIn = el('input', 'bm-input')
      termIn.value = model.terminalExpr ?? ''
      termIn.placeholder = 'e.g. status = "done"'
      termIn.style.width = '100%'
      termWrap.appendChild(termIn)

      const capWrap = el('div')
      capWrap.appendChild(el('div', 'bm-field-label', `Max States (1..${MAX_TLA_STATES})`))
      const capIn = el('input', 'bm-input')
      capIn.type = 'number'
      capIn.min = '1'
      capIn.max = String(MAX_TLA_STATES)
      capIn.value = String(model.maxStates)
      capIn.style.width = '100%'
      capWrap.appendChild(capIn)

      grid.appendChild(nameWrap)
      grid.appendChild(modWrap)
      grid.appendChild(termWrap)
      grid.appendChild(capWrap)
      drawer.appendChild(grid)

      const saveBtn = el('button', 'bm-btn bm-btn-primary bm-btn-sm', 'Save Settings')
      saveBtn.addEventListener('click', () => {
        const next = cloneModel(model)
        next.name = nameIn.value.trim() || model.name
        next.moduleName = modIn.value.trim() || model.moduleName
        const trimmedTerminal = termIn.value.trim()
        if (trimmedTerminal) {
          next.terminalExpr = trimmedTerminal
        } else {
          delete next.terminalExpr
        }
        const parsedCap = Number.parseInt(capIn.value, 10)
        next.maxStates = Number.isInteger(parsedCap)
          ? Math.max(1, Math.min(MAX_TLA_STATES, parsedCap))
          : DEFAULT_TLA_STATES
        commitModel(next, 'Saved model settings.')
      })
      drawer.appendChild(saveBtn)
    }

    // Keep reference to board so TS strict unused check stays clean
    void board
    void formatScalarForInput
    return drawer
  }

  // -------------------------------------------------------------------------
  // Pan & Zoom Interaction
  // -------------------------------------------------------------------------

  private attachPanZoom(
    wrap: HTMLElement,
    svg: SVGSVGElement,
    mode: 'mindmap' | 'tla'
  ): void {
    let dragging = false
    let startX = 0
    let startY = 0
    let basePanX = 0
    let basePanY = 0

    svg.addEventListener('pointerdown', (e) => {
      if ((e.target as Element)?.closest('.bm-node-group, .bm-collapse-btn')) return
      dragging = true
      wrap.classList.add('panning')
      startX = e.clientX
      startY = e.clientY
      basePanX = mode === 'mindmap' ? this.view.panX : this.view.tlaPanX
      basePanY = mode === 'mindmap' ? this.view.panY : this.view.tlaPanY
      svg.setPointerCapture(e.pointerId)
    })

    svg.addEventListener('pointermove', (e) => {
      if (!dragging) return
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      const g = svg.querySelector('g[data-viewport="1"]')
      const nextX = basePanX + dx
      const nextY = basePanY + dy
      if (mode === 'mindmap') {
        this.view.panX = nextX
        this.view.panY = nextY
        if (g) g.setAttribute('transform', `translate(${nextX}, ${nextY}) scale(${this.view.zoom})`)
      } else {
        this.view.tlaPanX = nextX
        this.view.tlaPanY = nextY
        if (g) g.setAttribute('transform', `translate(${nextX}, ${nextY}) scale(${this.view.tlaZoom})`)
      }
    })

    const finishDrag = () => {
      if (!dragging) return
      dragging = false
      wrap.classList.remove('panning')
      this.schedulePersistView()
    }

    svg.addEventListener('pointerup', finishDrag)
    svg.addEventListener('pointercancel', finishDrag)

    wrap.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault()
        const delta = e.deltaY > 0 ? -0.1 : 0.1
        if (mode === 'mindmap') {
          this.view.zoom = Math.max(0.35, Math.min(2.2, Number((this.view.zoom + delta).toFixed(2))))
        } else {
          this.view.tlaZoom = Math.max(0.35, Math.min(2.2, Number((this.view.tlaZoom + delta).toFixed(2))))
        }
        this.schedulePersistView()
        this.render()
      },
      { passive: false }
    )
  }
}

function bootstrap(): void {
  const root = document.getElementById('app')
  if (!root) return
  if (!window.orca) {
    root.textContent = 'Branch Map must run inside an Orca panel frame.'
    return
  }
  const app = new BranchMapPanel(root, window.orca)
  void app.init()
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap)
} else {
  bootstrap()
}
