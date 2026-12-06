import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createBoardDocument, createStarterTlaModel } from '../schema.ts'
import {
  applyOps,
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory
} from '../ops.ts'

describe('atomic board operations & optimistic concurrency', () => {
  test('supports all mind map & TLA+ operations immutably', () => {
    const initial = createBoardDocument({
      id: 'ops-board',
      title: 'Ops Board',
      now: '2026-12-07T00:00:00.000Z'
    })

    const r1 = applyOps(
      initial,
      [
        {
          op: 'addNode',
          id: 'n-1',
          parentId: 'n-root',
          label: 'Option A',
          summary: 'Fast path',
          kind: 'decision',
          source: 'bot'
        },
        {
          op: 'addNode',
          id: 'n-2',
          parentId: 'n-root',
          label: 'Option B',
          kind: 'idea',
          source: 'user'
        },
        {
          op: 'addNode',
          id: 'n-3',
          parentId: 'n-1',
          label: 'Sub-detail',
          kind: 'pro',
          source: 'bot'
        },
        { op: 'addLink', id: 'l-1', fromId: 'n-1', toId: 'n-2', label: 'alternative to' },
        { op: 'setTitle', title: 'Ops Board Updated' },
        { op: 'setMode', mode: 'tla' }
      ],
      { expectedRevision: 1, now: '2026-12-07T00:01:00.000Z' }
    )

    assert.equal(r1.ok, true)
    assert.equal(initial.nodes.length, 1, 'original board remains immutable')
    if (!r1.ok) return

    assert.equal(r1.board.revision, 2)
    assert.equal(r1.board.title, 'Ops Board Updated')
    assert.equal(r1.board.mode, 'tla')
    assert.equal(r1.board.nodes.length, 4)
    assert.equal(r1.board.links.length, 1)

    // Update, reparent, remove link, deleteNode (keep children), TLA+ model ops
    const model = createStarterTlaModel('worker-lock', 'n-1')
    const r2 = applyOps(
      r1.board,
      [
        { op: 'updateNode', id: 'n-2', label: 'Option B (Revised)', kind: 'question' },
        { op: 'reparentNode', id: 'n-3', newParentId: 'n-2' },
        { op: 'removeLink', id: 'l-1' },
        { op: 'deleteNode', id: 'n-2', deleteSubtree: false },
        { op: 'upsertTlaModel', model },
        {
          op: 'addTlaAction',
          modelId: model.id,
          action: {
            id: 'act-reset',
            name: 'ResetAll',
            guard: 'w1 = "done" /\\ w2 = "done"',
            updates: { w1: '"idle"', w2: '"idle"', lockOwner: '"none"' }
          }
        }
      ],
      { expectedRevision: 2 }
    )

    assert.equal(r2.ok, true)
    if (!r2.ok) return
    assert.equal(r2.board.revision, 3)
    // n-3 was reattached to n-root when n-2 was deleted with deleteSubtree: false
    const n3 = r2.board.nodes.find((n) => n.id === 'n-3')
    assert.equal(n3?.parentId, 'n-root')
    assert.equal(r2.board.links.length, 0)
    assert.equal(r2.board.tlaModels.length, 1)
    assert.equal(r2.board.tlaModels[0].actions.length, 5)

    // Delete subtree & delete TLA+ model
    const r3 = applyOps(
      r2.board,
      [
        { op: 'deleteNode', id: 'n-1', deleteSubtree: true },
        { op: 'deleteTlaModel', modelId: model.id }
      ],
      { expectedRevision: 3 }
    )
    assert.equal(r3.ok, true)
    if (!r3.ok) return
    assert.equal(r3.board.tlaModels.length, 0)
    assert.equal(r3.board.nodes.some((n) => n.id === 'n-1'), false)
  })

  test('rejects stale expectedRevision with conflict code and prevents cycle reparenting', () => {
    const board = createBoardDocument({ id: 'conflict-board', title: 'Conflict Test' })
    const r1 = applyOps(board, [
      { op: 'addNode', id: 'n-a', parentId: 'n-root', label: 'A' },
      { op: 'addNode', id: 'n-b', parentId: 'n-a', label: 'B' }
    ])
    assert.equal(r1.ok, true)
    if (!r1.ok) return

    const stale = applyOps(
      r1.board,
      [{ op: 'setTitle', title: 'Stale' }],
      { expectedRevision: 1 }
    )
    assert.equal(stale.ok, false)
    if (!stale.ok) {
      assert.equal(stale.code, 'conflict')
      assert.equal(stale.currentRevision, 2)
    }

    const cycleAttempt = applyOps(r1.board, [
      { op: 'reparentNode', id: 'n-a', newParentId: 'n-b' }
    ])
    assert.equal(cycleAttempt.ok, false)
    if (!cycleAttempt.ok) {
      assert.equal(cycleAttempt.code, 'invalid_op')
    }
  })

  test('bounded undo/redo history stack works deterministically', () => {
    let h = createHistory('v0', 3)
    assert.equal(canUndo(h), false)
    assert.equal(canRedo(h), false)

    h = pushHistory(h, 'v1')
    h = pushHistory(h, 'v2')
    h = pushHistory(h, 'v3')
    h = pushHistory(h, 'v4') // drops v0 because maxEntries=3

    assert.equal(h.present, 'v4')
    assert.deepEqual(h.past, ['v1', 'v2', 'v3'])

    h = undoHistory(h)
    assert.equal(h.present, 'v3')
    assert.equal(canRedo(h), true)

    h = redoHistory(h)
    assert.equal(h.present, 'v4')
    assert.equal(canRedo(h), false)
  })
})
