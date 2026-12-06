// Pure deterministic SVG layout engines (Mind Map tree + TLA+ BFS state graph)
// and token-efficient Ancestry Breadcrumb prompt builders.
// Zero Node or DOM dependencies.

import type { BoardDocument, CrossLink, MindMapNode } from './schema.ts'
import type { ExplorationReport, StateNode, StateTransition, TraceStep } from './tla.ts'

// ---------------------------------------------------------------------------
// Mind Map Horizontal Tree Layout
// ---------------------------------------------------------------------------

export const MIND_NODE_WIDTH = 200
export const MIND_NODE_HEIGHT = 64
export const MIND_H_GAP = 64
export const MIND_V_GAP = 22
export const MIND_PADDING = 36

export interface PositionedMindNode {
  id: string
  node: MindMapNode
  x: number
  y: number
  width: number
  height: number
  depth: number
  hasChildren: boolean
  collapsed: boolean
  hiddenDescendantCount: number
}

export interface TreeEdge {
  fromId: string
  toId: string
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface PositionedCrossLink {
  link: CrossLink
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface MindMapLayout {
  nodes: PositionedMindNode[]
  edges: TreeEdge[]
  crossLinks: PositionedCrossLink[]
  width: number
  height: number
}

export function layoutMindMap(
  nodes: readonly MindMapNode[],
  links: readonly CrossLink[],
  collapsedIds: ReadonlySet<string> = new Set()
): MindMapLayout {
  if (nodes.length === 0) {
    return { nodes: [], edges: [], crossLinks: [], width: 320, height: 200 }
  }

  const byId = new Map<string, MindMapNode>()
  const childrenMap = new Map<string, MindMapNode[]>()
  const roots: MindMapNode[] = []

  for (const node of nodes) {
    byId.set(node.id, node)
  }

  for (const node of nodes) {
    if (node.parentId === null || !byId.has(node.parentId)) {
      roots.push(node)
    } else {
      const list = childrenMap.get(node.parentId) ?? []
      list.push(node)
      childrenMap.set(node.parentId, list)
    }
  }

  const countDescendants = (id: string, visited = new Set<string>()): number => {
    if (visited.has(id)) return 0
    visited.add(id)
    const kids = childrenMap.get(id) ?? []
    let count = kids.length
    for (const k of kids) {
      count += countDescendants(k.id, visited)
    }
    return count
  }

  // Subtree height computation (in vertical slot pixels)
  const subtreeHeight = new Map<string, number>()
  const computeHeight = (id: string, visited = new Set<string>()): number => {
    if (visited.has(id)) return MIND_NODE_HEIGHT
    visited.add(id)
    const kids = collapsedIds.has(id) ? [] : childrenMap.get(id) ?? []
    if (kids.length === 0) {
      subtreeHeight.set(id, MIND_NODE_HEIGHT)
      return MIND_NODE_HEIGHT
    }
    let total = 0
    for (let i = 0; i < kids.length; i++) {
      if (i > 0) total += MIND_V_GAP
      total += computeHeight(kids[i].id, visited)
    }
    const h = Math.max(MIND_NODE_HEIGHT, total)
    subtreeHeight.set(id, h)
    return h
  }

  for (const root of roots) {
    computeHeight(root.id)
  }

  const positioned: PositionedMindNode[] = []
  const posById = new Map<string, PositionedMindNode>()
  const edges: TreeEdge[] = []

  const placeSubtree = (
    node: MindMapNode,
    depth: number,
    topY: number,
    visited = new Set<string>()
  ): void => {
    if (visited.has(node.id)) return
    visited.add(node.id)

    const allChildren = childrenMap.get(node.id) ?? []
    const isCollapsed = collapsedIds.has(node.id)
    const visibleChildren = isCollapsed ? [] : allChildren
    const h = subtreeHeight.get(node.id) ?? MIND_NODE_HEIGHT

    const x = MIND_PADDING + depth * (MIND_NODE_WIDTH + MIND_H_GAP)
    const y = topY + (h - MIND_NODE_HEIGHT) / 2

    const entry: PositionedMindNode = {
      id: node.id,
      node,
      x,
      y,
      width: MIND_NODE_WIDTH,
      height: MIND_NODE_HEIGHT,
      depth,
      hasChildren: allChildren.length > 0,
      collapsed: isCollapsed,
      hiddenDescendantCount: isCollapsed ? countDescendants(node.id) : 0
    }
    positioned.push(entry)
    posById.set(node.id, entry)

    if (visibleChildren.length > 0) {
      let childTop = topY
      let childrenTotal = 0
      for (let i = 0; i < visibleChildren.length; i++) {
        if (i > 0) childrenTotal += MIND_V_GAP
        childrenTotal += subtreeHeight.get(visibleChildren[i].id) ?? MIND_NODE_HEIGHT
      }
      childTop = topY + (h - childrenTotal) / 2

      for (const child of visibleChildren) {
        const ch = subtreeHeight.get(child.id) ?? MIND_NODE_HEIGHT
        placeSubtree(child, depth + 1, childTop, visited)
        const childPos = posById.get(child.id)
        if (childPos) {
          edges.push({
            fromId: node.id,
            toId: child.id,
            x1: entry.x + entry.width,
            y1: entry.y + entry.height / 2,
            x2: childPos.x,
            y2: childPos.y + childPos.height / 2
          })
        }
        childTop += ch + MIND_V_GAP
      }
    }
  }

  let cursorY = MIND_PADDING
  for (let i = 0; i < roots.length; i++) {
    if (i > 0) cursorY += MIND_V_GAP * 2
    const rh = subtreeHeight.get(roots[i].id) ?? MIND_NODE_HEIGHT
    placeSubtree(roots[i], 0, cursorY)
    cursorY += rh
  }

  const crossLinks: PositionedCrossLink[] = []
  for (const link of links) {
    const from = posById.get(link.fromId)
    const to = posById.get(link.toId)
    if (!from || !to) continue
    crossLinks.push({
      link,
      x1: from.x + from.width / 2,
      y1: from.y + from.height / 2,
      x2: to.x + to.width / 2,
      y2: to.y + to.height / 2
    })
  }

  let maxX = 0
  let maxY = 0
  for (const p of positioned) {
    if (p.x + p.width > maxX) maxX = p.x + p.width
    if (p.y + p.height > maxY) maxY = p.y + p.height
  }

  return {
    nodes: positioned,
    edges,
    crossLinks,
    width: Math.max(360, maxX + MIND_PADDING),
    height: Math.max(240, maxY + MIND_PADDING)
  }
}

// ---------------------------------------------------------------------------
// Layered BFS TLA+ State Graph Layout
// ---------------------------------------------------------------------------

export const STATE_NODE_WIDTH = 176
export const STATE_NODE_HEIGHT = 76
export const STATE_H_GAP = 86
export const STATE_V_GAP = 28
export const STATE_PADDING = 36

export interface PositionedStateNode {
  id: string
  state: StateNode
  x: number
  y: number
  width: number
  height: number
}

export interface PositionedStateEdge {
  transition: StateTransition
  x1: number
  y1: number
  x2: number
  y2: number
  isSelfLoop: boolean
  isBackEdge: boolean
  curveOffset: number
}

export interface StateGraphLayout {
  nodes: PositionedStateNode[]
  edges: PositionedStateEdge[]
  width: number
  height: number
}

export function layoutStateGraph(report: ExplorationReport): StateGraphLayout {
  if (report.states.length === 0) {
    return { nodes: [], edges: [], width: 320, height: 200 }
  }

  const layers = new Map<number, StateNode[]>()
  let maxDepth = 0
  for (const s of report.states) {
    if (s.depth > maxDepth) maxDepth = s.depth
    const arr = layers.get(s.depth) ?? []
    arr.push(s)
    layers.set(s.depth, arr)
  }

  let maxLayerHeight = 0
  for (const list of layers.values()) {
    const h = list.length * STATE_NODE_HEIGHT + Math.max(0, list.length - 1) * STATE_V_GAP
    if (h > maxLayerHeight) maxLayerHeight = h
  }

  const positioned: PositionedStateNode[] = []
  const posById = new Map<string, PositionedStateNode>()

  for (let depth = 0; depth <= maxDepth; depth++) {
    const list = layers.get(depth) ?? []
    const layerHeight =
      list.length * STATE_NODE_HEIGHT + Math.max(0, list.length - 1) * STATE_V_GAP
    const startY = STATE_PADDING + (maxLayerHeight - layerHeight) / 2

    for (let row = 0; row < list.length; row++) {
      const state = list[row]
      const x = STATE_PADDING + depth * (STATE_NODE_WIDTH + STATE_H_GAP)
      const y = startY + row * (STATE_NODE_HEIGHT + STATE_V_GAP)
      const entry: PositionedStateNode = {
        id: state.id,
        state,
        x,
        y,
        width: STATE_NODE_WIDTH,
        height: STATE_NODE_HEIGHT
      }
      positioned.push(entry)
      posById.set(state.id, entry)
    }
  }

  // Offset parallel edges between the same ordered pair so labels don't collide
  const pairCounts = new Map<string, number>()
  const edges: PositionedStateEdge[] = []

  for (const tr of report.transitions) {
    const from = posById.get(tr.fromStateId)
    const to = posById.get(tr.toStateId)
    if (!from || !to) continue

    const key = `${tr.fromStateId}->${tr.toStateId}`
    const seen = pairCounts.get(key) ?? 0
    pairCounts.set(key, seen + 1)

    const isSelfLoop = tr.fromStateId === tr.toStateId
    const curveOffset = isSelfLoop
      ? 28 + seen * 18
      : tr.isBackEdge
        ? -(32 + seen * 20)
        : seen === 0
          ? 0
          : (seen % 2 === 1 ? 1 : -1) * Math.ceil(seen / 2) * 22

    edges.push({
      transition: tr,
      x1: isSelfLoop ? from.x + from.width / 2 : from.x + from.width,
      y1: isSelfLoop ? from.y : from.y + from.height / 2,
      x2: isSelfLoop ? to.x + to.width / 2 : to.x,
      y2: isSelfLoop ? to.y : to.y + to.height / 2,
      isSelfLoop,
      isBackEdge: tr.isBackEdge,
      curveOffset
    })
  }

  let maxX = 0
  let maxY = 0
  for (const p of positioned) {
    if (p.x + p.width > maxX) maxX = p.x + p.width
    if (p.y + p.height > maxY) maxY = p.y + p.height
  }

  return {
    nodes: positioned,
    edges,
    width: Math.max(360, maxX + STATE_PADDING),
    height: Math.max(240, maxY + STATE_PADDING * 2)
  }
}

// ---------------------------------------------------------------------------
// Token-Efficient Ancestry Breadcrumb Prompt Builders
// ---------------------------------------------------------------------------

export function getAncestryPath(board: BoardDocument, nodeId: string): MindMapNode[] {
  const byId = new Map<string, MindMapNode>()
  for (const n of board.nodes) byId.set(n.id, n)

  const chain: MindMapNode[] = []
  const visited = new Set<string>()
  let cur = byId.get(nodeId)
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id)
    chain.push(cur)
    cur = cur.parentId ? byId.get(cur.parentId) : undefined
  }
  chain.reverse()
  return chain
}

