import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  MAX_BOARD_BYTES,
  MAX_NODES,
  MAX_TLA_MODELS,
  createBoardDocument,
  createStarterTlaModel,
  isValidSlug,
  parseBoardJson,
  validateBoard
} from '../schema.ts'

describe('schema validation & security caps', () => {
  test('accepts a valid board with starter TLA+ model and strips non-domain view fields', () => {
    const board = createBoardDocument({
      id: 'api-gateway-design',
      title: 'API Gateway Design',
      template: 'retry-queue',
      now: '2026-12-07T00:00:00.000Z'
    })
    const withViewNoise = {
      ...board,
      pan: { x: 100, y: 200 },
      zoom: 1.5,
      selectedNodeId: 'n-root',
      collapsed: ['n-root']
    }
    const res = validateBoard(withViewNoise)
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.value.id, 'api-gateway-design')
      assert.equal('pan' in (res.value as unknown as Record<string, unknown>), false)
      assert.equal('zoom' in (res.value as unknown as Record<string, unknown>), false)
      assert.equal('collapsed' in (res.value as unknown as Record<string, unknown>), false)
      assert.equal(res.value.tlaModels.length, 1)
    }
  })

  test('rejects prototype pollution keys in raw JSON and objects', () => {
    const board = createBoardDocument({
      id: 'safe-board',
      title: 'Safe Board',
      now: '2026-12-07T00:00:00.000Z'
    })
    const rawProto = `{"__proto__":{"polluted":true}, ${JSON.stringify(board).slice(1)}`
    const parsedProto = parseBoardJson(rawProto)
    assert.equal(parsedProto.ok, false)

    const rawCtor = JSON.stringify({ ...board, constructor: { evil: 1 } })
    const parsedCtor = parseBoardJson(rawCtor)
    assert.equal(parsedCtor.ok, false)

    const nestedPrototype = JSON.parse(JSON.stringify(board))
    nestedPrototype.nodes[0].prototype = { x: 1 }
    const res = validateBoard(nestedPrototype)
    assert.equal(res.ok, false)
  })

  test('enforces strict slug rules', () => {
    assert.equal(isValidSlug('valid-slug-123'), true)
    assert.equal(isValidSlug('a'), true)
    assert.equal(isValidSlug('../escape'), false)
    assert.equal(isValidSlug('UpperCase'), false)
    assert.equal(isValidSlug('-leading-dash'), false)
    assert.equal(isValidSlug('with space'), false)
    assert.equal(isValidSlug('a'.repeat(65)), false)
  })

  test('rejects parent cycles and missing parent references', () => {
    const board = createBoardDocument({
      id: 'cycle-test',
      title: 'Cycle Test',
      now: '2026-12-07T00:00:00.000Z'
    })
    board.nodes.push(
      {
        id: 'n-a',
        parentId: 'n-b',
        label: 'A',
        summary: '',
        kind: 'idea',
        source: 'user',
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z'
      },
      {
        id: 'n-b',
        parentId: 'n-a',
        label: 'B',
        summary: '',
        kind: 'idea',
        source: 'user',
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z'
      }
    )
    const res = validateBoard(board)
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.ok(res.issues.some((i) => i.message.toLowerCase().includes('cycle')))
    }
  })

  test('enforces node cap (500), TLA+ model cap (20), and 512 KiB size cap', () => {
    const now = '2026-12-07T00:00:00.000Z'
    const tooManyNodes = createBoardDocument({ id: 'cap-nodes', title: 'Cap', now })
    for (let i = 1; i <= MAX_NODES; i++) {
      tooManyNodes.nodes.push({
        id: `n-${i}`,
        parentId: 'n-root',
        label: `Node ${i}`,
        summary: '',
        kind: 'idea',
        source: 'bot',
        createdAt: now,
        updatedAt: now
      })
    }
    assert.equal(validateBoard(tooManyNodes).ok, false)

    const tooManyModels = createBoardDocument({ id: 'cap-models', title: 'Cap', now })
    for (let i = 0; i <= MAX_TLA_MODELS; i++) {
      const m = createStarterTlaModel('worker-lock')
      m.id = `m-${i}`
      tooManyModels.tlaModels.push(m)
    }
    assert.equal(validateBoard(tooManyModels).ok, false)

    const hugeRaw = JSON.stringify({
      ...createBoardDocument({ id: 'huge', title: 'Huge', now }),
      nodes: Array.from({ length: 160 }, (_, idx) => ({
        id: idx === 0 ? 'n-root' : `n-${idx}`,
        parentId: idx === 0 ? null : 'n-root',
        label: `Node ${idx}`,
        summary: 'x'.repeat(3800),
        kind: idx === 0 ? 'root' : 'idea',
        source: 'user',
        createdAt: now,
        updatedAt: now
      }))
    })
    assert.ok(Buffer.byteLength(hugeRaw, 'utf8') > MAX_BOARD_BYTES)
    assert.equal(parseBoardJson(hugeRaw).ok, false)
  })
})
