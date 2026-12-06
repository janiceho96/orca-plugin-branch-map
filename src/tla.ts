// Pure safe TLA+ expression parser, AST evaluator, static linter, deterministic bounded BFS
// state explorer, and .tla + .cfg compiler.
// Zero I/O, zero dynamic code execution, zero Node or DOM dependencies.

import {
  DEFAULT_TLA_STATES,
  MAX_TLA_STATES,
  TLA_IDENT_PATTERN,
  type TlaModel,
  type TlaScalar
} from './schema.ts'

export const MAX_EXPR_TOKENS = 256
export const MAX_AST_DEPTH = 32
export const MAX_TRANSITIONS = 2000
export const MAX_EVAL_OPS = 50_000

// ---------------------------------------------------------------------------
// Tokenizer & Recursive-Descent Parser
// ---------------------------------------------------------------------------

type TokenKind =
  | 'number'
  | 'string'
  | 'bool'
  | 'ident'
  | 'if'
  | 'then'
  | 'else'
  | 'and'
  | 'or'
  | 'not'
  | 'implies'
  | 'in'
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'plus'
  | 'minus'
  | 'star'
  | 'lparen'
  | 'rparen'
  | 'lbrace'
  | 'rbrace'
  | 'comma'
  | 'eof'

interface Token {
  kind: TokenKind
  value: string
  pos: number
}

export type ExprAst =
  | { kind: 'literal'; value: TlaScalar }
  | { kind: 'set'; elements: ExprAst[] }
  | { kind: 'ident'; name: string }
  | { kind: 'unary'; op: '~' | '-'; operand: ExprAst }
  | {
      kind: 'binary'
      op: '/\\' | '\\/' | '=>' | '=' | '/=' | '<' | '<=' | '>' | '>=' | '\\in' | '+' | '-' | '*'
      left: ExprAst
      right: ExprAst
    }
  | { kind: 'if'; cond: ExprAst; thenBranch: ExprAst; elseBranch: ExprAst }

export type ParseResult =
  | { ok: true; ast: ExprAst }
  | { ok: false; error: string; pos: number }

