// Pure unified data model, limits, templates, and strict validator for Branch Map (.bmap.json).
// Zero Node or DOM dependencies.

export const SCHEMA_VERSION = 1 as const
export const MAX_NODES = 500
export const MAX_LINKS = 500
export const MAX_TLA_MODELS = 20
export const MAX_TLA_VARIABLES = 32
export const MAX_TLA_ACTIONS = 64
export const MAX_TLA_FORMULAS = 64
export const DEFAULT_TLA_STATES = 200
export const MAX_TLA_STATES = 500
export const MAX_BOARD_BYTES = 512 * 1024
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
export const TLA_IDENT_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

export const NODE_KINDS = [
  'root',
  'idea',
  'question',
  'decision',
  'pro',
  'con',
  'parked'
] as const

export type NodeKind = (typeof NODE_KINDS)[number]
export type NodeSource = 'user' | 'bot'
export type BoardMode = 'mindmap' | 'tla'
export type TlaScalar = number | boolean | string

export interface MindMapNode {
  id: string
  parentId: string | null
  label: string
  summary: string
  kind: NodeKind
  source: NodeSource
  createdAt: string
  updatedAt: string
}

export interface CrossLink {
  id: string
  fromId: string
  toId: string
  label: string
}

export interface TlaVariable {
  name: string
  initial: TlaScalar
  allowedValues?: TlaScalar[]
}

export interface TlaAction {
  id: string
  name: string
  guard: string
  updates: Record<string, string>
  sourceNodeId?: string
}

export interface TlaFormula {
  id: string
  name: string
  expr: string
}

export interface TlaModel {
  id: string
  name: string
  moduleName: string
  sourceNodeId?: string
  variables: TlaVariable[]
  actions: TlaAction[]
  invariants: TlaFormula[]
  goals: TlaFormula[]
  terminalExpr?: string
  maxStates: number
}

export interface BoardDocument {
  version: 1
  id: string
  title: string
  revision: number
  mode: BoardMode
  nodes: MindMapNode[]
  links: CrossLink[]
  tlaModels: TlaModel[]
  updatedAt: string
}

export interface BoardSummary {
  id: string
  title: string
  revision: number
  mode: BoardMode
  nodeCount: number
  tlaModelCount: number
  updatedAt: string
}

export interface ValidationIssue {
  path: string
  message: string
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: ValidationIssue[] }

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_NODE_KINDS = new Set<string>(NODE_KINDS)
const VALID_MODES = new Set<string>(['mindmap', 'tla'])
const VALID_SOURCES = new Set<string>(['user', 'bot'])

/** Pure UTF-8 byte length calculation without Node Buffer or TextEncoder assumptions. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair => 4 UTF-8 bytes
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isValidSlug(slug: string): boolean {
  return typeof slug === 'string' && SLUG_PATTERN.test(slug)
}

export function slugifyTitle(title: string): string {
  const cleaned = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned.length > 0 && SLUG_PATTERN.test(cleaned) ? cleaned : 'board'
}

export function toTlaModuleName(name: string): string {
  const tokens = name
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const camel = tokens
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
  const candidate = camel.replace(/[^A-Za-z0-9_]/g, '').slice(0, 48)
  if (candidate.length === 0) return 'BranchModel'
  return /^[A-Za-z]/.test(candidate) ? candidate : `M_${candidate}`
}

/** Recursively detects prototype-pollution keys anywhere inside an object graph. */
export function findForbiddenKeys(
  value: unknown,
  path = '$',
  out: ValidationIssue[] = [],
  depth = 0
): ValidationIssue[] {
  if (depth > 32) {
    out.push({ path, message: 'Object nesting depth exceeded safety limit (32).' })
    return out
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      findForbiddenKeys(value[i], `${path}[${i}]`, out, depth + 1)
    }
    return out
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        out.push({ path: `${path}.${key}`, message: `Forbidden property key "${key}".` })
      } else {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor && 'value' in descriptor) {
          findForbiddenKeys(descriptor.value, `${path}.${key}`, out, depth + 1)
        }
      }
    }
  }
  return out
}