/**
 * Builds a concise, token-efficient prompt for focusing an Orca agent on a single Mind Map branch:
 * Root -> Parent -> Selected Node + sibling summary + board slug & nodeId.
 */
export function buildFocusPrompt(board: BoardDocument, nodeId: string): string {
  const chain = getAncestryPath(board, nodeId)
  if (chain.length === 0) {
    return `Focus on Branch Map board "${board.id}" ("${board.title}").`
  }

  const target = chain[chain.length - 1]
  const breadcrumb = chain.map((n) => n.label).join(' -> ')
  const siblings = board.nodes.filter(
    (n) => n.parentId === target.parentId && n.id !== target.id
  )
  const children = board.nodes.filter((n) => n.parentId === target.id)

  const lines: string[] = [
    `Focus on Branch Map branch:`,
    `Board: ${board.id} (rev ${board.revision}) | Node: ${target.id} [${target.kind}]`,
    `Path: ${breadcrumb}`
  ]

  if (target.summary.trim().length > 0) {
    lines.push(`Summary: ${target.summary.trim()}`)
  }

  if (siblings.length > 0) {
    const siblingList = siblings
      .slice(0, 8)
      .map((s) => `${s.label} (${s.kind})`)
      .join(', ')
    const extra = siblings.length > 8 ? ` +${siblings.length - 8} more` : ''
    lines.push(`Siblings: ${siblingList}${extra}`)
  }

  if (children.length > 0) {
    const childList = children
      .slice(0, 8)
      .map((c) => `${c.label} (${c.kind})`)
      .join(', ')
    const extra = children.length > 8 ? ` +${children.length - 8} more` : ''
    lines.push(`Direct children: ${childList}${extra}`)
  }

  lines.push(
    `Continue brainstorming on "${target.label}" and update board "${board.id}" under parentId "${target.id}" via bmap.mjs.`
  )
  return lines.join('\n')
}

