// Orca trusted-worker for Branch Map.
// Uses ONLY storage:own capability, path-jailed BrainstormStore, debounced fs.watch (80ms)
// plus a lightweight panel-visibility-gated mtimeMs/size fallback sync.

import { watch as fsWatch, type FSWatcher } from 'node:fs'
import type { HostErrorCode, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import './protocol.ts'
import type { BoardDocument } from './schema.ts'
import { buildFocusPrompt, buildTlaFocusPrompt } from './layout.ts'
import { BrainstormStore, StoreError, getDefaultBrainstormsDir, type BoardFileStat } from './store.ts'
import { compileToTla, exploreModel } from './tla.ts'

const WATCH_DEBOUNCE_MS = 80
const FALLBACK_POLL_MS = 1500
const PANEL_LEASE_MS = 45_000

function codedError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
}

function mapStoreError(err: unknown): never {
  if (err instanceof StoreError) {
    if (err.code === 'conflict') throw codedError('conflict', err.message)
    if (err.code === 'too_large') throw codedError('too_large', err.message)
    if (
      err.code === 'invalid_slug' ||
      err.code === 'path_escape' ||
      err.code === 'invalid_board' ||
      err.code === 'already_exists' ||
      err.code === 'not_found'
    ) {
      throw codedError('invalid_params', err.message)
    }
    throw codedError('action_failed', err.message)
  }
  if (err && typeof err === 'object' && 'code' in err) {
    throw err
  }
  throw codedError('action_failed', err instanceof Error ? err.message : String(err))
}

function diffChangedNodes(prev: BoardDocument | undefined, next: BoardDocument): string[] {
  if (!prev) {
    return next.nodes.filter((n) => n.source === 'bot').map((n) => n.id)
  }
  const prevMap = new Map(prev.nodes.map((n) => [n.id, n]))
  const changed: string[] = []
  for (const node of next.nodes) {
    const old = prevMap.get(node.id)
    if (
      !old ||
      old.label !== node.label ||
      old.summary !== node.summary ||
      old.kind !== node.kind ||
      old.parentId !== node.parentId ||
      old.updatedAt !== node.updatedAt
    ) {
      changed.push(node.id)
    }
  }
  return changed
}

interface ActiveWorkerRuntime {
  dispose: () => void
}

let activeRuntime: ActiveWorkerRuntime | null = null