/** Safely parses JSON text while rejecting forbidden prototype-pollution keys and oversize payloads. */
export function safeJsonParse(rawText: string, maxBytes = MAX_BOARD_BYTES): ValidationResult<unknown> {
  if (typeof rawText !== 'string') {
    return { ok: false, issues: [{ path: '$', message: 'JSON input must be a string.' }] }
  }
  if (utf8ByteLength(rawText) > maxBytes) {
    return {
      ok: false,
      issues: [{ path: '$', message: `Payload exceeds maximum size of ${maxBytes} bytes.` }]
    }
  }
  const forbiddenFound: ValidationIssue[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) {
        forbiddenFound.push({
          path: key,
          message: `Forbidden property key "${key}" rejected during JSON parsing.`
        })
        return undefined
      }
      return value
    })
  } catch (err) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        }
      ]
    }
  }
  if (forbiddenFound.length > 0) {
    return { ok: false, issues: forbiddenFound }
  }
  return { ok: true, value: parsed }
}

function isTlaScalar(value: unknown): value is TlaScalar {
  if (typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return false
}

function asNonEmptyString(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  maxLength = 256
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push({ path, message: 'Must be a non-empty string.' })
    return ''
  }
  if (value.length > maxLength) {
    issues.push({ path, message: `Exceeds maximum length (${maxLength}).` })
    return value.slice(0, maxLength)
  }
  return value
}

function asString(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  maxLength = 4096
): string {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'Must be a string.' })
    return ''
  }
  if (value.length > maxLength) {
    issues.push({ path, message: `Exceeds maximum length (${maxLength}).` })
    return value.slice(0, maxLength)
  }
  return value
}

