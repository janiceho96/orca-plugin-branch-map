import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MAX_BOARD_BYTES, createBoardDocument } from '../schema.ts'
import { BrainstormStore, StoreError, getDefaultBrainstormsDir, resolveSafeChildPath } from '../store.ts'
import { runCli } from '../../bin/bmap.mjs'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.orca' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkFiles(full, out)
    } else if (/\.(ts|tsx|js|mjs|cjs|html)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('security, path-jailing, atomic writes, CLI round-trip, and static audit', () => {
  test('rejects path traversal and invalid slugs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-sec-path-'))
    try {
      const store = new BrainstormStore(tmpDir)
      const badSlugs = [
        '../outside',
        '..\\outside',
        'sub/dir',
        'UpperCase',
        '-bad',
        'bad.slug',
        'a'.repeat(65),
        ''
      ]
      for (const bad of badSlugs) {
        await assert.rejects(
          store.readBoard(bad),
          (err: unknown) => err instanceof StoreError && err.code === 'invalid_slug',
          `should reject slug "${bad}"`
        )
      }
      assert.throws(
        () => resolveSafeChildPath(tmpDir, '../escape.json'),
        (err: unknown) => err instanceof StoreError && err.code === 'path_escape'
      )
      assert.throws(
        () => resolveSafeChildPath(tmpDir, 'nested/file.json'),
        (err: unknown) => err instanceof StoreError && err.code === 'path_escape'
      )
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('rejects symlinks via lstat before reading or writing', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-sec-sym-'))
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-sec-out-'))
    try {
      const store = new BrainstormStore(tmpDir)
      await store.ensureReady()

      const outsideFile = path.join(outsideDir, 'secret.bmap.json')
      const validBoard = createBoardDocument({ id: 'sym-board', title: 'Symlink Target' })
      await fs.writeFile(outsideFile, JSON.stringify(validBoard), 'utf8')

      const symlinkPath = path.join(tmpDir, 'sym-board.bmap.json')
      let createdSymlink = false
      try {
        await fs.symlink(outsideFile, symlinkPath, 'file')
        createdSymlink = true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== 'EPERM' && code !== 'EACCES') throw err
      }

      if (createdSymlink) {
        await assert.rejects(
          store.readBoard('sym-board'),
          (err: unknown) => err instanceof StoreError && err.code === 'symlink_rejected'
        )
        await assert.rejects(
          store.writeBoard(validBoard),
          (err: unknown) => err instanceof StoreError && err.code === 'symlink_rejected'
        )
      } else {
        // Fallback when Windows Developer Mode is off: test directory junction symlink rejection
        const junctionPath = path.join(tmpDir, 'linked-store')
        await fs.symlink(outsideDir, junctionPath, 'junction')
        const linkedStore = new BrainstormStore(junctionPath)
        await assert.rejects(
          linkedStore.listBoards(),
          (err: unknown) => err instanceof StoreError && err.code === 'symlink_rejected'
        )
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
      await fs.rm(outsideDir, { recursive: true, force: true })
    }
  })

  test('enforces 512 KiB file size cap and performs clean Windows-safe atomic writes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-sec-size-'))
    try {
      const store = new BrainstormStore(tmpDir)
      await store.ensureReady()

      // Oversize file on disk rejected before reading
      const oversizePath = path.join(tmpDir, 'oversize.bmap.json')
      await fs.writeFile(oversizePath, ' '.repeat(MAX_BOARD_BYTES + 100), 'utf8')
      await assert.rejects(
        store.readBoard('oversize'),
        (err: unknown) => err instanceof StoreError && err.code === 'too_large'
      )

      // Atomic write leaves no stray .tmp-* files behind
      const created = await store.createBoard({ slug: 'clean-write', title: 'Clean Write' })
      assert.equal(created.revision, 1)
      const entries = await fs.readdir(tmpDir)
      assert.equal(entries.some((e) => e.startsWith('.tmp-')), false)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('bin/bmap.mjs supports full stdin & --file JSON round-trip with conflict detection', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-cli-test-'))
    try {
      const createRes = await runCli(['create', '--stdin', '--dir', tmpDir], {
        stdinText: JSON.stringify({
          title: 'CLI Brainstorm',
          slug: 'cli-brainstorm',
          template: 'worker-lock'
        })
      })
      assert.equal(createRes.exitCode, 0, createRes.stderr)
      const created = JSON.parse(createRes.stdout)
      assert.equal(created.board.id, 'cli-brainstorm')

      // Apply via --stdin
      const applyRes = await runCli(['apply', '--stdin', '--dir', tmpDir], {
        stdinText: JSON.stringify({
          expectedRevision: 1,
          ops: [
            {
              op: 'addNode',
              id: 'n-cli-1',
              parentId: 'n-root',
              label: 'Added via CLI stdin',
              kind: 'idea',
              source: 'bot'
            }
          ]
        })
      })
      assert.equal(applyRes.exitCode, 0, applyRes.stderr)
      assert.equal(JSON.parse(applyRes.stdout).board.revision, 2)

      // Apply via --file
      const opsFile = path.join(tmpDir, 'ops-input.json')
      await fs.writeFile(
        opsFile,
        JSON.stringify({
          slug: 'cli-brainstorm',
          expectedRevision: 2,
          ops: [{ op: 'updateNode', id: 'n-cli-1', kind: 'decision', source: 'bot' }]
        }),
        'utf8'
      )
      const fileRes = await runCli(['apply', '--file', opsFile, '--dir', tmpDir])
      assert.equal(fileRes.exitCode, 0, fileRes.stderr)
      assert.equal(JSON.parse(fileRes.stdout).board.revision, 3)

      // Stale expectedRevision returns exitCode 2 and conflict JSON
      const conflictRes = await runCli(['apply', '--stdin', '--dir', tmpDir], {
        stdinText: JSON.stringify({
          slug: 'cli-brainstorm',
          expectedRevision: 1,
          ops: [{ op: 'setTitle', title: 'Nope' }]
        })
      })
      assert.equal(conflictRes.exitCode, 2)
      assert.equal(JSON.parse(conflictRes.stderr).code, 'conflict')

      // check-tla and export-tla
      const checkRes = await runCli(['check-tla', 'cli-brainstorm', '--dir', tmpDir])
      assert.equal(checkRes.exitCode, 0, checkRes.stderr)
      const report = JSON.parse(checkRes.stdout)
      assert.equal(report.violations.length, 0)

      const exportRes = await runCli(['export-tla', 'cli-brainstorm', '--raw-tla', '--dir', tmpDir])
      assert.equal(exportRes.exitCode, 0, exportRes.stderr)
      assert.match(exportRes.stdout, /---- MODULE WorkerLock ----/)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('static security scan confirms zero forbidden APIs and minimal storage:own manifest', async () => {
    const manifestRaw = await fs.readFile(path.join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')
    const manifest = JSON.parse(manifestRaw)
    assert.deepEqual(manifest.capabilities, [{ kind: 'storage:own' }])

    // Build patterns dynamically so this test file itself never contains literal forbidden calls
    const forbiddenPatterns: Array<{ name: string; regex: RegExp }> = [
      { name: 'dynamic code eval', regex: new RegExp('\\b' + 'ev' + 'al\\s*\\(') },
      { name: 'Function constructor', regex: new RegExp('new\\s+' + 'Func' + 'tion\\b') },
      { name: 'subprocess module', regex: new RegExp('child' + '_process') },
      { name: 'unsafe HTML property', regex: new RegExp('\\.' + 'inner' + 'HTML\\b') },
      { name: 'unsafe outer HTML property', regex: new RegExp('\\.' + 'outer' + 'HTML\\b') },
      { name: 'document.write', regex: new RegExp('document\\.' + 'wr' + 'ite\\s*\\(') },
      { name: 'outbound fetch', regex: new RegExp('\\b' + 'fet' + 'ch\\s*\\(') },
      { name: 'node http/https import', regex: new RegExp('node:' + 'https?\\b') }
    ]

    const files = await walkFiles(PLUGIN_ROOT)
    assert.ok(files.length >= 10, `expected plugin source files, found ${files.length}`)

    const hits: string[] = []
    for (const file of files) {
      const content = await fs.readFile(file, 'utf8')
      for (const pat of forbiddenPatterns) {
        if (pat.regex.test(content)) {
          hits.push(`${path.relative(PLUGIN_ROOT, file)}: matched ${pat.name}`)
        }
      }
    }
    assert.deepEqual(hits, [], `forbidden APIs detected:\n${hits.join('\n')}`)
  })

  test('getDefaultBrainstormsDir resolves portable 3-tier priority cleanly', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'bmap-dir-prio-'))
    const prevOrca = process.env.ORCA_BRANCH_MAP_DIR
    const prevLegacy = process.env.BRANCH_MAP_DIR
    try {
      delete process.env.ORCA_BRANCH_MAP_DIR
      delete process.env.BRANCH_MAP_DIR

      // Priority 1: ORCA_BRANCH_MAP_DIR env var wins
      const envTarget = path.join(tmpBase, 'env-store')
      process.env.ORCA_BRANCH_MAP_DIR = envTarget
      assert.equal(getDefaultBrainstormsDir(), path.resolve(envTarget))
      delete process.env.ORCA_BRANCH_MAP_DIR

      // Priority 2: sibling ../../brainstorms when nested under plugins/<plugin>
      const fakeWorkspace = path.join(tmpBase, 'ws')
      const fakePluginRoot = path.join(fakeWorkspace, 'plugins', 'branch-map')
      const fakeBrainstorms = path.join(fakeWorkspace, 'brainstorms')
      await fs.mkdir(fakePluginRoot, { recursive: true })
      await fs.mkdir(fakeBrainstorms, { recursive: true })
      assert.equal(getDefaultBrainstormsDir(fakePluginRoot), path.resolve(fakeBrainstorms))

      // Priority 3: standalone checkout falls back to ~/.orca/branch-map/brainstorms
      const standalonePlugin = path.join(tmpBase, 'standalone-repo')
      await fs.mkdir(standalonePlugin, { recursive: true })
      assert.equal(
        getDefaultBrainstormsDir(standalonePlugin),
        path.join(os.homedir(), '.orca', 'branch-map', 'brainstorms')
      )
    } finally {
      if (prevOrca === undefined) delete process.env.ORCA_BRANCH_MAP_DIR
      else process.env.ORCA_BRANCH_MAP_DIR = prevOrca
      if (prevLegacy === undefined) delete process.env.BRANCH_MAP_DIR
      else process.env.BRANCH_MAP_DIR = prevLegacy
      await fs.rm(tmpBase, { recursive: true, force: true })
    }
  })
})
