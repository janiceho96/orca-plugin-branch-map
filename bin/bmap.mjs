#!/usr/bin/env node
// Zero-dependency Node ESM CLI helper for Branch Map.
// Shares src/schema.ts, src/ops.ts, src/tla.ts, and src/store.ts directly on Node 22+.
// Accepts JSON via --stdin or --file <path> so PowerShell quoting/newlines never break bot updates.

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MAX_BOARD_BYTES, safeJsonParse } from '../src/schema.ts'
import { BrainstormStore, StoreError, getDefaultBrainstormsDir } from '../src/store.ts'
import { compileToTla, exploreModel } from '../src/tla.ts'

async function readStreamText(stream) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    total += buf.length
    if (total > MAX_BOARD_BYTES) {
      throw new StoreError('too_large', `Input stream exceeds maximum size (${MAX_BOARD_BYTES} bytes).`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJsonPayload(flags, io) {
  let rawText
  if (flags.file) {
    const filePath = path.resolve(flags.file)
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink()) {
      throw new StoreError('symlink_rejected', `Refusing to read symlink input file: ${flags.file}`)
    }
    if (stat.size > MAX_BOARD_BYTES) {
      throw new StoreError('too_large', `Input file exceeds maximum size (${MAX_BOARD_BYTES} bytes).`)
    }
    rawText = await fs.readFile(filePath, 'utf8')
  } else if (flags.stdin) {
    rawText = io.stdinText !== undefined ? io.stdinText : await readStreamText(process.stdin)
  } else {
    throw new StoreError('invalid_board', 'Provide JSON input via --stdin or --file <path>.')
  }

  const parsed = safeJsonParse(rawText, MAX_BOARD_BYTES)
  if (!parsed.ok) {
    throw new StoreError(
      'invalid_board',
      parsed.issues.map((i) => `${i.path}: ${i.message}`).join('; ')
    )
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new StoreError('invalid_board', 'JSON input must be an object.')
  }
  return parsed.value
}

function parseArgs(argv) {
  const positional = []
  const flags = {
    stdin: false,
    file: null,
    dir: null,
    rawTla: false,
    rawCfg: false,
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--stdin') {
      flags.stdin = true
    } else if (arg === '--file') {
      flags.file = argv[++i] ?? null
    } else if (arg === '--dir') {
      flags.dir = argv[++i] ?? null
    } else if (arg === '--raw-tla') {
      flags.rawTla = true
    } else if (arg === '--raw-cfg') {
      flags.rawCfg = true
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

const USAGE = [
  'Usage: node bin/bmap.mjs <command> [args] [options]',
  '',
  'Commands:',
  '  list                         List all boards and the active board slug',
  '  active [slug]                Get or set the active board slug',
  '  create --stdin|--file <p>    Create a board from JSON { title, slug?, rootSummary?, mode?, template? }',
  '  show [slug]                  Print a board document (defaults to active board)',
  '  apply [slug] --stdin|--file  Apply atomic ops from JSON { slug?, expectedRevision?, ops: [...] }',
  '  check-tla [slug] [modelId]   Run linter + bounded BFS TLA+ state explorer',
  '  export-tla [slug] [modelId]  Compile TLA+ model to .tla and .cfg',
  '',
  'Options:',
  '  --stdin                      Read JSON payload from stdin',
  '  --file <path>                Read JSON payload from a UTF-8 file',
  '  --dir <path>                 Override brainstorms directory (or set ORCA_BRANCH_MAP_DIR)',
  '  --raw-tla | --raw-cfg        Print raw .tla or .cfg text for export-tla'
].join('\n')

/**
 * Executes the CLI command and returns { exitCode, stdout, stderr }.
 * Exported for in-process automated testing without spawning subprocesses.
 */
export async function runCli(argv, io = {}) {
  const out = []
  const errOut = []
  const writeOut = (text) => out.push(text)
  const writeErr = (text) => errOut.push(text)

  const { positional, flags } = parseArgs(argv)
  const cmd = positional[0]

  if (!cmd || flags.help || cmd === 'help') {
    writeOut(USAGE)
    return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
  }

  const rootDir = flags.dir ? path.resolve(flags.dir) : (io.rootDir ?? getDefaultBrainstormsDir())
  const store = new BrainstormStore(rootDir)

  const resolveSlug = async (explicit) => {
    if (explicit) return explicit
    const active = await store.getActiveSlug()
    if (!active) {
      throw new StoreError('not_found', 'No active board set. Pass a board slug or create a board first.')
    }
    return active
  }

  try {
    switch (cmd) {
      case 'list': {
        const boards = await store.listBoards()
        const activeSlug = await store.getActiveSlug()
        writeOut(JSON.stringify({ boards, activeSlug }, null, 2))
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'active': {
        const slugArg = positional[1]
        if (slugArg) {
          const activeSlug = await store.setActiveSlug(slugArg)
          writeOut(JSON.stringify({ activeSlug }, null, 2))
        } else {
          const activeSlug = await store.getActiveSlug()
          writeOut(JSON.stringify({ activeSlug }, null, 2))
        }
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'create': {
        const payload = await readJsonPayload(flags, io)
        if (typeof payload.title !== 'string' || payload.title.trim().length === 0) {
          throw new StoreError('invalid_board', 'create payload requires a non-empty "title" string.')
        }
        const board = await store.createBoard({
          title: payload.title,
          slug: typeof payload.slug === 'string' ? payload.slug : undefined,
          rootSummary: typeof payload.rootSummary === 'string' ? payload.rootSummary : undefined,
          mode: payload.mode === 'tla' ? 'tla' : 'mindmap',
          template:
            payload.template === 'retry-queue' || payload.template === 'worker-lock'
              ? payload.template
              : 'blank',
          setActive: payload.setActive !== false
        })
        writeOut(JSON.stringify({ ok: true, board }, null, 2))
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'show': {
        const slug = await resolveSlug(positional[1])
        const board = await store.readBoard(slug)
        writeOut(JSON.stringify(board, null, 2))
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'apply': {
        const payload = await readJsonPayload(flags, io)
        const slug = await resolveSlug(
          positional[1] ?? (typeof payload.slug === 'string' ? payload.slug : undefined)
        )
        const ops = Array.isArray(payload.ops)
          ? payload.ops
          : payload.op
            ? [payload]
            : null
        if (!ops) {
          throw new StoreError('invalid_board', 'apply payload must contain an "ops" array.')
        }
        const expectedRevision =
          typeof payload.expectedRevision === 'number' ? payload.expectedRevision : undefined

        const result = await store.applyBoardOps(slug, ops, { expectedRevision })
        if (!result.ok) {
          writeErr(
            JSON.stringify(
              {
                ok: false,
                code: result.code,
                message: result.message,
                currentRevision: result.currentRevision,
                issues: result.issues
              },
              null,
              2
            )
          )
          return { exitCode: result.code === 'conflict' ? 2 : 1, stdout: '', stderr: errOut.join('\n') + '\n' }
        }
        writeOut(
          JSON.stringify(
            {
              ok: true,
              board: result.board,
              changedNodeIds: result.changedNodeIds,
              changedModelIds: result.changedModelIds
            },
            null,
            2
          )
        )
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'check-tla': {
        const slug = await resolveSlug(positional[1])
        const board = await store.readBoard(slug)
        const modelId = positional[2] ?? board.tlaModels[0]?.id
        if (!modelId) {
          throw new StoreError('not_found', `Board "${slug}" has no TLA+ models yet.`)
        }
        const model = board.tlaModels.find((m) => m.id === modelId)
        if (!model) {
          throw new StoreError('not_found', `TLA+ model "${modelId}" not found on board "${slug}".`)
        }
        const report = exploreModel(model)
        writeOut(JSON.stringify(report, null, 2))
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      case 'export-tla': {
        const slug = await resolveSlug(positional[1])
        const board = await store.readBoard(slug)
        const modelId = positional[2] ?? board.tlaModels[0]?.id
        if (!modelId) {
          throw new StoreError('not_found', `Board "${slug}" has no TLA+ models yet.`)
        }
        const model = board.tlaModels.find((m) => m.id === modelId)
        if (!model) {
          throw new StoreError('not_found', `TLA+ model "${modelId}" not found on board "${slug}".`)
        }
        const bundle = compileToTla(model)
        if (flags.rawTla) {
          writeOut(bundle.tla.trimEnd())
        } else if (flags.rawCfg) {
          writeOut(bundle.cfg.trimEnd())
        } else {
          writeOut(JSON.stringify(bundle, null, 2))
        }
        return { exitCode: 0, stdout: out.join('\n') + '\n', stderr: '' }
      }

      default: {
        writeErr(JSON.stringify({ ok: false, code: 'unknown_command', message: `Unknown command "${cmd}".` }))
        return { exitCode: 1, stdout: '', stderr: errOut.join('\n') + '\n' }
      }
    }
  } catch (err) {
    const code = err instanceof StoreError ? err.code : 'error'
    const message = err instanceof Error ? err.message : String(err)
    writeErr(JSON.stringify({ ok: false, code, message }, null, 2))
    return { exitCode: 1, stdout: '', stderr: errOut.join('\n') + '\n' }
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  const result = await runCli(process.argv.slice(2))
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}