export function validateTlaModel(raw: unknown, path = 'tlaModel'): ValidationResult<TlaModel> {
  const issues: ValidationIssue[] = []
  const forbidden = findForbiddenKeys(raw, path)
  if (forbidden.length > 0) {
    return { ok: false, issues: forbidden }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path, message: 'TLA+ model must be an object.' }] }
  }

  const id = asNonEmptyString(raw.id, `${path}.id`, issues, 128)
  const name = asNonEmptyString(raw.name, `${path}.name`, issues, 160)
  const moduleName = asNonEmptyString(raw.moduleName, `${path}.moduleName`, issues, 64)
  if (moduleName && !TLA_IDENT_PATTERN.test(moduleName)) {
    issues.push({
      path: `${path}.moduleName`,
      message: 'Module name must be a valid TLA+ identifier (letters, digits, underscores, starting with a letter).'
    })
  }

  let sourceNodeId: string | undefined
  if (raw.sourceNodeId !== undefined) {
    sourceNodeId = asNonEmptyString(raw.sourceNodeId, `${path}.sourceNodeId`, issues, 128)
  }

  let terminalExpr: string | undefined
  if (raw.terminalExpr !== undefined && raw.terminalExpr !== '') {
    terminalExpr = asString(raw.terminalExpr, `${path}.terminalExpr`, issues, 1024)
  }

  let maxStates = DEFAULT_TLA_STATES
  if (raw.maxStates !== undefined) {
    if (
      typeof raw.maxStates !== 'number' ||
      !Number.isInteger(raw.maxStates) ||
      raw.maxStates < 1 ||
      raw.maxStates > MAX_TLA_STATES
    ) {
      issues.push({
        path: `${path}.maxStates`,
        message: `maxStates must be an integer between 1 and ${MAX_TLA_STATES}.`
      })
    } else {
      maxStates = raw.maxStates
    }
  }

  const variables: TlaVariable[] = []
  if (!Array.isArray(raw.variables)) {
    issues.push({ path: `${path}.variables`, message: 'variables must be an array.' })
  } else {
    if (raw.variables.length > MAX_TLA_VARIABLES) {
      issues.push({
        path: `${path}.variables`,
        message: `At most ${MAX_TLA_VARIABLES} variables are allowed per model.`
      })
    }
    const seenVar = new Set<string>()
    for (let i = 0; i < raw.variables.length; i++) {
      const v = raw.variables[i]
      const vp = `${path}.variables[${i}]`
      if (!isPlainObject(v)) {
        issues.push({ path: vp, message: 'Variable must be an object.' })
        continue
      }
      const vName = asNonEmptyString(v.name, `${vp}.name`, issues, 64)
      if (vName && !TLA_IDENT_PATTERN.test(vName)) {
        issues.push({ path: `${vp}.name`, message: `Invalid TLA+ variable identifier "${vName}".` })
      }
      if (vName && seenVar.has(vName)) {
        issues.push({ path: `${vp}.name`, message: `Duplicate variable "${vName}".` })
      }
      seenVar.add(vName)
      if (!isTlaScalar(v.initial)) {
        issues.push({
          path: `${vp}.initial`,
          message: 'Variable initial value must be a finite number, boolean, or string.'
        })
        continue
      }
      let allowedValues: TlaScalar[] | undefined
      if (v.allowedValues !== undefined) {
        if (!Array.isArray(v.allowedValues)) {
          issues.push({ path: `${vp}.allowedValues`, message: 'allowedValues must be an array.' })
        } else {
          allowedValues = []
          for (let j = 0; j < v.allowedValues.length; j++) {
            const item = v.allowedValues[j]
            if (!isTlaScalar(item)) {
              issues.push({
                path: `${vp}.allowedValues[${j}]`,
                message: 'allowedValues items must be finite numbers, booleans, or strings.'
              })
            } else {
              allowedValues.push(item)
            }
          }
        }
      }
      const variable: TlaVariable = { name: vName, initial: v.initial }
      if (allowedValues !== undefined) variable.allowedValues = allowedValues
      variables.push(variable)
    }
  }

  const actions: TlaAction[] = []
  if (!Array.isArray(raw.actions)) {
    issues.push({ path: `${path}.actions`, message: 'actions must be an array.' })
  } else {
    if (raw.actions.length > MAX_TLA_ACTIONS) {
      issues.push({
        path: `${path}.actions`,
        message: `At most ${MAX_TLA_ACTIONS} actions are allowed per model.`
      })
    }
    const seenActionIds = new Set<string>()
    for (let i = 0; i < raw.actions.length; i++) {
      const a = raw.actions[i]
      const ap = `${path}.actions[${i}]`
      if (!isPlainObject(a)) {
        issues.push({ path: ap, message: 'Action must be an object.' })
        continue
      }
      const aId = asNonEmptyString(a.id, `${ap}.id`, issues, 128)
      if (aId && seenActionIds.has(aId)) {
        issues.push({ path: `${ap}.id`, message: `Duplicate action id "${aId}".` })
      }
      seenActionIds.add(aId)
      const aName = asNonEmptyString(a.name, `${ap}.name`, issues, 128)
      const guard = asString(a.guard ?? 'TRUE', `${ap}.guard`, issues, 1024)
      const updates: Record<string, string> = {}
      if (!isPlainObject(a.updates)) {
        issues.push({ path: `${ap}.updates`, message: 'updates must be an object map of variable -> expression.' })
      } else {
        for (const [k, expr] of Object.entries(a.updates)) {
          if (FORBIDDEN_KEYS.has(k)) {
            issues.push({ path: `${ap}.updates.${k}`, message: `Forbidden key "${k}".` })
            continue
          }
          updates[k] = asString(expr, `${ap}.updates.${k}`, issues, 1024)
        }
      }
      const action: TlaAction = { id: aId, name: aName, guard, updates }
      if (a.sourceNodeId !== undefined) {
        action.sourceNodeId = asNonEmptyString(a.sourceNodeId, `${ap}.sourceNodeId`, issues, 128)
      }
      actions.push(action)
    }
  }

  const parseFormulas = (arr: unknown, field: 'invariants' | 'goals'): TlaFormula[] => {
    const list: TlaFormula[] = []
    if (!Array.isArray(arr)) {
      issues.push({ path: `${path}.${field}`, message: `${field} must be an array.` })
      return list
    }
    if (arr.length > MAX_TLA_FORMULAS) {
      issues.push({
        path: `${path}.${field}`,
        message: `At most ${MAX_TLA_FORMULAS} ${field} are allowed per model.`
      })
    }
    const seen = new Set<string>()
    for (let i = 0; i < arr.length; i++) {
      const f = arr[i]
      const fp = `${path}.${field}[${i}]`
      if (!isPlainObject(f)) {
        issues.push({ path: fp, message: 'Formula entry must be an object.' })
        continue
      }
      const fId = asNonEmptyString(f.id, `${fp}.id`, issues, 128)
      if (fId && seen.has(fId)) {
        issues.push({ path: `${fp}.id`, message: `Duplicate ${field} id "${fId}".` })
      }
      seen.add(fId)
      const fName = asNonEmptyString(f.name, `${fp}.name`, issues, 128)
      const fExpr = asNonEmptyString(f.expr, `${fp}.expr`, issues, 1024)
      list.push({ id: fId, name: fName, expr: fExpr })
    }
    return list
  }

  const invariants = parseFormulas(raw.invariants, 'invariants')
  const goals = parseFormulas(raw.goals, 'goals')

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const model: TlaModel = {
    id,
    name,
    moduleName,
    variables,
    actions,
    invariants,
    goals,
    maxStates
  }
  if (sourceNodeId !== undefined) model.sourceNodeId = sourceNodeId
  if (terminalExpr !== undefined) model.terminalExpr = terminalExpr
  return { ok: true, value: model }
}