function formatTraceSteps(trace: readonly TraceStep[]): string[] {
  if (trace.length === 0) return ['  (occurs in initial state s0)']
  return trace.map((step, i) => {
    const diffText =
      step.diffs.length === 0
        ? 'no change'
        : step.diffs.map((d) => `${d.variable}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`).join(', ')
    return `  ${i + 1}. ${step.actionName} (${step.fromStateId} -> ${step.toStateId}): ${diffText}`
  })
}

/**
 * Builds a concise prompt for a TLA+ model, including the shortest failing counterexample or deadlock trace.
 */
export function buildTlaFocusPrompt(
  board: BoardDocument,
  report: ExplorationReport
): string {
  const lines: string[] = [
    `Analyze TLA+ model in Branch Map:`,
    `Board: ${board.id} (rev ${board.revision}) | Model: ${report.modelId} ("${report.modelName}")`,
    `Stats: ${report.stats.statesExplored} states, ${report.stats.transitionsExplored} transitions${report.truncated ? ' (bounded)' : ''}`
  ]

  if (report.violations.length > 0) {
    const v = report.violations[0]
    lines.push(`Failing invariant: ${v.invariantName} at ${v.stateId} (${JSON.stringify(v.state)})`)
    lines.push('Shortest counterexample trace:')
    lines.push(...formatTraceSteps(v.trace))
    lines.push('Explain why this invariant failed and propose a guard/update fix via bmap.mjs.')
  } else if (report.deadlocks.length > 0) {
    const d = report.deadlocks[0]
    lines.push(`Deadlock reached at ${d.stateId} (${JSON.stringify(d.state)})`)
    lines.push('Shortest trace to deadlock:')
    lines.push(...formatTraceSteps(d.trace))
    lines.push('Explain the deadlock and propose either a missing transition or terminalExpr via bmap.mjs.')
  } else {
    const unreachable = report.goals.filter((g) => !g.reachable)
    if (unreachable.length > 0) {
      lines.push(`Unreachable goals: ${unreachable.map((g) => g.goalName).join(', ')}`)
    } else {
      lines.push('All invariants hold and all goals are reachable with zero deadlocks.')
    }
    if (report.deadActions.length > 0) {
      lines.push(`Never-enabled actions: ${report.deadActions.map((a) => a.actionName).join(', ')}`)
    }
    lines.push(`Review or refine model "${report.modelId}" on board "${board.id}" via bmap.mjs.`)
  }

  return lines.join('\n')
}
