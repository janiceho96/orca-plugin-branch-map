import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createBoardDocument, createStarterTlaModel } from '../schema.ts'
import { applyOps } from '../ops.ts'
import { exploreModel } from '../tla.ts'
import {
  buildFocusPrompt,
  buildTlaFocusPrompt,
  layoutMindMap,
  layoutStateGraph
} from '../layout.ts'

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  )
}

describe('SVG tree/graph layout and ancestry breadcrumb prompt builders', () => {
  test('Mind Map layout produces non-overlapping coordinates and handles collapsed subtrees', () => {
    const base = createBoardDocument({ id: 'layout-board', title: 'Architecture' })
    const res = applyOps(base, [
      { op: 'addNode', id: 'n-1', parentId: 'n-root', label: 'Storage', kind: 'decision' },
      { op: 'addNode', id: 'n-2', parentId: 'n-root', label: 'Sync', kind: 'question' },
      { op: 'addNode', id: 'n-3', parentId: 'n-1', label: 'SQLite', kind: 'pro' },
      { op: 'addNode', id: 'n-4', parentId: 'n-1', label: 'JSON Files', kind: 'pro' },
      { op: 'addNode', id: 'n-5', parentId: 'n-2', label: 'fs.watch', kind: 'idea' },
      { op: 'addNode', id: 'n-6', parentId: 'n-2', label: 'mtime fallback', kind: 'idea' },
      { op: 'addLink', id: 'l-1', fromId: 'n-4', toId: 'n-5', label: 'watched by' }
    ])
    assert.equal(res.ok, true)
    if (!res.ok) return

    const full = layoutMindMap(res.board.nodes, res.board.links)
    assert.equal(full.nodes.length, 7)
    assert.equal(full.edges.length, 6)
    assert.equal(full.crossLinks.length, 1)

    for (let i = 0; i < full.nodes.length; i++) {
      for (let j = i + 1; j < full.nodes.length; j++) {
        assert.equal(
          boxesOverlap(full.nodes[i], full.nodes[j]),
          false,
          `nodes ${full.nodes[i].id} and ${full.nodes[j].id} must not overlap`
        )
      }
    }

    const collapsed = layoutMindMap(res.board.nodes, res.board.links, new Set(['n-1']))
    assert.equal(collapsed.nodes.length, 5)
    const collapsedNode = collapsed.nodes.find((n) => n.id === 'n-1')
    assert.equal(collapsedNode?.collapsed, true)
    assert.equal(collapsedNode?.hiddenDescendantCount, 2)
  })

  test('TLA+ layered BFS state-graph layout produces non-overlapping state boxes', () => {
    const report = exploreModel(createStarterTlaModel('retry-queue'))
    const graph = layoutStateGraph(report)
    assert.equal(graph.nodes.length, report.states.length)
    assert.equal(graph.edges.length, report.transitions.length)

    for (let i = 0; i < graph.nodes.length; i++) {
      for (let j = i + 1; j < graph.nodes.length; j++) {
        assert.equal(
          boxesOverlap(graph.nodes[i], graph.nodes[j]),
          false,
          `states ${graph.nodes[i].id} and ${graph.nodes[j].id} must not overlap`
        )
      }
    }
  })

  test('buildFocusPrompt produces concise Root -> Parent -> Selected breadcrumb with siblings', () => {
    const base = createBoardDocument({ id: 'prompt-board', title: 'Checkout Flow' })
    const res = applyOps(base, [
      { op: 'addNode', id: 'n-pay', parentId: 'n-root', label: 'Payments', kind: 'decision' },
      {
        op: 'addNode',
        id: 'n-retry',
        parentId: 'n-pay',
        label: 'Retry Policy',
        summary: 'Exponential backoff up to 3 attempts.',
        kind: 'question'
      },
      { op: 'addNode', id: 'n-refund', parentId: 'n-pay', label: 'Refunds', kind: 'parked' }
    ])
    assert.equal(res.ok, true)
    if (!res.ok) return

    const prompt = buildFocusPrompt(res.board, 'n-retry')
    assert.match(prompt, /Board: prompt-board \(rev 2\) \| Node: n-retry \[question\]/)
    assert.match(prompt, /Path: Checkout Flow -> Payments -> Retry Policy/)
    assert.match(prompt, /Siblings: Refunds \(parked\)/)
    assert.match(prompt, /parentId "n-retry"/)
  })

  test('buildTlaFocusPrompt includes failing counterexample trace steps', () => {
    const board = createBoardDocument({ id: 'tla-prompt', title: 'Lock Check' })
    const buggy = createStarterTlaModel('worker-lock')
    // Introduce a bug: allow W2Acquire even if lockOwner != "none"
    buggy.actions[2].guard = 'w2 = "idle"'
    const report = exploreModel(buggy)
    assert.ok(report.violations.length > 0)

    const prompt = buildTlaFocusPrompt(board, report)
    assert.match(prompt, /Failing invariant:/)
    assert.match(prompt, /Shortest counterexample trace:/)
    assert.match(prompt, /W2Acquire/)
  })
})
