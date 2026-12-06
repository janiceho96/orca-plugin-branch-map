// Shared typed panel <-> worker protocol for Branch Map.
// Imported by both src/worker.ts and src/panel/app.ts.

import type { JsonValue } from 'orca/host'
import type {
  BoardDocument,
  BoardMode,
  BoardSummary,
  StarterTemplateId
} from './schema.ts'
import type { BoardOp } from './ops.ts'
import type { CompiledTlaBundle, ExplorationReport } from './tla.ts'

/**
 * Recursively strips `undefined` object properties and normalizes non-finite numbers
 * so payloads sent over Orca's `plugin.request` / `storage.set` always satisfy strict `JsonValue`.
 */
export function sanitizeJsonPayload(value: unknown): JsonValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonPayload(item))
  }
  if (typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeJsonPayload(v)
      }
    }
    return out
  }
  return null
}

/** Returns paths of any non-JsonValue fields (such as `undefined` object properties or `NaN`). */
export function findNonJsonPaths(value: unknown, path = '$', out: string[] = []): string[] {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return out
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) out.push(`${path}: non-finite number`)
    return out
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      findNonJsonPaths(value[i], `${path}[${i}]`, out)
    }
    return out
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) {
        out.push(`${path}.${k}: undefined`)
      } else {
        findNonJsonPaths(v, `${path}.${k}`, out)
      }
    }
    return out
  }
  out.push(`${path}: ${typeof value}`)
  return out
}

export interface BoardsListOutput {
  boards: BoardSummary[]
  activeSlug: string | null
}

export interface BoardLoadInput {
  slug?: string | null
}

export interface BoardLoadOutput {
  board: BoardDocument
  activeSlug: string
}

export interface BoardCreateInput {
  title: string
  slug?: string
  rootSummary?: string
  mode?: BoardMode
  template?: StarterTemplateId
}

export interface BoardCreateOutput {
  board: BoardDocument
  boards: BoardSummary[]
  activeSlug: string
}

export interface BoardDeleteInput {
  slug: string
}

export interface BoardDeleteOutput {
  deleted: true
  boards: BoardSummary[]
  activeSlug: string | null
}

export interface BoardApplyOpsInput {
  slug: string
  expectedRevision?: number
  ops: BoardOp[]
}

export interface BoardApplyOpsOutput {
  board: BoardDocument
  changedNodeIds: string[]
  changedModelIds: string[]
}

export interface BoardSetActiveInput {
  slug: string
}

export interface BoardSetActiveOutput {
  activeSlug: string
  board: BoardDocument
}

export interface BoardFocusPromptInput {
  slug: string
  nodeId?: string
  modelId?: string
}

export interface BoardFocusPromptOutput {
  prompt: string
}

export interface TlaExploreInput {
  slug: string
  modelId: string
}

export interface TlaExploreOutput {
  report: ExplorationReport
}

export interface TlaExportInput {
  slug: string
  modelId: string
}

export interface TlaExportOutput {
  bundle: CompiledTlaBundle
}

export interface PanelVisibilityInput {
  visible: boolean
  activeSlug?: string | null
}

export interface PanelVisibilityOutput {
  ok: true
  watching: boolean
}

export interface BoardChangedEvent {
  slug: string
  board: BoardDocument
  changedNodeIds: string[]
  source: 'panel' | 'external'
}

export interface BoardsChangedEvent {
  boards: BoardSummary[]
  activeSlug: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'boards.list': { output: BoardsListOutput }
    'board.load': { input: BoardLoadInput | null | undefined; output: BoardLoadOutput }
    'board.create': { input: BoardCreateInput; output: BoardCreateOutput }
    'board.delete': { input: BoardDeleteInput; output: BoardDeleteOutput }
    'board.applyOps': { input: BoardApplyOpsInput; output: BoardApplyOpsOutput }
    'board.setActive': { input: BoardSetActiveInput; output: BoardSetActiveOutput }
    'board.focusPrompt': { input: BoardFocusPromptInput; output: BoardFocusPromptOutput }
    'tla.explore': { input: TlaExploreInput; output: TlaExploreOutput }
    'tla.export': { input: TlaExportInput; output: TlaExportOutput }
    'panel.visibility': { input: PanelVisibilityInput; output: PanelVisibilityOutput }
  }

  interface PluginPanelEvents {
    'board.changed': BoardChangedEvent
    'boards.changed': BoardsChangedEvent
  }
}
