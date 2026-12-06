import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { findNonJsonPaths, sanitizeJsonPayload } from '../protocol.ts'
import * as workerMain from '../worker.ts'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('worker handles full board & TLA+ lifecycle with storage:own only', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-worker-test-'))
  const prevEnv = process.env.ORCA_BRANCH_MAP_DIR
  process.env.ORCA_BRANCH_MAP_DIR = tmpDir

  try {
    const host = mockHost()
    const worker = await mountWorker(workerMain, { host })

    // Visibility toggle starts/stops watcher cleanly
    const visOn = await worker.request('panel.visibility', { visible: true })
    assert.equal(visOn.ok, true)
    assert.equal(visOn.watching, true)

    // Create a board with starter TLA+ template
    const created = await worker.request('board.create', {
      title: 'Worker Test Board',
      slug: 'worker-test',
      template: 'retry-queue'
    })
    assert.equal(created.board.id, 'worker-test')
    assert.equal(created.activeSlug, 'worker-test')
    assert.equal(created.boards.length, 1)

    // Apply atomic ops
    const updated = await worker.request('board.applyOps', {
      slug: 'worker-test',
      expectedRevision: 1,
      ops: [
        {
          op: 'addNode',
          id: 'n-idea',
          parentId: 'n-root',
          label: 'Dead-letter alert',
          kind: 'idea',
          source: 'bot'
        }
      ]
    })
    assert.equal(updated.board.revision, 2)
    assert.deepEqual(updated.changedNodeIds, ['n-idea'])

    // Stale revision rejects with Orca conflict code
    await assert.rejects(
      worker.request('board.applyOps', {
        slug: 'worker-test',
        expectedRevision: 1,
        ops: [{ op: 'setTitle', title: 'Stale' }]
      }),
      (err: unknown) => (err as { code?: string })?.code === 'conflict'
    )

    // Focus prompt
    const focus = await worker.request('board.focusPrompt', {
      slug: 'worker-test',
      nodeId: 'n-idea'
    })
    assert.match(focus.prompt, /Worker Test Board -> Dead-letter alert/)

    // TLA+ explore and export
    const explored = await worker.request('tla.explore', {
      slug: 'worker-test',
      modelId: 'model-retry-queue'
    })
    assert.equal(explored.report.violations.length, 0)
    assert.equal(explored.report.deadlocks.length, 0)

    const exported = await worker.request('tla.export', {
      slug: 'worker-test',
      modelId: 'model-retry-queue'
    })
    assert.equal(exported.bundle.tlaFileName, 'RetryQueue.tla')
    assert.match(exported.bundle.cfg, /SPECIFICATION Spec/)

    // Hide panel stops watcher
    const visOff = await worker.request('panel.visibility', { visible: false })
    assert.equal(visOff.watching, false)

    // Delete board
    const deleted = await worker.request('board.delete', { slug: 'worker-test' })
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.boards.length, 0)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    if (prevEnv === undefined) delete process.env.ORCA_BRANCH_MAP_DIR
    else process.env.ORCA_BRANCH_MAP_DIR = prevEnv
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('regression: board.load accepts {}, null, undefined, and { slug: null } with strict JsonValue payloads', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-worker-empty-'))
  const prevEnv = process.env.ORCA_BRANCH_MAP_DIR
  process.env.ORCA_BRANCH_MAP_DIR = tmpDir

  try {
    // Verify the exact previously failing shape ({ slug: undefined }) is caught and sanitized
    assert.deepEqual(findNonJsonPaths({ slug: undefined }), ['$.slug: undefined'])
    const sanitizedLoad = sanitizeJsonPayload({ slug: undefined })
    assert.deepEqual(sanitizedLoad, {})
    assert.deepEqual(findNonJsonPaths(sanitizedLoad), [])

    // Verify clearing terminalExpr produces strict JsonValue after sanitization
    const sanitizedModel = sanitizeJsonPayload({
      id: 'm-1',
      name: 'M',
      moduleName: 'M',
      terminalExpr: undefined,
      maxStates: 50
    })
    assert.equal('terminalExpr' in (sanitizedModel as Record<string, unknown>), false)
    assert.deepEqual(findNonJsonPaths(sanitizedModel), [])

    const host = mockHost()
    const worker = await mountWorker(workerMain, { host })

    // Empty store: boards.list returns activeSlug: null
    const initialList = await worker.request('boards.list')
    assert.deepEqual(initialList.boards, [])
    assert.equal(initialList.activeSlug, null)
    assert.deepEqual(findNonJsonPaths(initialList), [])

    // Empty object {} (what the fixed panel sends when activeSlug is null) creates starter board
    const loadedFromEmptyObj = await worker.request('board.load', {})
    assert.equal(loadedFromEmptyObj.board.id, 'welcome-brainstorm')
    assert.equal(loadedFromEmptyObj.activeSlug, 'welcome-brainstorm')
    assert.deepEqual(findNonJsonPaths(loadedFromEmptyObj), [])

    // Omitted undefined, null, and { slug: null } all load cleanly too
    const loadedUndefined = await worker.request('board.load')
    assert.equal(loadedUndefined.board.id, 'welcome-brainstorm')

    const loadedNull = await worker.request('board.load', null)
    assert.equal(loadedNull.board.id, 'welcome-brainstorm')

    const loadedNullSlug = await worker.request('board.load', { slug: null })
    assert.equal(loadedNullSlug.board.id, 'welcome-brainstorm')

    // Panel visibility handles null activeSlug cleanly
    const vis = await worker.request('panel.visibility', { visible: true, activeSlug: null })
    assert.equal(vis.ok, true)
    assert.deepEqual(findNonJsonPaths(vis), [])

    // TLA+ explore with unknown variable (no close match) returns strict JsonValue (no suggestion: undefined)
    await worker.request('board.applyOps', {
      slug: 'welcome-brainstorm',
      expectedRevision: 1,
      ops: [
        {
          op: 'upsertTlaModel',
          model: {
            id: 'm-lint-check',
            name: 'Lint Check',
            moduleName: 'LintCheck',
            variables: [{ name: 'x', initial: 0 }],
            actions: [
              {
                id: 'a1',
                name: 'BadAct',
                guard: 'zzzzUnknown = 1',
                updates: { qqqqUnknown: '1' }
              }
            ],
            invariants: [],
            goals: [],
            maxStates: 20
          }
        }
      ]
    })
    const lintReport = await worker.request('tla.explore', {
      slug: 'welcome-brainstorm',
      modelId: 'm-lint-check'
    })
    assert.equal(lintReport.report.lint.ok, false)
    assert.deepEqual(findNonJsonPaths(lintReport), [])

    // Malformed null/empty inputs to slug-requiring handlers fail with invalid_params, not TypeError
    for (const method of [
      'board.delete',
      'board.setActive',
      'board.applyOps',
      'board.focusPrompt',
      'tla.explore',
      'tla.export'
    ] as const) {
      await assert.rejects(
        worker.request(method as never, null as never),
        (err: unknown) => (err as { code?: string })?.code === 'invalid_params',
        `${method} should reject null input with invalid_params`
      )
    }

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevEnv === undefined) delete process.env.ORCA_BRANCH_MAP_DIR
    else process.env.ORCA_BRANCH_MAP_DIR = prevEnv
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('regression: panel source and built bundle never send undefined object properties in plugin.request', async () => {
  const srcApp = await fs.readFile(path.join(PLUGIN_ROOT, 'src', 'panel', 'app.ts'), 'utf8')
  const builtApp = await fs.readFile(path.join(PLUGIN_ROOT, 'panel', 'app.js'), 'utf8')

  for (const [label, content] of [
    ['src/panel/app.ts', srcApp],
    ['panel/app.js', builtApp]
  ]) {
    assert.equal(
      /slug\s*:\s*[^,\n}]*\?\?\s*undefined/.test(content),
      false,
      `${label} must not pass { slug: ... ?? undefined } to board.load`
    )
    assert.equal(
      /terminalExpr\s*=\s*[^;\n]*\|\|\s*undefined/.test(content),
      false,
      `${label} must delete terminalExpr instead of assigning undefined`
    )
  }
})
