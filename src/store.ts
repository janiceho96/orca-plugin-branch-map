// Path-jailed, symlink-safe, Windows-atomic filesystem store for Branch Map (.bmap.json).
// Uses ONLY Node built-in modules (fs/promises, path, os, url, crypto).

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_BOARD_BYTES,
  createBoardDocument,
  isValidSlug,
  parseBoardJson,
  slugifyTitle,
  summarizeBoard,
  validateBoard,
  type BoardDocument,
  type BoardMode,
  type BoardSummary,
  type StarterTemplateId
} from './schema.ts'
import { applyOps, type ApplyResult, type BoardOp } from './ops.ts'

export const BOARD_EXT = '.bmap.json'
export const ACTIVE_FILE = '.active'
const RENAME_MAX_RETRIES = 3
const RENAME_RETRY_DELAY_MS = 25

export type StoreErrorCode =
  | 'invalid_slug'
  | 'path_escape'
  | 'symlink_rejected'
  | 'too_large'
  | 'not_found'
  | 'already_exists'
  | 'invalid_board'
  | 'conflict'
  | 'io_error'

export class StoreError extends Error {
  readonly code: StoreErrorCode
  readonly currentRevision?: number

  constructor(code: StoreErrorCode, message: string, currentRevision?: number) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.currentRevision = currentRevision
  }
}

export function getDefaultBrainstormsDir(pluginRootOverride?: string): string {
  const fromEnv = process.env.ORCA_BRANCH_MAP_DIR ?? process.env.BRANCH_MAP_DIR
  if (fromEnv && fromEnv.trim().length > 0) {
    return path.resolve(fromEnv.trim())
  }
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url))
    const pluginRoot = pluginRootOverride
      ? path.resolve(pluginRootOverride)
      : path.resolve(thisDir, '..')
    const pluginsDir = path.dirname(pluginRoot)
    if (path.basename(pluginsDir).toLowerCase() === 'plugins') {
      const workspaceBrainstorms = path.resolve(pluginRoot, '..', '..', 'brainstorms')
      if (existsSync(workspaceBrainstorms)) {
        return workspaceBrainstorms
      }
    }
  } catch {
    // Fall back to default portable path below
  }
  return path.join(os.homedir(), '.orca', 'branch-map', 'brainstorms')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isWindowsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

export function assertValidSlug(slug: string): string {
  if (!isValidSlug(slug)) {
    throw new StoreError(
      'invalid_slug',
      `Invalid board slug "${String(slug)}". Slugs must match ^[a-z0-9][a-z0-9-]{0,63}$.`
    )
  }
  return slug
}

