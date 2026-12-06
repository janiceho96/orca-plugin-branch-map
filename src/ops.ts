// Pure atomic immutable operations, optimistic concurrency, and bounded undo/redo for Branch Map.
// Zero Node or DOM dependencies.

import {
  MAX_LINKS,
  MAX_NODES,
  MAX_TLA_ACTIONS,
  MAX_TLA_MODELS,
  findForbiddenKeys,
  validateBoard,
  validateTlaModel,
  type BoardDocument,
  type BoardMode,
  type CrossLink,
  type MindMapNode,
  type NodeKind,
  type NodeSource,
  type TlaAction,
  type TlaModel,
  type ValidationIssue
} from './schema.ts'

export type BoardOp =
  | {
      op: 'addNode'
      id?: string
      parentId: string
      label: string
      summary?: string
      kind?: Exclude<NodeKind, 'root'> | 'root'
      source?: NodeSource
    }
  | {
      op: 'updateNode'
      id: string
      label?: string
      summary?: string
      kind?: NodeKind
      source?: NodeSource
    }
  | {
      op: 'reparentNode'
      id: string
      newParentId: string
    }
  | {
      op: 'deleteNode'
      id: string
      deleteSubtree?: boolean
    }
  | {
      op: 'addLink'
      id?: string
      fromId: string
      toId: string
      label?: string
    }
  | {
      op: 'removeLink'
      id: string
    }
  | {
      op: 'upsertTlaModel'
      model: TlaModel
    }
  | {
      op: 'deleteTlaModel'
      modelId: string
    }
  | {
      op: 'addTlaAction'
      modelId: string
      action: TlaAction
    }
  | {
      op: 'setMode'
      mode: BoardMode
    }
  | {
      op: 'setTitle'
      title: string
    }

export type ApplyErrorCode = 'conflict' | 'invalid_op' | 'limit_exceeded' | 'validation_failed'

export type ApplyResult =
  | {
      ok: true
      board: BoardDocument
      changedNodeIds: string[]
      changedModelIds: string[]
    }
  | {
      ok: false
      code: ApplyErrorCode
      message: string
      currentRevision?: number
      issues?: ValidationIssue[]
    }

export interface ApplyOptions {
  expectedRevision?: number
  now?: string
}

function cloneBoard(board: BoardDocument): BoardDocument {
  return {
    version: board.version,
    id: board.id,
    title: board.title,
    revision: board.revision,
    mode: board.mode,
    updatedAt: board.updatedAt,
    nodes: board.nodes.map((n) => ({ ...n })),
    links: board.links.map((l) => ({ ...l })),
    tlaModels: board.tlaModels.map((m) => ({
      ...m,
      variables: m.variables.map((v) =>
        v.allowedValues ? { ...v, allowedValues: [...v.allowedValues] } : { ...v }
      ),
      actions: m.actions.map((a) => ({ ...a, updates: { ...a.updates } })),
      invariants: m.invariants.map((f) => ({ ...f })),
      goals: m.goals.map((f) => ({ ...f }))
    }))
  }
}

function generateDeterministicId(prefix: string, existing: Set<string>, seed: number): string {
  let counter = seed
  while (true) {
    const candidate = `${prefix}-${counter}`
    if (!existing.has(candidate)) {
      return candidate
    }
    counter += 1
  }
}

function collectDescendants(nodes: MindMapNode[], rootId: string): Set<string> {
  const childrenByParent = new Map<string, string[]>()
  for (const node of nodes) {
    if (node.parentId !== null) {
      const list = childrenByParent.get(node.parentId) ?? []
      list.push(node.id)
      childrenByParent.set(node.parentId, list)
    }
  }
  const visited = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId)
        queue.push(childId)
      }
    }
  }
  return visited
}