function tokenize(source: string): { ok: true; tokens: Token[] } | { ok: false; error: string; pos: number } {
  const tokens: Token[] = []
  let i = 0
  const len = source.length

  const push = (kind: TokenKind, value: string, pos: number): boolean => {
    if (tokens.length >= MAX_EXPR_TOKENS) return false
    tokens.push({ kind, value, pos })
    return true
  }

  while (i < len) {
    const ch = source[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1
      continue
    }

    const start = i

    // Two-character & backslash operators
    if (ch === '/' && source[i + 1] === '\\') {
      if (!push('and', '/\\', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }
    if (ch === '\\' && source[i + 1] === '/') {
      if (!push('or', '\\/', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }
    if (ch === '\\' && source.slice(i, i + 3) === '\\in') {
      const nextCh = source[i + 3]
      if (nextCh === undefined || !/[A-Za-z0-9_]/.test(nextCh)) {
        if (!push('in', '\\in', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
        i += 3
        continue
      }
    }
    if (ch === '=' && source[i + 1] === '>') {
      if (!push('implies', '=>', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }
    if (ch === '/' && source[i + 1] === '=') {
      if (!push('neq', '/=', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }
    if (ch === '<' && source[i + 1] === '=') {
      if (!push('lte', '<=', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }
    if (ch === '>' && source[i + 1] === '=') {
      if (!push('gte', '>=', start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 2
      continue
    }

    // Single-character punctuation/operators
    const singleMap: Record<string, TokenKind> = {
      '~': 'not',
      '=': 'eq',
      '<': 'lt',
      '>': 'gt',
      '+': 'plus',
      '-': 'minus',
      '*': 'star',
      '(': 'lparen',
      ')': 'rparen',
      '{': 'lbrace',
      '}': 'rbrace',
      ',': 'comma'
    }
    if (ch in singleMap) {
      if (!push(singleMap[ch], ch, start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      i += 1
      continue
    }

    // String literal
    if (ch === '"') {
      i += 1
      let str = ''
      let closed = false
      while (i < len) {
        const c = source[i]
        if (c === '\\') {
          if (i + 1 >= len) {
            return { ok: false, error: 'Unterminated escape sequence in string literal.', pos: i }
          }
          const esc = source[i + 1]
          if (esc === '"' || esc === '\\') str += esc
          else if (esc === 'n') str += '\n'
          else if (esc === 't') str += '\t'
          else return { ok: false, error: `Unsupported escape "\\${esc}" in string literal.`, pos: i }
          i += 2
          continue
        }
        if (c === '"') {
          i += 1
          closed = true
          break
        }
        str += c
        i += 1
      }
      if (!closed) {
        return { ok: false, error: 'Unterminated string literal.', pos: start }
      }
      if (!push('string', str, start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      continue
    }

    // Integer literal
    if (ch >= '0' && ch <= '9') {
      while (i < len && source[i] >= '0' && source[i] <= '9') i += 1
      const numStr = source.slice(start, i)
      if (!push('number', numStr, start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      continue
    }

    // Identifiers and keywords
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      while (i < len && /[A-Za-z0-9_]/.test(source[i])) i += 1
      const word = source.slice(start, i)
      let kind: TokenKind = 'ident'
      if (word === 'TRUE' || word === 'FALSE') kind = 'bool'
      else if (word === 'IF') kind = 'if'
      else if (word === 'THEN') kind = 'then'
      else if (word === 'ELSE') kind = 'else'
      if (!push(kind, word, start)) return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start }
      continue
    }

    return { ok: false, error: `Unexpected character "${ch}" at position ${start}.`, pos: start }
  }

  tokens.push({ kind: 'eof', value: '', pos: len })
  return { ok: true, tokens }
}

export function parseExpr(source: string): ParseResult {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return { ok: false, error: 'Expression cannot be empty.', pos: 0 }
  }
  const lexed = tokenize(source)
  if (!lexed.ok) return lexed

  const tokens = lexed.tokens
  let idx = 0

  const peek = (): Token => tokens[idx]
  const consume = (): Token => tokens[idx++]

  function parseExpression(depth: number): ExprAst {
    if (depth > MAX_AST_DEPTH) {
      throw Object.assign(new Error(`Expression nesting exceeds depth cap (${MAX_AST_DEPTH}).`), {
        pos: peek().pos
      })
    }
    if (peek().kind === 'if') {
      consume()
      const cond = parseExpression(depth + 1)
      if (peek().kind !== 'then') {
        throw Object.assign(new Error(`Expected THEN after IF condition, got "${peek().value || 'end of input'}".`), {
          pos: peek().pos
        })
      }
      consume()
      const thenBranch = parseExpression(depth + 1)
      if (peek().kind !== 'else') {
        throw Object.assign(new Error(`Expected ELSE after THEN branch, got "${peek().value || 'end of input'}".`), {
          pos: peek().pos
        })
      }
      consume()
      const elseBranch = parseExpression(depth + 1)
      return { kind: 'if', cond, thenBranch, elseBranch }
    }
    return parseImplies(depth)
  }

  function parseImplies(depth: number): ExprAst {
    const left = parseOr(depth)
    if (peek().kind === 'implies') {
      consume()
      const right = parseExpression(depth + 1)
      return { kind: 'binary', op: '=>', left, right }
    }
    return left
  }

  function parseOr(depth: number): ExprAst {
    let node = parseAnd(depth)
    while (peek().kind === 'or') {
      consume()
      const right = parseAnd(depth + 1)
      node = { kind: 'binary', op: '\\/', left: node, right }
    }
    return node
  }

  function parseAnd(depth: number): ExprAst {
    let node = parseComparison(depth)
    while (peek().kind === 'and') {
      consume()
      const right = parseComparison(depth + 1)
      node = { kind: 'binary', op: '/\\', left: node, right }
    }
    return node
  }

  function parseComparison(depth: number): ExprAst {
    const left = parseAdditive(depth)
    const tok = peek()
    const opMap: Partial<
      Record<TokenKind, '=' | '/=' | '<' | '<=' | '>' | '>=' | '\\in'>
    > = {
      eq: '=',
      neq: '/=',
      lt: '<',
      lte: '<=',
      gt: '>',
      gte: '>=',
      in: '\\in'
    }
    const op = opMap[tok.kind]
    if (op) {
      consume()
      const right = parseAdditive(depth + 1)
      return { kind: 'binary', op, left, right }
    }
    return left
  }

  function parseAdditive(depth: number): ExprAst {
    let node = parseMultiplicative(depth)
    while (peek().kind === 'plus' || peek().kind === 'minus') {
      const tok = consume()
      const right = parseMultiplicative(depth + 1)
      node = { kind: 'binary', op: tok.kind === 'plus' ? '+' : '-', left: node, right }
    }
    return node
  }

  function parseMultiplicative(depth: number): ExprAst {
    let node = parseUnary(depth)
    while (peek().kind === 'star') {
      consume()
      const right = parseUnary(depth + 1)
      node = { kind: 'binary', op: '*', left: node, right }
    }
    return node
  }

  function parseUnary(depth: number): ExprAst {
    if (depth > MAX_AST_DEPTH) {
      throw Object.assign(new Error(`Expression nesting exceeds depth cap (${MAX_AST_DEPTH}).`), {
        pos: peek().pos
      })
    }
    if (peek().kind === 'not') {
      consume()
      return { kind: 'unary', op: '~', operand: parseUnary(depth + 1) }
    }
    if (peek().kind === 'minus') {
      consume()
      return { kind: 'unary', op: '-', operand: parseUnary(depth + 1) }
    }
    return parsePrimary(depth)
  }

  function parsePrimary(depth: number): ExprAst {
    const tok = peek()
    if (tok.kind === 'number') {
      consume()
      const num = Number(tok.value)
      if (!Number.isSafeInteger(num)) {
        throw Object.assign(new Error(`Integer literal "${tok.value}" exceeds safe integer range.`), {
          pos: tok.pos
        })
      }
      return { kind: 'literal', value: num }
    }
    if (tok.kind === 'string') {
      consume()
      return { kind: 'literal', value: tok.value }
    }
    if (tok.kind === 'bool') {
      consume()
      return { kind: 'literal', value: tok.value === 'TRUE' }
    }
    if (tok.kind === 'ident') {
      consume()
      return { kind: 'ident', name: tok.value }
    }
    if (tok.kind === 'lparen') {
      consume()
      const inner = parseExpression(depth + 1)
      if (peek().kind !== 'rparen') {
        throw Object.assign(new Error(`Expected ")" to close grouping, got "${peek().value || 'end of input'}".`), {
          pos: peek().pos
        })
      }
      consume()
      return inner
    }
    if (tok.kind === 'lbrace') {
      consume()
      const elements: ExprAst[] = []
      if (peek().kind !== 'rbrace') {
        elements.push(parseExpression(depth + 1))
        while (peek().kind === 'comma') {
          consume()
          elements.push(parseExpression(depth + 1))
        }
      }
      if (peek().kind !== 'rbrace') {
        throw Object.assign(new Error(`Expected "}" to close set literal, got "${peek().value || 'end of input'}".`), {
          pos: peek().pos
        })
      }
      consume()
      return { kind: 'set', elements }
    }

    throw Object.assign(
      new Error(`Unexpected token "${tok.value || 'end of input'}" at position ${tok.pos}.`),
      { pos: tok.pos }
    )
  }

  try {
    const ast = parseExpression(0)
    if (peek().kind !== 'eof') {
      return {
        ok: false,
        error: `Unexpected trailing token "${peek().value}" at position ${peek().pos}.`,
        pos: peek().pos
      }
    }
    return { ok: true, ast }
  } catch (err) {
    const e = err as Error & { pos?: number }
    return { ok: false, error: e.message, pos: e.pos ?? 0 }
  }
}

export function collectIdentifiers(ast: ExprAst, out = new Set<string>()): Set<string> {
  switch (ast.kind) {
    case 'ident':
      out.add(ast.name)
      break
    case 'unary':
      collectIdentifiers(ast.operand, out)
      break
    case 'binary':
      collectIdentifiers(ast.left, out)
      collectIdentifiers(ast.right, out)
      break
    case 'if':
      collectIdentifiers(ast.cond, out)
      collectIdentifiers(ast.thenBranch, out)
      collectIdentifiers(ast.elseBranch, out)
      break
    case 'set':
      for (const el of ast.elements) collectIdentifiers(el, out)
      break
    case 'literal':
      break
  }
  return out
}

// ---------------------------------------------------------------------------
// Safe AST Evaluator with Operation Budget
// ---------------------------------------------------------------------------

export type TlaState = Record<string, TlaScalar>
export type EvalValue = TlaScalar | TlaScalar[]

export interface EvalBudget {
  ops: number
  limit: number
  exhausted: boolean
}

export function createEvalBudget(limit = MAX_EVAL_OPS): EvalBudget {
  return { ops: 0, limit, exhausted: false }
}

class EvalRuntimeError extends Error {
  readonly code: 'budget' | 'type' | 'overflow' | 'unknown_var'
  constructor(code: 'budget' | 'type' | 'overflow' | 'unknown_var', message: string) {
    super(message)
    this.code = code
  }
}

function tick(budget: EvalBudget): void {
  budget.ops += 1
  if (budget.ops > budget.limit) {
    budget.exhausted = true
    throw new EvalRuntimeError('budget', `AST evaluation budget (${budget.limit} ops) exceeded.`)
  }
}

function assertBoolean(v: EvalValue, context: string): boolean {
  if (typeof v !== 'boolean') {
    throw new EvalRuntimeError('type', `${context} expected a boolean, got ${typeof v}.`)
  }
  return v
}

function assertNumber(v: EvalValue, context: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new EvalRuntimeError('type', `${context} expected a finite number, got ${typeof v}.`)
  }
  return v
}

function assertSafeNumberResult(n: number, op: string): number {
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) {
    throw new EvalRuntimeError('overflow', `Arithmetic overflow in "${op}".`)
  }
  return n
}

function valuesEqual(a: EvalValue, b: EvalValue): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false
    const setA = new Set(a.map((x) => `${typeof x}:${String(x)}`))
    const setB = new Set(b.map((x) => `${typeof x}:${String(x)}`))
    if (setA.size !== setB.size) return false
    for (const item of setA) {
      if (!setB.has(item)) return false
    }
    return true
  }
  return a === b
}

export function evalAst(ast: ExprAst, state: TlaState, budget: EvalBudget): EvalValue {
  tick(budget)
  switch (ast.kind) {
    case 'literal':
      return ast.value
    case 'ident': {
      if (!Object.prototype.hasOwnProperty.call(state, ast.name)) {
        throw new EvalRuntimeError('unknown_var', `Unknown variable "${ast.name}".`)
      }
      return state[ast.name]
    }
    case 'set': {
      const result: TlaScalar[] = []
      for (const el of ast.elements) {
        const evaluated = evalAst(el, state, budget)
        if (Array.isArray(evaluated)) {
          throw new EvalRuntimeError('type', 'Nested sets are not supported in scalar set literals.')
        }
        result.push(evaluated)
      }
      return result
    }
    case 'unary': {
      const val = evalAst(ast.operand, state, budget)
      if (ast.op === '~') {
        return !assertBoolean(val, 'Logical negation (~)')
      }
      const num = assertNumber(val, 'Unary minus (-)')
      return assertSafeNumberResult(-num, 'unary -')
    }
    case 'if': {
      const cond = assertBoolean(evalAst(ast.cond, state, budget), 'IF condition')
      return cond
        ? evalAst(ast.thenBranch, state, budget)
        : evalAst(ast.elseBranch, state, budget)
    }
    case 'binary': {
      // Short-circuit logical operators
      if (ast.op === '/\\') {
        const left = assertBoolean(evalAst(ast.left, state, budget), 'Conjunction (/\\)')
        if (!left) return false
        return assertBoolean(evalAst(ast.right, state, budget), 'Conjunction (/\\)')
      }
      if (ast.op === '\\/') {
        const left = assertBoolean(evalAst(ast.left, state, budget), 'Disjunction (\\/)')
        if (left) return true
        return assertBoolean(evalAst(ast.right, state, budget), 'Disjunction (\\/)')
      }
      if (ast.op === '=>') {
        const left = assertBoolean(evalAst(ast.left, state, budget), 'Implication (=>)')
        if (!left) return true
        return assertBoolean(evalAst(ast.right, state, budget), 'Implication (=>)')
      }

      const left = evalAst(ast.left, state, budget)
      const right = evalAst(ast.right, state, budget)

      switch (ast.op) {
        case '=':
          return valuesEqual(left, right)
        case '/=':
          return !valuesEqual(left, right)
        case '<':
          return assertNumber(left, '<') < assertNumber(right, '<')
        case '<=':
          return assertNumber(left, '<=') <= assertNumber(right, '<=')
        case '>':
          return assertNumber(left, '>') > assertNumber(right, '>')
        case '>=':
          return assertNumber(left, '>=') >= assertNumber(right, '>=')
        case '+':
          return assertSafeNumberResult(
            assertNumber(left, '+') + assertNumber(right, '+'),
            '+'
          )
        case '-':
          return assertSafeNumberResult(
            assertNumber(left, '-') - assertNumber(right, '-'),
            '-'
          )
        case '*':
          return assertSafeNumberResult(
            assertNumber(left, '*') * assertNumber(right, '*'),
            '*'
          )
        case '\\in': {
          if (Array.isArray(left)) {
            throw new EvalRuntimeError('type', 'Left side of \\in must be a scalar value.')
          }
          if (!Array.isArray(right)) {
            throw new EvalRuntimeError('type', 'Right side of \\in must be a set literal.')
          }
          return right.some((item) => item === left)
        }
      }
    }
  }
}

export function evaluateExpression(
  source: string,
  state: TlaState,
  budget = createEvalBudget()
): { ok: true; value: EvalValue } | { ok: false; error: string; budgetExhausted?: boolean } {
  const parsed = parseExpr(source)
  if (!parsed.ok) {
    return { ok: false, error: parsed.error }
  }
  try {
    const value = evalAst(parsed.ast, state, budget)
    return { ok: true, value }
  } catch (err) {
    if (err instanceof EvalRuntimeError) {
      return { ok: false, error: err.message, budgetExhausted: err.code === 'budget' }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// Pre-Flight Static Linter
// ---------------------------------------------------------------------------

export interface LintDiagnostic {
  severity: 'error' | 'warning'
  location: string
  message: string
  suggestion?: string
}

export interface LintResult {
  ok: boolean
  diagnostics: LintDiagnostic[]
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost)
      prev = temp
    }
  }
  return dp[n]
}

function findClosestName(name: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined
  let bestDist = Infinity
  const lower = name.toLowerCase()
  for (const cand of candidates) {
    const d = levenshtein(lower, cand.toLowerCase())
    if (d < bestDist) {
      bestDist = d
      best = cand
    }
  }
  if (best && bestDist <= Math.max(2, Math.floor(name.length / 2))) {
    return best
  }
  return undefined
}

export function lintModel(model: TlaModel): LintResult {
  const diagnostics: LintDiagnostic[] = []

  if (!TLA_IDENT_PATTERN.test(model.moduleName)) {
    diagnostics.push({
      severity: 'error',
      location: 'moduleName',
      message: `Invalid TLA+ module name "${model.moduleName}".`
    })
  }

  if (model.variables.length === 0) {
    diagnostics.push({
      severity: 'error',
      location: 'variables',
      message: 'Model must define at least one state variable.'
    })
  }

  const varNames: string[] = []
  const varSet = new Set<string>()
  for (const v of model.variables) {
    if (!TLA_IDENT_PATTERN.test(v.name)) {
      diagnostics.push({
        severity: 'error',
        location: `variable:${v.name}`,
        message: `Invalid variable identifier "${v.name}".`
      })
    } else if (varSet.has(v.name)) {
      diagnostics.push({
        severity: 'error',
        location: `variable:${v.name}`,
        message: `Duplicate variable "${v.name}".`
      })
    } else {
      varSet.add(v.name)
      varNames.push(v.name)
    }

    if (v.allowedValues && v.allowedValues.length > 0) {
      if (!v.allowedValues.includes(v.initial)) {
        diagnostics.push({
          severity: 'warning',
          location: `variable:${v.name}`,
          message: `Initial value ${JSON.stringify(v.initial)} is not in allowedValues for "${v.name}".`
        })
      }
    }
  }

  const checkExpr = (expr: string, location: string): void => {
    const parsed = parseExpr(expr)
    if (!parsed.ok) {
      diagnostics.push({
        severity: 'error',
        location,
        message: parsed.error
      })
      return
    }
    const refs = collectIdentifiers(parsed.ast)
    for (const ref of refs) {
      if (!varSet.has(ref)) {
        const hint = findClosestName(ref, varNames)
        const diag: LintDiagnostic = {
          severity: 'error',
          location,
          message: `Unknown variable "${ref}" referenced in ${location}.`
        }
        if (hint) diag.suggestion = `Did you mean "${hint}"?`
        diagnostics.push(diag)
      }
    }
  }

  if (model.actions.length === 0) {
    diagnostics.push({
      severity: 'warning',
      location: 'actions',
      message: 'Model has no actions; exploration will stop at the initial state.'
    })
  }

  const seenActionNames = new Set<string>()
  for (const action of model.actions) {
    if (seenActionNames.has(action.name)) {
      diagnostics.push({
        severity: 'error',
        location: `action:${action.name}`,
        message: `Duplicate action name "${action.name}".`
      })
    }
    seenActionNames.add(action.name)

    checkExpr(action.guard, `action:${action.name}.guard`)

    for (const [targetVar, updateExpr] of Object.entries(action.updates)) {
      if (!varSet.has(targetVar)) {
        const hint = findClosestName(targetVar, varNames)
        const diag: LintDiagnostic = {
          severity: 'error',
          location: `action:${action.name}.updates.${targetVar}`,
          message: `Action "${action.name}" updates unknown variable "${targetVar}".`
        }
        if (hint) diag.suggestion = `Did you mean "${hint}"?`
        diagnostics.push(diag)
      }
      checkExpr(updateExpr, `action:${action.name}.updates.${targetVar}`)
    }
  }

  const seenInvNames = new Set<string>()
  for (const inv of model.invariants) {
    if (seenInvNames.has(inv.name)) {
      diagnostics.push({
        severity: 'warning',
        location: `invariant:${inv.name}`,
        message: `Duplicate invariant name "${inv.name}".`
      })
    }
    seenInvNames.add(inv.name)
    checkExpr(inv.expr, `invariant:${inv.name}`)
  }

  for (const goal of model.goals) {
    checkExpr(goal.expr, `goal:${goal.name}`)
  }

  if (model.terminalExpr && model.terminalExpr.trim().length > 0) {
    checkExpr(model.terminalExpr, 'terminalExpr')
  }

  const ok = !diagnostics.some((d) => d.severity === 'error')
  return { ok, diagnostics }
}

// ---------------------------------------------------------------------------
// Deterministic Bounded BFS State Explorer
// ---------------------------------------------------------------------------

export interface VariableDiff {
  variable: string
  before: TlaScalar
  after: TlaScalar
}

export interface StateNode {
  id: string
  index: number
  depth: number
  values: TlaState
  isInitial: boolean
  isTerminal: boolean
  isDeadlock: boolean
  violatedInvariants: string[]
  satisfiedGoals: string[]
}

export interface StateTransition {
  id: string
  fromStateId: string
  toStateId: string
  actionId: string
  actionName: string
  diffs: VariableDiff[]
  isBackEdge: boolean
}

export interface TraceStep {
  actionId: string
  actionName: string
  fromStateId: string
  toStateId: string
  diffs: VariableDiff[]
  state: TlaState
}

export interface InvariantViolation {
  invariantId: string
  invariantName: string
  stateId: string
  state: TlaState
  trace: TraceStep[]
}

export interface DeadlockReport {
  stateId: string
  state: TlaState
  trace: TraceStep[]
}

export interface GoalReachability {
  goalId: string
  goalName: string
  reachable: boolean
  stateId?: string
  trace: TraceStep[]
}

export interface DeadActionReport {
  actionId: string
  actionName: string
}

export type TruncationReason = 'max_states' | 'max_transitions' | 'eval_budget' | null

export interface ExplorationReport {
  modelId: string
  modelName: string
  lint: LintResult
  states: StateNode[]
  transitions: StateTransition[]
  violations: InvariantViolation[]
  deadlocks: DeadlockReport[]
  goals: GoalReachability[]
  deadActions: DeadActionReport[]
  truncated: boolean
  truncationReason: TruncationReason
  warnings: string[]
  stats: {
    statesExplored: number
    transitionsExplored: number
    evalOpsUsed: number
    evalOpsLimit: number
    maxStatesLimit: number
  }
}

export function canonicalStateKey(state: TlaState, varOrder: readonly string[]): string {
  return JSON.stringify(varOrder.map((name) => state[name]))
}

export function computeDiffs(
  before: TlaState,
  after: TlaState,
  varOrder: readonly string[]
): VariableDiff[] {
  const diffs: VariableDiff[] = []
  for (const variable of varOrder) {
    if (before[variable] !== after[variable]) {
      diffs.push({
        variable,
        before: before[variable],
        after: after[variable]
      })
    }
  }
  return diffs
}

export interface EnabledStep {
  actionId: string
  actionName: string
  nextState: TlaState
  diffs: VariableDiff[]
}

/** Pure helper for the panel's Step-by-Step Debugger lens. */
export function getEnabledSteps(model: TlaModel, currentState: TlaState): EnabledStep[] {
  const varOrder = model.variables.map((v) => v.name)
  const budget = createEvalBudget(MAX_EVAL_OPS)
  const steps: EnabledStep[] = []

  for (const action of model.actions) {
    const guardParsed = parseExpr(action.guard)
    if (!guardParsed.ok) continue
    let enabled = false
    try {
      const val = evalAst(guardParsed.ast, currentState, budget)
      enabled = val === true
    } catch {
      continue
    }
    if (!enabled) continue

    const nextState: TlaState = { ...currentState }
    let failed = false
    for (const [varName, updateExpr] of Object.entries(action.updates)) {
      const parsed = parseExpr(updateExpr)
      if (!parsed.ok) {
        failed = true
        break
      }
      try {
        const val = evalAst(parsed.ast, currentState, budget)
        if (Array.isArray(val)) {
          failed = true
          break
        }
        nextState[varName] = val
      } catch {
        failed = true
        break
      }
    }
    if (!failed) {
      steps.push({
        actionId: action.id,
        actionName: action.name,
        nextState,
        diffs: computeDiffs(currentState, nextState, varOrder)
      })
    }
  }
  return steps
}

export function exploreModel(
  model: TlaModel,
  options?: { evalLimit?: number; maxTransitions?: number }
): ExplorationReport {
  const lint = lintModel(model)
  const maxStatesLimit = Math.min(
    Math.max(1, Math.floor(model.maxStates || DEFAULT_TLA_STATES)),
    MAX_TLA_STATES
  )
  const evalLimit = Math.min(options?.evalLimit ?? MAX_EVAL_OPS, MAX_EVAL_OPS)
  const maxTransitionsLimit = Math.min(options?.maxTransitions ?? MAX_TRANSITIONS, MAX_TRANSITIONS)

  if (!lint.ok) {
    return {
      modelId: model.id,
      modelName: model.name,
      lint,
      states: [],
      transitions: [],
      violations: [],
      deadlocks: [],
      goals: model.goals.map((g) => ({
        goalId: g.id,
        goalName: g.name,
        reachable: false,
        trace: []
      })),
      deadActions: model.actions.map((a) => ({ actionId: a.id, actionName: a.name })),
      truncated: false,
      truncationReason: null,
      warnings: ['Exploration skipped until static lint errors are fixed.'],
      stats: {
        statesExplored: 0,
        transitionsExplored: 0,
        evalOpsUsed: 0,
        evalOpsLimit: evalLimit,
        maxStatesLimit
      }
    }
  }

  // Pre-parse all ASTs once
  const compiledActions = model.actions.map((a) => {
    const guard = parseExpr(a.guard)
    const updates: Array<{ variable: string; ast: ExprAst }> = []
    for (const [variable, expr] of Object.entries(a.updates)) {
      const parsed = parseExpr(expr)
      if (parsed.ok) updates.push({ variable, ast: parsed.ast })
    }
    return {
      action: a,
      guardAst: guard.ok ? guard.ast : ({ kind: 'literal', value: false } as ExprAst),
      updates
    }
  })

  const compiledInvariants = model.invariants.map((inv) => {
    const parsed = parseExpr(inv.expr)
    return { inv, ast: parsed.ok ? parsed.ast : ({ kind: 'literal', value: true } as ExprAst) }
  })

  const compiledGoals = model.goals.map((goal) => {
    const parsed = parseExpr(goal.expr)
    return { goal, ast: parsed.ok ? parsed.ast : ({ kind: 'literal', value: false } as ExprAst) }
  })

  const terminalAst =
    model.terminalExpr && model.terminalExpr.trim().length > 0
      ? (() => {
          const parsed = parseExpr(model.terminalExpr!)
          return parsed.ok ? parsed.ast : null
        })()
      : null

  const varOrder = model.variables.map((v) => v.name)
  const allowedByVar = new Map<string, Set<TlaScalar>>()
  for (const v of model.variables) {
    if (v.allowedValues && v.allowedValues.length > 0) {
      allowedByVar.set(v.name, new Set(v.allowedValues))
    }
  }

  const initValues: TlaState = {}
  for (const v of model.variables) {
    initValues[v.name] = v.initial
  }

  const budget = createEvalBudget(evalLimit)
  const states: StateNode[] = []
  const transitions: StateTransition[] = []
  const keyToIndex = new Map<string, number>()
  const parentEdge = new Map<string, { prevStateId: string; step: TraceStep }>()
  const enabledActionIds = new Set<string>()
  const firstViolationByInv = new Map<string, InvariantViolation>()
  const firstGoalById = new Map<string, GoalReachability>()
  const deadlocks: DeadlockReport[] = []
  const warnings: string[] = []
  let truncated = false
  let truncationReason: TruncationReason = null

  const reconstructTrace = (stateId: string): TraceStep[] => {
    const steps: TraceStep[] = []
    let cur = stateId
    let safety = 0
    while (parentEdge.has(cur) && safety < MAX_TLA_STATES + 5) {
      const link = parentEdge.get(cur)!
      steps.push(link.step)
      cur = link.prevStateId
      safety += 1
    }
    steps.reverse()
    return steps
  }

  const createStateNode = (values: TlaState, depth: number, isInitial: boolean): StateNode => {
    const index = states.length
    const id = `s${index}`
    const node: StateNode = {
      id,
      index,
      depth,
      values: { ...values },
      isInitial,
      isTerminal: false,
      isDeadlock: false,
      violatedInvariants: [],
      satisfiedGoals: []
    }
    states.push(node)
    keyToIndex.set(canonicalStateKey(values, varOrder), index)
    return node
  }

  createStateNode(initValues, 0, true)

  const queue: number[] = [0]

  try {
    while (queue.length > 0) {
      const curIdx = queue.shift()!
      const curState = states[curIdx]

      // 1. Evaluate terminal condition
      if (terminalAst) {
        const isTerm = evalAst(terminalAst, curState.values, budget)
        if (isTerm === true) {
          curState.isTerminal = true
        }
      }

      // 2. Check allowedValues domain constraints (TypeOK)
      for (const [varName, allowed] of allowedByVar.entries()) {
        const val = curState.values[varName]
        if (!allowed.has(val)) {
          const invKey = `typeok:${varName}`
          curState.violatedInvariants.push(`TypeOK(${varName})`)
          if (!firstViolationByInv.has(invKey)) {
            firstViolationByInv.set(invKey, {
              invariantId: invKey,
              invariantName: `TypeOK(${varName})`,
              stateId: curState.id,
              state: { ...curState.values },
              trace: reconstructTrace(curState.id)
            })
          }
        }
      }

      // 3. Evaluate user invariants
      for (const { inv, ast } of compiledInvariants) {
        const holds = assertBoolean(
          evalAst(ast, curState.values, budget),
          `Invariant "${inv.name}"`
        )
        if (!holds) {
          curState.violatedInvariants.push(inv.name)
          if (!firstViolationByInv.has(inv.id)) {
            firstViolationByInv.set(inv.id, {
              invariantId: inv.id,
              invariantName: inv.name,
              stateId: curState.id,
              state: { ...curState.values },
              trace: reconstructTrace(curState.id)
            })
          }
        }
      }

      // 4. Evaluate goals
      for (const { goal, ast } of compiledGoals) {
        const reached = assertBoolean(evalAst(ast, curState.values, budget), `Goal "${goal.name}"`)
        if (reached) {
          curState.satisfiedGoals.push(goal.name)
          if (!firstGoalById.has(goal.id)) {
            firstGoalById.set(goal.id, {
              goalId: goal.id,
              goalName: goal.name,
              reachable: true,
              stateId: curState.id,
              trace: reconstructTrace(curState.id)
            })
          }
        }
      }

      // 5. Explore enabled actions deterministically
      let enabledCount = 0
      for (const { action, guardAst, updates } of compiledActions) {
        const enabled = assertBoolean(
          evalAst(guardAst, curState.values, budget),
          `Guard of "${action.name}"`
        )
        if (!enabled) continue

        enabledCount += 1
        enabledActionIds.add(action.id)

        const nextValues: TlaState = { ...curState.values }
        for (const upd of updates) {
          const val = evalAst(upd.ast, curState.values, budget)
          if (Array.isArray(val)) {
            throw new EvalRuntimeError(
              'type',
              `Update for "${upd.variable}" in action "${action.name}" produced a set instead of a scalar.`
            )
          }
          nextValues[upd.variable] = val
        }

        const key = canonicalStateKey(nextValues, varOrder)
        let targetIdx = keyToIndex.get(key)
        let isBackEdge = false

        if (targetIdx !== undefined) {
          isBackEdge = true
        } else {
          if (states.length >= maxStatesLimit) {
            truncated = true
            truncationReason = truncationReason ?? 'max_states'
            continue
          }
          const created = createStateNode(nextValues, curState.depth + 1, false)
          targetIdx = created.index
          const diffs = computeDiffs(curState.values, nextValues, varOrder)
          parentEdge.set(created.id, {
            prevStateId: curState.id,
            step: {
              actionId: action.id,
              actionName: action.name,
              fromStateId: curState.id,
              toStateId: created.id,
              diffs,
              state: { ...nextValues }
            }
          })
          queue.push(targetIdx)
        }

        if (transitions.length >= maxTransitionsLimit) {
          truncated = true
          truncationReason = truncationReason ?? 'max_transitions'
          continue
        }

        const targetState = states[targetIdx]
        transitions.push({
          id: `t${transitions.length}`,
          fromStateId: curState.id,
          toStateId: targetState.id,
          actionId: action.id,
          actionName: action.name,
          diffs: computeDiffs(curState.values, targetState.values, varOrder),
          isBackEdge
        })
      }

      if (enabledCount === 0 && !curState.isTerminal) {
        curState.isDeadlock = true
        deadlocks.push({
          stateId: curState.id,
          state: { ...curState.values },
          trace: reconstructTrace(curState.id)
        })
      }
    }
  } catch (err) {
    if (err instanceof EvalRuntimeError) {
      if (err.code === 'budget') {
        truncated = true
        truncationReason = 'eval_budget'
        warnings.push(`Stopped early: ${err.message}`)
      } else {
        warnings.push(`Runtime evaluation error: ${err.message}`)
      }
    } else {
      warnings.push(`Unexpected exploration error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (truncated) {
    if (truncationReason === 'max_states') {
      warnings.push(`State exploration capped at ${maxStatesLimit} states (bounded check).`)
    } else if (truncationReason === 'max_transitions') {
      warnings.push(`Transition exploration capped at ${maxTransitionsLimit} transitions (bounded check).`)
    }
  }

  const goals: GoalReachability[] = model.goals.map((g) => {
    const found = firstGoalById.get(g.id)
    if (found) return found
    return {
      goalId: g.id,
      goalName: g.name,
      reachable: false,
      trace: []
    }
  })

  const deadActions: DeadActionReport[] = model.actions
    .filter((a) => !enabledActionIds.has(a.id))
    .map((a) => ({ actionId: a.id, actionName: a.name }))

  return {
    modelId: model.id,
    modelName: model.name,
    lint,
    states,
    transitions,
    violations: [...firstViolationByInv.values()],
    deadlocks,
    goals,
    deadActions,
    truncated,
    truncationReason,
    warnings,
    stats: {
      statesExplored: states.length,
      transitionsExplored: transitions.length,
      evalOpsUsed: budget.ops,
      evalOpsLimit: evalLimit,
      maxStatesLimit
    }
  }
}

// ---------------------------------------------------------------------------
// .tla + .cfg Compiler
// ---------------------------------------------------------------------------

export interface CompiledTlaBundle {
  moduleName: string
  tlaFileName: string
  cfgFileName: string
  tla: string
  cfg: string
}

function sanitizeTlaIdent(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_')
  if (cleaned.length === 0) return fallback
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `${fallback}_${cleaned}`
}

function formatTlaLiteral(value: TlaScalar): string {
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'number') return String(value)
  return JSON.stringify(value)
}

function formatUnchanged(vars: readonly string[]): string {
  if (vars.length === 0) return ''
  if (vars.length === 1) return `UNCHANGED ${vars[0]}`
  return `UNCHANGED <<${vars.join(', ')}>>`
}

export function compileToTla(model: TlaModel): CompiledTlaBundle {
  const moduleName = sanitizeTlaIdent(model.moduleName || model.name, 'BranchModel')
  const varNames = model.variables.map((v) => v.name)
  const lines: string[] = []

  lines.push(`---- MODULE ${moduleName} ----`)
  lines.push('EXTENDS Integers')
  lines.push('')
  lines.push(`VARIABLES ${varNames.join(', ')}`)
  lines.push('')
  lines.push(`vars == <<${varNames.join(', ')}>>`)
  lines.push('')

  // Init
  lines.push('Init ==')
  if (model.variables.length === 0) {
    lines.push('  TRUE')
  } else {
    for (const v of model.variables) {
      lines.push(`  /\\ ${v.name} = ${formatTlaLiteral(v.initial)}`)
    }
  }
  lines.push('')

  // Actions
  const actionIdents: string[] = []
  const usedIdents = new Set<string>(['Init', 'Next', 'Spec', 'vars', 'TypeOK'])
  for (let i = 0; i < model.actions.length; i++) {
    const action = model.actions[i]
    let ident = sanitizeTlaIdent(action.name, `Action${i + 1}`)
    while (usedIdents.has(ident)) {
      ident = `${ident}_${i + 1}`
    }
    usedIdents.add(ident)
    actionIdents.push(ident)

    const updatedVars = new Set(Object.keys(action.updates))
    const unchangedVars = varNames.filter((v) => !updatedVars.has(v))

    lines.push(`${ident} ==`)
    lines.push(`  /\\ (${action.guard.trim() || 'TRUE'})`)
    for (const [varName, expr] of Object.entries(action.updates)) {
      lines.push(`  /\\ ${varName}' = ${expr.trim()}`)
    }
    if (unchangedVars.length > 0) {
      lines.push(`  /\\ ${formatUnchanged(unchangedVars)}`)
    }
    lines.push('')
  }

  // Next
  lines.push('Next ==')
  if (actionIdents.length === 0) {
    lines.push('  UNCHANGED vars')
  } else {
    for (const ident of actionIdents) {
      lines.push(`  \\/ ${ident}`)
    }
  }
  lines.push('')
  lines.push('Spec == Init /\\ [][Next]_vars')
  lines.push('')

  // TypeOK (if any variable has allowedValues)
  const constrainedVars = model.variables.filter(
    (v) => v.allowedValues && v.allowedValues.length > 0
  )
  const cfgInvariants: string[] = []
  if (constrainedVars.length > 0) {
    lines.push('TypeOK ==')
    for (const v of constrainedVars) {
      const setLit = `{${v.allowedValues!.map(formatTlaLiteral).join(', ')}}`
      lines.push(`  /\\ ${v.name} \\in ${setLit}`)
    }
    lines.push('')
    cfgInvariants.push('TypeOK')
  }

  // Invariants
  for (let i = 0; i < model.invariants.length; i++) {
    const inv = model.invariants[i]
    let ident = sanitizeTlaIdent(inv.name, `Invariant${i + 1}`)
    while (usedIdents.has(ident)) {
      ident = `${ident}_${i + 1}`
    }
    usedIdents.add(ident)
    cfgInvariants.push(ident)
    lines.push(`${ident} == ${inv.expr.trim()}`)
  }

  if (model.invariants.length > 0) {
    lines.push('')
  }

  lines.push('====')

  const cfgLines: string[] = ['SPECIFICATION Spec']
  for (const invName of cfgInvariants) {
    cfgLines.push(`INVARIANT ${invName}`)
  }

  return {
    moduleName,
    tlaFileName: `${moduleName}.tla`,
    cfgFileName: `${moduleName}.cfg`,
    tla: lines.join('\n') + '\n',
    cfg: cfgLines.join('\n') + '\n'
  }
}