/** Ensures a path resolves strictly as a direct child of rootDir. */
export function resolveSafeChildPath(rootDir: string, fileName: string): string {
  if (
    !fileName ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0') ||
    fileName === '.' ||
    fileName === '..'
  ) {
    throw new StoreError('path_escape', `Unsafe file name "${fileName}".`)
  }
  const resolvedRoot = path.resolve(rootDir)
  const target = path.resolve(resolvedRoot, fileName)
  const rel = path.relative(resolvedRoot, target)
  if (
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    rel.includes(path.sep) ||
    path.dirname(target) !== resolvedRoot
  ) {
    throw new StoreError('path_escape', `Resolved path "${target}" escapes store directory.`)
  }
  return target
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<import('node:fs').Stats | null> {
  try {
    const stat = await fs.lstat(targetPath)
    if (stat.isSymbolicLink()) {
      throw new StoreError('symlink_rejected', `Refusing to access symlink: ${path.basename(targetPath)}`)
    }
    return stat
  } catch (err) {
    if (err instanceof StoreError) throw err
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    throw new StoreError('io_error', `Unable to inspect ${path.basename(targetPath)}: ${String(err)}`)
  }
}

async function ensureStoreDir(rootDir: string): Promise<string> {
  const resolvedRoot = path.resolve(rootDir)
  const existing = await assertNotSymlinkIfExists(resolvedRoot)
  if (!existing) {
    await fs.mkdir(resolvedRoot, { recursive: true })
  } else if (!existing.isDirectory()) {
    throw new StoreError('io_error', `Store path is not a directory: ${resolvedRoot}`)
  }
  // Re-verify after creation
  await assertNotSymlinkIfExists(resolvedRoot)
  return resolvedRoot
}

async function atomicWriteUtf8(rootDir: string, fileName: string, content: string): Promise<void> {
  const byteLen = Buffer.byteLength(content, 'utf8')
  if (byteLen > MAX_BOARD_BYTES) {
    throw new StoreError(
      'too_large',
      `Serialized payload (${byteLen} bytes) exceeds maximum limit (${MAX_BOARD_BYTES} bytes).`
    )
  }

  const resolvedRoot = await ensureStoreDir(rootDir)
  const targetPath = resolveSafeChildPath(resolvedRoot, fileName)

  // Reject overwriting a symlink at destination
  await assertNotSymlinkIfExists(targetPath)

  const suffix = randomBytes(6).toString('hex')
  const tmpName = `.tmp-${process.pid}-${Date.now()}-${suffix}`
  const tmpPath = resolveSafeChildPath(resolvedRoot, tmpName)

  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(tmpPath, 'wx', 0o600)
    await fh.writeFile(content, 'utf8')
    await fh.sync()
    await fh.close()
    fh = null

    let lastErr: unknown
    for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt++) {
      try {
        await fs.rename(tmpPath, targetPath)
        return
      } catch (err) {
        lastErr = err
        if (attempt < RENAME_MAX_RETRIES && isWindowsLockError(err)) {
          await sleep(RENAME_RETRY_DELAY_MS)
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (err) {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      await fs.unlink(tmpPath)
    } catch {
      // ignore temp cleanup error
    }
    if (err instanceof StoreError) throw err
    throw new StoreError(
      'io_error',
      `Failed atomic write for ${fileName}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

export interface BoardFileStat {
  slug: string
  mtimeMs: number
  size: number
}

export class BrainstormStore {
  readonly rootDir: string

  constructor(rootDir = getDefaultBrainstormsDir()) {
    this.rootDir = path.resolve(rootDir)
  }

  getBoardPath(slug: string): string {
    assertValidSlug(slug)
    return resolveSafeChildPath(this.rootDir, `${slug}${BOARD_EXT}`)
  }

  async ensureReady(): Promise<void> {
    await ensureStoreDir(this.rootDir)
  }

  async readBoard(slug: string): Promise<BoardDocument> {
    assertValidSlug(slug)
    await ensureStoreDir(this.rootDir)
    const filePath = this.getBoardPath(slug)
    const stat = await assertNotSymlinkIfExists(filePath)
    if (!stat) {
      throw new StoreError('not_found', `Board "${slug}" does not exist.`)
    }
    if (!stat.isFile()) {
      throw new StoreError('invalid_board', `Board path "${slug}" is not a regular file.`)
    }
    if (stat.size > MAX_BOARD_BYTES) {
      throw new StoreError(
        'too_large',
        `Board "${slug}" (${stat.size} bytes) exceeds maximum file size (${MAX_BOARD_BYTES} bytes).`
      )
    }

    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = parseBoardJson(raw)
    if (!parsed.ok) {
      throw new StoreError(
        'invalid_board',
        `Board "${slug}" failed validation: ${parsed.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`
      )
    }
    if (parsed.value.id !== slug) {
      throw new StoreError(
        'invalid_board',
        `Board file "${slug}${BOARD_EXT}" declares mismatched id "${parsed.value.id}".`
      )
    }
    return parsed.value
  }

  async writeBoard(board: BoardDocument): Promise<BoardDocument> {
    const validated = validateBoard(board)
    if (!validated.ok) {
      throw new StoreError(
        'invalid_board',
        `Board failed validation: ${validated.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`
      )
    }
    const slug = assertValidSlug(validated.value.id)
    const serialized = JSON.stringify(validated.value, null, 2) + '\n'
    await atomicWriteUtf8(this.rootDir, `${slug}${BOARD_EXT}`, serialized)
    return validated.value
  }

  async createBoard(options: {
    slug?: string
    title: string
    rootSummary?: string
    mode?: BoardMode
    template?: StarterTemplateId
    setActive?: boolean
    now?: string
  }): Promise<BoardDocument> {
    await ensureStoreDir(this.rootDir)
    const slug = assertValidSlug(options.slug ?? slugifyTitle(options.title))
    const filePath = this.getBoardPath(slug)
    const existing = await assertNotSymlinkIfExists(filePath)
    if (existing) {
      throw new StoreError('already_exists', `Board "${slug}" already exists.`)
    }

    const doc = createBoardDocument({
      id: slug,
      title: options.title.trim(),
      rootSummary: options.rootSummary,
      mode: options.mode,
      template: options.template,
      now: options.now
    })
    const saved = await this.writeBoard(doc)
    if (options.setActive !== false) {
      await this.setActiveSlug(slug)
    }
    return saved
  }

  async deleteBoard(slug: string): Promise<void> {
    assertValidSlug(slug)
    await ensureStoreDir(this.rootDir)
    const filePath = this.getBoardPath(slug)
    const stat = await assertNotSymlinkIfExists(filePath)
    if (!stat) {
      throw new StoreError('not_found', `Board "${slug}" does not exist.`)
    }
    await fs.unlink(filePath)
    const active = await this.getActiveSlug()
    if (active === slug) {
      const remaining = await this.listBoards()
      if (remaining.length > 0) {
        await this.setActiveSlug(remaining[0].id)
      } else {
        await this.clearActiveSlug()
      }
    }
  }

  async applyBoardOps(
    slug: string,
    ops: readonly BoardOp[],
    options?: { expectedRevision?: number; now?: string }
  ): Promise<ApplyResult> {
    const current = await this.readBoard(slug)
    const result = applyOps(current, ops, options)
    if (!result.ok) {
      return result
    }
    const saved = await this.writeBoard(result.board)
    return {
      ok: true,
      board: saved,
      changedNodeIds: result.changedNodeIds,
      changedModelIds: result.changedModelIds
    }
  }

  async listBoards(): Promise<BoardSummary[]> {
    await ensureStoreDir(this.rootDir)
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true })
    const summaries: BoardSummary[] = []

    for (const entry of entries) {
      if (!entry.name.endsWith(BOARD_EXT)) continue
      if (entry.isSymbolicLink()) continue
      const slug = entry.name.slice(0, -BOARD_EXT.length)
      if (!isValidSlug(slug)) continue
      try {
        const board = await this.readBoard(slug)
        summaries.push(summarizeBoard(board))
      } catch {
        // Skip unreadable or invalid files when listing
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    return summaries
  }

  async getActiveSlug(): Promise<string | null> {
    await ensureStoreDir(this.rootDir)
    const activePath = resolveSafeChildPath(this.rootDir, ACTIVE_FILE)
    const stat = await assertNotSymlinkIfExists(activePath)
    if (!stat || !stat.isFile() || stat.size > 128) return null
    const raw = (await fs.readFile(activePath, 'utf8')).trim()
    if (!isValidSlug(raw)) return null
    const boardStat = await assertNotSymlinkIfExists(this.getBoardPath(raw))
    return boardStat ? raw : null
  }

  async setActiveSlug(slug: string): Promise<string> {
    assertValidSlug(slug)
    await ensureStoreDir(this.rootDir)
    const stat = await assertNotSymlinkIfExists(this.getBoardPath(slug))
    if (!stat) {
      throw new StoreError('not_found', `Cannot set active board: "${slug}" does not exist.`)
    }
    await atomicWriteUtf8(this.rootDir, ACTIVE_FILE, `${slug}\n`)
    return slug
  }

  async clearActiveSlug(): Promise<void> {
    await ensureStoreDir(this.rootDir)
    const activePath = resolveSafeChildPath(this.rootDir, ACTIVE_FILE)
    const stat = await assertNotSymlinkIfExists(activePath)
    if (stat) {
      await fs.unlink(activePath)
    }
  }

  /** Lightweight stat snapshot for fallback sync polling while panels are open/visible. */
  async getDirectoryFingerprint(): Promise<{ active: string | null; files: BoardFileStat[] }> {
    await ensureStoreDir(this.rootDir)
    const entries = await fs.readdir(this.rootDir, { withFileTypes: true })
    const files: BoardFileStat[] = []
    for (const entry of entries) {
      if (!entry.name.endsWith(BOARD_EXT) || entry.isSymbolicLink()) continue
      const slug = entry.name.slice(0, -BOARD_EXT.length)
      if (!isValidSlug(slug)) continue
      try {
        const st = await fs.lstat(resolveSafeChildPath(this.rootDir, entry.name))
        if (!st.isSymbolicLink() && st.isFile()) {
          files.push({ slug, mtimeMs: st.mtimeMs, size: st.size })
        }
      } catch {
        // ignore transient file races
      }
    }
    files.sort((a, b) => a.slug.localeCompare(b.slug))
    const active = await this.getActiveSlug()
    return { active, files }
  }
}