/** Strict domain validator for .bmap.json documents. Strips view state and rejects unsafe payloads. */
export function validateBoard(raw: unknown): ValidationResult<BoardDocument> {
  const issues: ValidationIssue[] = []
  const forbidden = findForbiddenKeys(raw, '$')
  if (forbidden.length > 0) {
    return { ok: false, issues: forbidden }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: '$', message: 'Board document must be a JSON object.' }] }
  }

  if (raw.version !== SCHEMA_VERSION) {
    issues.push({ path: 'version', message: `Unsupported schema version; expected ${SCHEMA_VERSION}.` })
  }
  const id = asNonEmptyString(raw.id, 'id', issues, 64)
  if (id && !isValidSlug(id)) {
    issues.push({ path: 'id', message: `Invalid board slug "${id}". Must match ${SLUG_PATTERN.source}.` })
  }
  const title = asNonEmptyString(raw.title, 'title', issues, 200)

  let revision = 0
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    issues.push({ path: 'revision', message: 'revision must be a non-negative integer.' })
  } else {
    revision = raw.revision
  }

  let mode: BoardMode = 'mindmap'
  if (typeof raw.mode !== 'string' || !VALID_MODES.has(raw.mode)) {
    issues.push({ path: 'mode', message: 'mode must be "mindmap" or "tla".' })
  } else {
    mode = raw.mode as BoardMode
  }

  const updatedAt = asNonEmptyString(raw.updatedAt, 'updatedAt', issues, 64)

  const nodes: MindMapNode[] = []
  const nodeIds = new Set<string>()
  if (!Array.isArray(raw.nodes)) {
    issues.push({ path: 'nodes', message: 'nodes must be an array.' })
  } else {
    if (raw.nodes.length === 0) {
      issues.push({ path: 'nodes', message: 'Board must contain at least one root node.' })
    }
    if (raw.nodes.length > MAX_NODES) {
      issues.push({ path: 'nodes', message: `Board exceeds maximum node cap (${MAX_NODES}).` })
    }
    for (let i = 0; i < raw.nodes.length; i++) {
      const n = raw.nodes[i]
      const np = `nodes[${i}]`
      if (!isPlainObject(n)) {
        issues.push({ path: np, message: 'Node must be an object.' })
        continue
      }
      const nId = asNonEmptyString(n.id, `${np}.id`, issues, 128)
      if (nId && nodeIds.has(nId)) {
        issues.push({ path: `${np}.id`, message: `Duplicate node id "${nId}".` })
      }
      nodeIds.add(nId)

      let parentId: string | null = null
      if (n.parentId === null) {
        parentId = null
      } else if (typeof n.parentId === 'string' && n.parentId.trim().length > 0) {
        parentId = n.parentId
      } else {
        issues.push({ path: `${np}.parentId`, message: 'parentId must be null or a non-empty string.' })
      }

      const label = asNonEmptyString(n.label, `${np}.label`, issues, 240)
      const summary = asString(n.summary ?? '', `${np}.summary`, issues, 4096)

      let kind: NodeKind = 'idea'
      if (typeof n.kind !== 'string' || !VALID_NODE_KINDS.has(n.kind)) {
        issues.push({ path: `${np}.kind`, message: `Invalid node kind "${String(n.kind)}".` })
      } else {
        kind = n.kind as NodeKind
      }

      let source: NodeSource = 'user'
      if (typeof n.source !== 'string' || !VALID_SOURCES.has(n.source)) {
        issues.push({ path: `${np}.source`, message: 'source must be "user" or "bot".' })
      } else {
        source = n.source as NodeSource
      }

      const createdAt = asNonEmptyString(n.createdAt, `${np}.createdAt`, issues, 64)
      const nodeUpdatedAt = asNonEmptyString(n.updatedAt, `${np}.updatedAt`, issues, 64)

      nodes.push({
        id: nId,
        parentId,
        label,
        summary,
        kind,
        source,
        createdAt,
        updatedAt: nodeUpdatedAt
      })
    }
  }

  // Validate parent references and acyclicity
  if (nodes.length > 0) {
    const byId = new Map<string, MindMapNode>()
    for (const node of nodes) byId.set(node.id, node)
    let rootCount = 0
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (node.parentId === null) {
        rootCount += 1
      } else if (!byId.has(node.parentId)) {
        issues.push({
          path: `nodes[${i}].parentId`,
          message: `Parent node "${node.parentId}" does not exist.`
        })
      } else if (node.parentId === node.id) {
        issues.push({
          path: `nodes[${i}].parentId`,
          message: `Node "${node.id}" cannot be its own parent.`
        })
      }
    }
    if (rootCount === 0) {
      issues.push({ path: 'nodes', message: 'Board must have at least one root node (parentId: null).' })
    }
    // Cycle detection
    const visitState = new Map<string, 1 | 2>()
    for (const node of nodes) {
      if (visitState.has(node.id)) continue
      const trail = new Set<string>()
      let cur: MindMapNode | undefined = node
      while (cur && cur.parentId !== null) {
        if (trail.has(cur.id)) {
          issues.push({ path: 'nodes', message: `Cycle detected in node parent chain at "${cur.id}".` })
          break
        }
        if (visitState.get(cur.id) === 2) break
        trail.add(cur.id)
        cur = byId.get(cur.parentId)
      }
      for (const idInTrail of trail) visitState.set(idInTrail, 2)
    }
  }

  const links: CrossLink[] = []
  if (!Array.isArray(raw.links)) {
    issues.push({ path: 'links', message: 'links must be an array.' })
  } else {
    if (raw.links.length > MAX_LINKS) {
      issues.push({ path: 'links', message: `Board exceeds maximum cross-link cap (${MAX_LINKS}).` })
    }
    const seenLinks = new Set<string>()
    for (let i = 0; i < raw.links.length; i++) {
      const l = raw.links[i]
      const lp = `links[${i}]`
      if (!isPlainObject(l)) {
        issues.push({ path: lp, message: 'Link must be an object.' })
        continue
      }
      const lId = asNonEmptyString(l.id, `${lp}.id`, issues, 128)
      if (lId && seenLinks.has(lId)) {
        issues.push({ path: `${lp}.id`, message: `Duplicate link id "${lId}".` })
      }
      seenLinks.add(lId)
      const fromId = asNonEmptyString(l.fromId, `${lp}.fromId`, issues, 128)
      const toId = asNonEmptyString(l.toId, `${lp}.toId`, issues, 128)
      const label = asString(l.label ?? '', `${lp}.label`, issues, 160)
      if (fromId && !nodeIds.has(fromId)) {
        issues.push({ path: `${lp}.fromId`, message: `Link source node "${fromId}" does not exist.` })
      }
      if (toId && !nodeIds.has(toId)) {
        issues.push({ path: `${lp}.toId`, message: `Link target node "${toId}" does not exist.` })
      }
      links.push({ id: lId, fromId, toId, label })
    }
  }

  const tlaModels: TlaModel[] = []
  if (!Array.isArray(raw.tlaModels)) {
    issues.push({ path: 'tlaModels', message: 'tlaModels must be an array.' })
  } else {
    if (raw.tlaModels.length > MAX_TLA_MODELS) {
      issues.push({
        path: 'tlaModels',
        message: `Board exceeds maximum TLA+ model cap (${MAX_TLA_MODELS}).`
      })
    }
    const seenModels = new Set<string>()
    for (let i = 0; i < raw.tlaModels.length; i++) {
      const res = validateTlaModel(raw.tlaModels[i], `tlaModels[${i}]`)
      if (!res.ok) {
        issues.push(...res.issues)
      } else {
        if (seenModels.has(res.value.id)) {
          issues.push({
            path: `tlaModels[${i}].id`,
            message: `Duplicate TLA+ model id "${res.value.id}".`
          })
        }
        seenModels.add(res.value.id)
        tlaModels.push(res.value)
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const board: BoardDocument = {
    version: SCHEMA_VERSION,
    id,
    title,
    revision,
    mode,
    nodes,
    links,
    tlaModels,
    updatedAt
  }

  const serializedSize = utf8ByteLength(JSON.stringify(board))
  if (serializedSize > MAX_BOARD_BYTES) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          message: `Serialized board (${serializedSize} bytes) exceeds maximum size (${MAX_BOARD_BYTES} bytes).`
        }
      ]
    }
  }

  return { ok: true, value: board }
}