export function applyOps(
  board: BoardDocument,
  ops: readonly BoardOp[],
  options: ApplyOptions = {}
): ApplyResult {
  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== board.revision
  ) {
    return {
      ok: false,
      code: 'conflict',
      message: `Revision mismatch: expected ${options.expectedRevision}, current is ${board.revision}.`,
      currentRevision: board.revision
    }
  }

  if (!Array.isArray(ops) || ops.length === 0) {
    return {
      ok: false,
      code: 'invalid_op',
      message: 'At least one operation is required.'
    }
  }

  const forbidden = findForbiddenKeys(ops, 'ops')
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'validation_failed',
      message: forbidden[0].message,
      issues: forbidden
    }
  }

  const now = options.now ?? new Date().toISOString()
  const draft = cloneBoard(board)
  const changedNodeIds = new Set<string>()
  const changedModelIds = new Set<string>()

  for (let i = 0; i < ops.length; i++) {
    const rawOp = ops[i]
    if (!rawOp || typeof rawOp !== 'object' || typeof rawOp.op !== 'string') {
      return {
        ok: false,
        code: 'invalid_op',
        message: `Operation at index ${i} is malformed.`
      }
    }

    switch (rawOp.op) {
      case 'addNode': {
        if (draft.nodes.length >= MAX_NODES) {
          return {
            ok: false,
            code: 'limit_exceeded',
            message: `Cannot add node: board reached maximum of ${MAX_NODES} nodes.`
          }
        }
        const parent = draft.nodes.find((n) => n.id === rawOp.parentId)
        if (!parent) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Parent node "${rawOp.parentId}" does not exist.`
          }
        }
        const existingIds = new Set(draft.nodes.map((n) => n.id))
        const id =
          rawOp.id && rawOp.id.trim().length > 0
            ? rawOp.id.trim()
            : generateDeterministicId('n', existingIds, draft.nodes.length + 1)
        if (existingIds.has(id)) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Node id "${id}" already exists.`
          }
        }
        const newNode: MindMapNode = {
          id,
          parentId: rawOp.parentId,
          label: rawOp.label,
          summary: rawOp.summary ?? '',
          kind: rawOp.kind ?? 'idea',
          source: rawOp.source ?? 'user',
          createdAt: now,
          updatedAt: now
        }
        draft.nodes.push(newNode)
        changedNodeIds.add(id)
        break
      }

      case 'updateNode': {
        const node = draft.nodes.find((n) => n.id === rawOp.id)
        if (!node) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Node "${rawOp.id}" does not exist.`
          }
        }
        if (rawOp.label !== undefined) node.label = rawOp.label
        if (rawOp.summary !== undefined) node.summary = rawOp.summary
        if (rawOp.kind !== undefined) node.kind = rawOp.kind
        if (rawOp.source !== undefined) node.source = rawOp.source
        node.updatedAt = now
        changedNodeIds.add(node.id)
        break
      }

      case 'reparentNode': {
        const node = draft.nodes.find((n) => n.id === rawOp.id)
        if (!node) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Node "${rawOp.id}" does not exist.`
          }
        }
        if (node.parentId === null) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Root node "${rawOp.id}" cannot be reparented.`
          }
        }
        const targetParent = draft.nodes.find((n) => n.id === rawOp.newParentId)
        if (!targetParent) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Target parent "${rawOp.newParentId}" does not exist.`
          }
        }
        const descendants = collectDescendants(draft.nodes, node.id)
        if (descendants.has(rawOp.newParentId)) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Cannot reparent "${node.id}" under its own descendant "${rawOp.newParentId}".`
          }
        }
        node.parentId = rawOp.newParentId
        node.updatedAt = now
        changedNodeIds.add(node.id)
        break
      }

      case 'deleteNode': {
        const node = draft.nodes.find((n) => n.id === rawOp.id)
        if (!node) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Node "${rawOp.id}" does not exist.`
          }
        }
        if (node.parentId === null) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Root node "${rawOp.id}" cannot be deleted.`
          }
        }
        const deleteSubtree = rawOp.deleteSubtree !== false
        let removedIds: Set<string>
        if (deleteSubtree) {
          removedIds = collectDescendants(draft.nodes, node.id)
        } else {
          removedIds = new Set([node.id])
          for (const child of draft.nodes) {
            if (child.parentId === node.id) {
              child.parentId = node.parentId
              child.updatedAt = now
              changedNodeIds.add(child.id)
            }
          }
        }
        draft.nodes = draft.nodes.filter((n) => !removedIds.has(n.id))
        draft.links = draft.links.filter(
          (l) => !removedIds.has(l.fromId) && !removedIds.has(l.toId)
        )
        for (const removed of removedIds) changedNodeIds.add(removed)
        break
      }

      case 'addLink': {
        if (draft.links.length >= MAX_LINKS) {
          return {
            ok: false,
            code: 'limit_exceeded',
            message: `Cannot add link: board reached maximum of ${MAX_LINKS} links.`
          }
        }
        if (rawOp.fromId === rawOp.toId) {
          return {
            ok: false,
            code: 'invalid_op',
            message: 'Cannot create a self-link on the same node.'
          }
        }
        const hasFrom = draft.nodes.some((n) => n.id === rawOp.fromId)
        const hasTo = draft.nodes.some((n) => n.id === rawOp.toId)
        if (!hasFrom || !hasTo) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Link endpoints must both exist ("${rawOp.fromId}" -> "${rawOp.toId}").`
          }
        }
        const existingLinkIds = new Set(draft.links.map((l) => l.id))
        const id =
          rawOp.id && rawOp.id.trim().length > 0
            ? rawOp.id.trim()
            : generateDeterministicId('l', existingLinkIds, draft.links.length + 1)
        if (existingLinkIds.has(id)) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Link id "${id}" already exists.`
          }
        }
        const link: CrossLink = {
          id,
          fromId: rawOp.fromId,
          toId: rawOp.toId,
          label: rawOp.label ?? ''
        }
        draft.links.push(link)
        break
      }

      case 'removeLink': {
        const before = draft.links.length
        draft.links = draft.links.filter((l) => l.id !== rawOp.id)
        if (draft.links.length === before) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Link "${rawOp.id}" does not exist.`
          }
        }
        break
      }

      case 'upsertTlaModel': {
        const checked = validateTlaModel(rawOp.model, `ops[${i}].model`)
        if (!checked.ok) {
          return {
            ok: false,
            code: 'validation_failed',
            message: checked.issues[0].message,
            issues: checked.issues
          }
        }
        const idx = draft.tlaModels.findIndex((m) => m.id === checked.value.id)
        if (idx >= 0) {
          draft.tlaModels[idx] = checked.value
        } else {
          if (draft.tlaModels.length >= MAX_TLA_MODELS) {
            return {
              ok: false,
              code: 'limit_exceeded',
              message: `Cannot add TLA+ model: board reached maximum of ${MAX_TLA_MODELS} models.`
            }
          }
          draft.tlaModels.push(checked.value)
        }
        changedModelIds.add(checked.value.id)
        break
      }

      case 'deleteTlaModel': {
        const before = draft.tlaModels.length
        draft.tlaModels = draft.tlaModels.filter((m) => m.id !== rawOp.modelId)
        if (draft.tlaModels.length === before) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `TLA+ model "${rawOp.modelId}" does not exist.`
          }
        }
        changedModelIds.add(rawOp.modelId)
        break
      }

      case 'addTlaAction': {
        const model = draft.tlaModels.find((m) => m.id === rawOp.modelId)
        if (!model) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `TLA+ model "${rawOp.modelId}" does not exist.`
          }
        }
        if (model.actions.length >= MAX_TLA_ACTIONS) {
          return {
            ok: false,
            code: 'limit_exceeded',
            message: `TLA+ model "${model.id}" reached maximum of ${MAX_TLA_ACTIONS} actions.`
          }
        }
        if (model.actions.some((a) => a.id === rawOp.action.id)) {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Action id "${rawOp.action.id}" already exists in model "${model.id}".`
          }
        }
        model.actions.push({
          ...rawOp.action,
          updates: { ...rawOp.action.updates }
        })
        changedModelIds.add(model.id)
        break
      }

      case 'setMode': {
        if (rawOp.mode !== 'mindmap' && rawOp.mode !== 'tla') {
          return {
            ok: false,
            code: 'invalid_op',
            message: `Invalid mode "${String(rawOp.mode)}".`
          }
        }
        draft.mode = rawOp.mode
        break
      }

      case 'setTitle': {
        if (typeof rawOp.title !== 'string' || rawOp.title.trim().length === 0) {
          return {
            ok: false,
            code: 'invalid_op',
            message: 'Title must be a non-empty string.'
          }
        }
        draft.title = rawOp.title.trim()
        break
      }

      default: {
        return {
          ok: false,
          code: 'invalid_op',
          message: `Unknown operation "${String((rawOp as { op?: unknown }).op)}".`
        }
      }
    }
  }

  draft.revision = board.revision + 1
  draft.updatedAt = now

  const validated = validateBoard(draft)
  if (!validated.ok) {
    return {
      ok: false,
      code: 'validation_failed',
      message: validated.issues[0].message,
      issues: validated.issues
    }
  }

  return {
    ok: true,
    board: validated.value,
    changedNodeIds: [...changedNodeIds],
    changedModelIds: [...changedModelIds]
  }
}

/** Bounded undo/redo stack for panel snapshots or operations. */
export interface HistoryStack<T> {
  readonly past: readonly T[]
  readonly present: T
  readonly future: readonly T[]
  readonly maxEntries: number
}

export function createHistory<T>(initial: T, maxEntries = 50): HistoryStack<T> {
  return {
    past: [],
    present: initial,
    future: [],
    maxEntries: Math.max(1, Math.min(200, Math.floor(maxEntries)))
  }
}

export function pushHistory<T>(stack: HistoryStack<T>, next: T): HistoryStack<T> {
  const nextPast = [...stack.past, stack.present]
  const trimmedPast =
    nextPast.length > stack.maxEntries
      ? nextPast.slice(nextPast.length - stack.maxEntries)
      : nextPast
  return {
    past: trimmedPast,
    present: next,
    future: [],
    maxEntries: stack.maxEntries
  }
}

export function undoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.past.length === 0) return stack
  const previous = stack.past[stack.past.length - 1]
  const nextPast = stack.past.slice(0, -1)
  return {
    past: nextPast,
    present: previous,
    future: [stack.present, ...stack.future].slice(0, stack.maxEntries),
    maxEntries: stack.maxEntries
  }
}

export function redoHistory<T>(stack: HistoryStack<T>): HistoryStack<T> {
  if (stack.future.length === 0) return stack
  const next = stack.future[0]
  const nextFuture = stack.future.slice(1)
  return {
    past: [...stack.past, stack.present].slice(-stack.maxEntries),
    present: next,
    future: nextFuture,
    maxEntries: stack.maxEntries
  }
}

export function canUndo<T>(stack: HistoryStack<T>): boolean {
  return stack.past.length > 0
}

export function canRedo<T>(stack: HistoryStack<T>): boolean {
  return stack.future.length > 0
}