export default function activate(orca: OrcaWorkerApi): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }

  const store = new BrainstormStore(getDefaultBrainstormsDir())
  const visiblePanels = new Map<string, number>()
  const lastBoardBySlug = new Map<string, BoardDocument>()
  let lastFingerprint: { active: string | null; files: Map<string, BoardFileStat> } | null = null

  let watcher: FSWatcher | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let syncInFlight = false
  let disposed = false

  function pruneExpiredPanels(): void {
    const now = Date.now()
    for (const [panelId, expiresAt] of visiblePanels.entries()) {
      if (expiresAt <= now) {
        visiblePanels.delete(panelId)
      }
    }
  }

  function hasVisiblePanels(): boolean {
    pruneExpiredPanels()
    return visiblePanels.size > 0
  }

  function recordBoardSnapshot(board: BoardDocument): void {
    lastBoardBySlug.set(board.id, board)
  }

  async function refreshFingerprintBaseline(): Promise<void> {
    try {
      const fp = await store.getDirectoryFingerprint()
      lastFingerprint = {
        active: fp.active,
        files: new Map(fp.files.map((f) => [f.slug, f]))
      }
    } catch {
      // ignore startup baseline error
    }
  }

  async function syncFromDisk(): Promise<void> {
    if (disposed || syncInFlight || !hasVisiblePanels()) return
    syncInFlight = true
    try {
      const fp = await store.getDirectoryFingerprint()
      const nextFiles = new Map(fp.files.map((f) => [f.slug, f]))
      const prev = lastFingerprint
      lastFingerprint = { active: fp.active, files: nextFiles }

      if (!prev) return

      const changedSlugs: string[] = []
      let listChanged = prev.active !== fp.active || prev.files.size !== nextFiles.size

      for (const [slug, stat] of nextFiles.entries()) {
        const old = prev.files.get(slug)
        if (!old || old.mtimeMs !== stat.mtimeMs || old.size !== stat.size) {
          changedSlugs.push(slug)
          listChanged = true
        }
      }

      for (const oldSlug of prev.files.keys()) {
        if (!nextFiles.has(oldSlug)) {
          lastBoardBySlug.delete(oldSlug)
          listChanged = true
        }
      }

      if (!listChanged && changedSlugs.length === 0) return

      for (const slug of changedSlugs) {
        try {
          const board = await store.readBoard(slug)
          const prevBoard = lastBoardBySlug.get(slug)
          if (prevBoard && prevBoard.revision === board.revision && prevBoard.updatedAt === board.updatedAt) {
            continue
          }
          const changedNodeIds = diffChangedNodes(prevBoard, board)
          recordBoardSnapshot(board)
          orca.panels.post('board.changed', {
            slug,
            board,
            changedNodeIds,
            source: 'external'
          })
        } catch (err) {
          orca.log(`branch-map: skipped unreadable board "${slug}": ${String(err)}`)
        }
      }

      const boards = await store.listBoards()
      orca.panels.post('boards.changed', {
        boards,
        activeSlug: fp.active
      })
    } catch (err) {
      orca.log(`branch-map: sync error: ${String(err)}`)
    } finally {
      syncInFlight = false
    }
  }

  function scheduleDebouncedSync(): void {
    if (disposed || !hasVisiblePanels()) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void syncFromDisk()
    }, WATCH_DEBOUNCE_MS)
  }

  async function ensureWatching(): Promise<void> {
    if (disposed || !hasVisiblePanels()) return
    await store.ensureReady()
    if (!lastFingerprint) {
      await refreshFingerprintBaseline()
    }
    if (!watcher) {
      try {
        watcher = fsWatch(store.rootDir, { persistent: false }, () => {
          scheduleDebouncedSync()
        })
        watcher.on('error', (err) => {
          orca.log(`branch-map: fs.watch error (falling back to polling): ${String(err)}`)
          if (watcher) {
            try {
              watcher.close()
            } catch {
              // ignore
            }
            watcher = null
          }
        })
      } catch (err) {
        orca.log(`branch-map: fs.watch unavailable, using visibility-gated stat sync: ${String(err)}`)
      }
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!hasVisiblePanels()) {
          stopWatching()
          return
        }
        void syncFromDisk()
      }, FALLBACK_POLL_MS)
      if (typeof pollTimer.unref === 'function') {
        pollTimer.unref()
      }
    }
  }

  function stopWatching(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
    }
  }

  function markPanelAlive(ctx: PanelRequestContext): void {
    const panelId = ctx.panel.id
    visiblePanels.set(panelId, Date.now() + PANEL_LEASE_MS)
    if (ctx.signal && !ctx.signal.aborted) {
      ctx.signal.addEventListener(
        'abort',
        () => {
          // Request abort alone does not close panel, only panel.visibility(false) or lease timeout
        },
        { once: true }
      )
    }
  }

  const disposables = [
    orca.panels.handle('panel.visibility', async (input, ctx) => {
      const panelId = ctx.panel.id
      const visible = Boolean(input && typeof input === 'object' && input.visible)
      if (visible) {
        visiblePanels.set(panelId, Date.now() + PANEL_LEASE_MS)
        await ensureWatching()
        return { ok: true as const, watching: true }
      }
      visiblePanels.delete(panelId)
      if (!hasVisiblePanels()) {
        stopWatching()
      }
      return { ok: true as const, watching: hasVisiblePanels() }
    }),

    orca.panels.handle('boards.list', async (_input, ctx) => {
      markPanelAlive(ctx)
      try {
        const boards = await store.listBoards()
        const activeSlug = await store.getActiveSlug()
        return { boards, activeSlug }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.load', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        let slug =
          input &&
          typeof input === 'object' &&
          typeof input.slug === 'string' &&
          input.slug.trim().length > 0
            ? input.slug.trim()
            : undefined
        if (!slug) {
          slug = (await store.getActiveSlug()) ?? undefined
        }
        if (!slug) {
          const existing = await store.listBoards()
          if (existing.length > 0) {
            slug = existing[0].id
          } else {
            const created = await store.createBoard({
              slug: 'welcome-brainstorm',
              title: 'Welcome Brainstorm',
              rootSummary: 'Explore branches in Mind Map mode or switch to TLA+ to verify state transitions.',
              template: 'retry-queue'
            })
            recordBoardSnapshot(created)
            await refreshFingerprintBaseline()
            return { board: created, activeSlug: created.id }
          }
        }
        const board = await store.readBoard(slug)
        recordBoardSnapshot(board)
        const activeSlug = (await store.getActiveSlug()) ?? board.id
        return { board, activeSlug }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.create', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (
          !input ||
          typeof input !== 'object' ||
          typeof input.title !== 'string' ||
          input.title.trim().length === 0
        ) {
          throw codedError('invalid_params', 'Board title is required.')
        }
        const board = await store.createBoard({
          title: input.title,
          slug: input.slug,
          rootSummary: input.rootSummary,
          mode: input.mode,
          template: input.template,
          setActive: true
        })
        recordBoardSnapshot(board)
        await refreshFingerprintBaseline()
        const boards = await store.listBoards()
        orca.panels.post('boards.changed', { boards, activeSlug: board.id })
        orca.panels.post('board.changed', {
          slug: board.id,
          board,
          changedNodeIds: board.nodes.map((n) => n.id),
          source: 'panel'
        })
        return { board, boards, activeSlug: board.id }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.delete', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (!input || typeof input !== 'object' || typeof input.slug !== 'string') {
          throw codedError('invalid_params', 'Board slug is required.')
        }
        await store.deleteBoard(input.slug)
        lastBoardBySlug.delete(input.slug)
        await refreshFingerprintBaseline()
        const boards = await store.listBoards()
        const activeSlug = await store.getActiveSlug()
        orca.panels.post('boards.changed', { boards, activeSlug })
        return { deleted: true as const, boards, activeSlug }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.setActive', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (!input || typeof input !== 'object' || typeof input.slug !== 'string') {
          throw codedError('invalid_params', 'Board slug is required.')
        }
        const activeSlug = await store.setActiveSlug(input.slug)
        const board = await store.readBoard(activeSlug)
        recordBoardSnapshot(board)
        await refreshFingerprintBaseline()
        const boards = await store.listBoards()
        orca.panels.post('boards.changed', { boards, activeSlug })
        return { activeSlug, board }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.applyOps', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (
          !input ||
          typeof input !== 'object' ||
          typeof input.slug !== 'string' ||
          !Array.isArray(input.ops)
        ) {
          throw codedError('invalid_params', 'Board slug and ops array are required.')
        }
        const result = await store.applyBoardOps(input.slug, input.ops, {
          expectedRevision: input.expectedRevision
        })
        if (!result.ok) {
          if (result.code === 'conflict') {
            throw codedError('conflict', result.message)
          }
          throw codedError('invalid_params', result.message)
        }
        recordBoardSnapshot(result.board)
        await refreshFingerprintBaseline()
        orca.panels.post('board.changed', {
          slug: result.board.id,
          board: result.board,
          changedNodeIds: result.changedNodeIds,
          source: 'panel'
        })
        const boards = await store.listBoards()
        const activeSlug = await store.getActiveSlug()
        orca.panels.post('boards.changed', { boards, activeSlug })
        return {
          board: result.board,
          changedNodeIds: result.changedNodeIds,
          changedModelIds: result.changedModelIds
        }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('board.focusPrompt', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (!input || typeof input !== 'object' || typeof input.slug !== 'string') {
          throw codedError('invalid_params', 'Board slug is required.')
        }
        const board = await store.readBoard(input.slug)
        if (input.modelId) {
          const model = board.tlaModels.find((m) => m.id === input.modelId)
          if (!model) {
            throw codedError('invalid_params', `TLA+ model "${input.modelId}" not found.`)
          }
          const report = exploreModel(model)
          return { prompt: buildTlaFocusPrompt(board, report) }
        }
        const nodeId = input.nodeId ?? board.nodes[0]?.id ?? 'n-root'
        return { prompt: buildFocusPrompt(board, nodeId) }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('tla.explore', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (
          !input ||
          typeof input !== 'object' ||
          typeof input.slug !== 'string' ||
          typeof input.modelId !== 'string'
        ) {
          throw codedError('invalid_params', 'Board slug and modelId are required.')
        }
        const board = await store.readBoard(input.slug)
        const model = board.tlaModels.find((m) => m.id === input.modelId)
        if (!model) {
          throw codedError('invalid_params', `TLA+ model "${input.modelId}" not found.`)
        }
        const report = exploreModel(model)
        return { report }
      } catch (err) {
        mapStoreError(err)
      }
    }),

    orca.panels.handle('tla.export', async (input, ctx) => {
      markPanelAlive(ctx)
      try {
        if (
          !input ||
          typeof input !== 'object' ||
          typeof input.slug !== 'string' ||
          typeof input.modelId !== 'string'
        ) {
          throw codedError('invalid_params', 'Board slug and modelId are required.')
        }
        const board = await store.readBoard(input.slug)
        const model = board.tlaModels.find((m) => m.id === input.modelId)
        if (!model) {
          throw codedError('invalid_params', `TLA+ model "${input.modelId}" not found.`)
        }
        const bundle = compileToTla(model)
        return { bundle }
      } catch (err) {
        mapStoreError(err)
      }
    })
  ]

  activeRuntime = {
    dispose: () => {
      disposed = true
      visiblePanels.clear()
      stopWatching()
      for (const d of disposables) d.dispose()
    }
  }
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