export function parseBoardJson(rawText: string): ValidationResult<BoardDocument> {
  const parsed = safeJsonParse(rawText, MAX_BOARD_BYTES)
  if (!parsed.ok) return parsed
  return validateBoard(parsed.value)
}

export function summarizeBoard(board: BoardDocument): BoardSummary {
  return {
    id: board.id,
    title: board.title,
    revision: board.revision,
    mode: board.mode,
    nodeCount: board.nodes.length,
    tlaModelCount: board.tlaModels.length,
    updatedAt: board.updatedAt
  }
}

export type StarterTemplateId = 'blank' | 'retry-queue' | 'worker-lock'

export function createStarterTlaModel(
  template: 'retry-queue' | 'worker-lock',
  sourceNodeId?: string
): TlaModel {
  if (template === 'worker-lock') {
    const model: TlaModel = {
      id: 'model-worker-lock',
      name: 'Worker Lock Protocol',
      moduleName: 'WorkerLock',
      variables: [
        { name: 'lockOwner', initial: 'none', allowedValues: ['none', 'w1', 'w2'] },
        { name: 'w1', initial: 'idle', allowedValues: ['idle', 'cs', 'done'] },
        { name: 'w2', initial: 'idle', allowedValues: ['idle', 'cs', 'done'] }
      ],
      actions: [
        {
          id: 'act-w1-acq',
          name: 'W1Acquire',
          guard: 'w1 = "idle" /\\ lockOwner = "none"',
          updates: { lockOwner: '"w1"', w1: '"cs"' }
        },
        {
          id: 'act-w1-rel',
          name: 'W1Release',
          guard: 'w1 = "cs" /\\ lockOwner = "w1"',
          updates: { lockOwner: '"none"', w1: '"done"' }
        },
        {
          id: 'act-w2-acq',
          name: 'W2Acquire',
          guard: 'w2 = "idle" /\\ lockOwner = "none"',
          updates: { lockOwner: '"w2"', w2: '"cs"' }
        },
        {
          id: 'act-w2-rel',
          name: 'W2Release',
          guard: 'w2 = "cs" /\\ lockOwner = "w2"',
          updates: { lockOwner: '"none"', w2: '"done"' }
        }
      ],
      invariants: [
        {
          id: 'inv-mutex',
          name: 'MutualExclusion',
          expr: '~(w1 = "cs" /\\ w2 = "cs")'
        },
        {
          id: 'inv-owner-consistent',
          name: 'OwnerConsistent',
          expr: '(w1 = "cs" => lockOwner = "w1") /\\ (w2 = "cs" => lockOwner = "w2")'
        }
      ],
      goals: [
        {
          id: 'goal-both-done',
          name: 'BothWorkersFinished',
          expr: 'w1 = "done" /\\ w2 = "done"'
        }
      ],
      terminalExpr: 'w1 = "done" /\\ w2 = "done"',
      maxStates: 200
    }
    if (sourceNodeId) model.sourceNodeId = sourceNodeId
    return model
  }

  // Default: retry-queue
  const model: TlaModel = {
    id: 'model-retry-queue',
    name: 'Retry Queue Lifecycle',
    moduleName: 'RetryQueue',
    variables: [
      { name: 'status', initial: 'queued', allowedValues: ['queued', 'running', 'done', 'dead'] },
      { name: 'attempts', initial: 0, allowedValues: [0, 1, 2, 3] },
      { name: 'maxAttempts', initial: 3 }
    ],
    actions: [
      {
        id: 'act-dispatch',
        name: 'Dispatch',
        guard: 'status = "queued" /\\ attempts < maxAttempts',
        updates: { status: '"running"', attempts: 'attempts + 1' }
      },
      {
        id: 'act-succeed',
        name: 'Succeed',
        guard: 'status = "running"',
        updates: { status: '"done"' }
      },
      {
        id: 'act-fail-retry',
        name: 'FailAndRetry',
        guard: 'status = "running" /\\ attempts < maxAttempts',
        updates: { status: '"queued"' }
      },
      {
        id: 'act-fail-dlq',
        name: 'MoveToDeadLetter',
        guard: 'status = "running" /\\ attempts >= maxAttempts',
        updates: { status: '"dead"' }
      }
    ],
    invariants: [
      {
        id: 'inv-attempt-bound',
        name: 'AttemptsWithinBound',
        expr: 'attempts >= 0 /\\ attempts <= maxAttempts'
      },
      {
        id: 'inv-dead-exhausted',
        name: 'DeadLetterOnlyWhenExhausted',
        expr: 'status = "dead" => attempts = maxAttempts'
      }
    ],
    goals: [
      {
        id: 'goal-done',
        name: 'JobCompleted',
        expr: 'status = "done"'
      },
      {
        id: 'goal-dead',
        name: 'DeadLetterReachable',
        expr: 'status = "dead"'
      }
    ],
    terminalExpr: 'status = "done" \\/ status = "dead"',
    maxStates: 200
  }
  if (sourceNodeId) model.sourceNodeId = sourceNodeId
  return model
}

export function createBoardDocument(options: {
  id: string
  title: string
  rootSummary?: string
  mode?: BoardMode
  template?: StarterTemplateId
  now?: string
}): BoardDocument {
  const now = options.now ?? new Date().toISOString()
  const rootId = 'n-root'
  const nodes: MindMapNode[] = [
    {
      id: rootId,
      parentId: null,
      label: options.title,
      summary: options.rootSummary ?? 'Root brainstorm topic.',
      kind: 'root',
      source: 'user',
      createdAt: now,
      updatedAt: now
    }
  ]

  const tlaModels: TlaModel[] = []
  if (options.template === 'retry-queue' || options.template === 'worker-lock') {
    const starter = createStarterTlaModel(options.template, rootId)
    tlaModels.push(starter)
    nodes.push({
      id: 'n-model-branch',
      parentId: rootId,
      label: starter.name,
      summary: 'Starter TLA+ state machine linked to this brainstorm.',
      kind: 'decision',
      source: 'bot',
      createdAt: now,
      updatedAt: now
    })
  }

  return {
    version: SCHEMA_VERSION,
    id: options.id,
    title: options.title,
    revision: 1,
    mode: options.mode ?? 'mindmap',
    nodes,
    links: [],
    tlaModels,
    updatedAt: now
  }
}
