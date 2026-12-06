(() => {
  // plugins/branch-map/src/protocol.ts
  function sanitizeJsonPayload(value) {
    if (value === null || value === undefined)
      return null;
    if (typeof value === "boolean" || typeof value === "string")
      return value;
    if (typeof value === "number")
      return Number.isFinite(value) ? value : null;
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonPayload(item));
    }
    if (typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) {
          out[k] = sanitizeJsonPayload(v);
        }
      }
      return out;
    }
    return null;
  }

  // plugins/branch-map/src/schema.ts
  var DEFAULT_TLA_STATES = 200;
  var MAX_TLA_STATES = 500;
  var MAX_BOARD_BYTES = 512 * 1024;
  var TLA_IDENT_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  var NODE_KINDS = [
    "root",
    "idea",
    "question",
    "decision",
    "pro",
    "con",
    "parked"
  ];
  var FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  var VALID_NODE_KINDS = new Set(NODE_KINDS);
  var VALID_MODES = new Set(["mindmap", "tla"]);
  var VALID_SOURCES = new Set(["user", "bot"]);
  function toTlaModuleName(name) {
    const tokens = name.replace(/[^A-Za-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
    const camel = tokens.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    const candidate = camel.replace(/[^A-Za-z0-9_]/g, "").slice(0, 48);
    if (candidate.length === 0)
      return "BranchModel";
    return /^[A-Za-z]/.test(candidate) ? candidate : `M_${candidate}`;
  }
  function createStarterTlaModel(template, sourceNodeId) {
    if (template === "worker-lock") {
      const model2 = {
        id: "model-worker-lock",
        name: "Worker Lock Protocol",
        moduleName: "WorkerLock",
        variables: [
          { name: "lockOwner", initial: "none", allowedValues: ["none", "w1", "w2"] },
          { name: "w1", initial: "idle", allowedValues: ["idle", "cs", "done"] },
          { name: "w2", initial: "idle", allowedValues: ["idle", "cs", "done"] }
        ],
        actions: [
          {
            id: "act-w1-acq",
            name: "W1Acquire",
            guard: 'w1 = "idle" /\\ lockOwner = "none"',
            updates: { lockOwner: '"w1"', w1: '"cs"' }
          },
          {
            id: "act-w1-rel",
            name: "W1Release",
            guard: 'w1 = "cs" /\\ lockOwner = "w1"',
            updates: { lockOwner: '"none"', w1: '"done"' }
          },
          {
            id: "act-w2-acq",
            name: "W2Acquire",
            guard: 'w2 = "idle" /\\ lockOwner = "none"',
            updates: { lockOwner: '"w2"', w2: '"cs"' }
          },
          {
            id: "act-w2-rel",
            name: "W2Release",
            guard: 'w2 = "cs" /\\ lockOwner = "w2"',
            updates: { lockOwner: '"none"', w2: '"done"' }
          }
        ],
        invariants: [
          {
            id: "inv-mutex",
            name: "MutualExclusion",
            expr: '~(w1 = "cs" /\\ w2 = "cs")'
          },
          {
            id: "inv-owner-consistent",
            name: "OwnerConsistent",
            expr: '(w1 = "cs" => lockOwner = "w1") /\\ (w2 = "cs" => lockOwner = "w2")'
          }
        ],
        goals: [
          {
            id: "goal-both-done",
            name: "BothWorkersFinished",
            expr: 'w1 = "done" /\\ w2 = "done"'
          }
        ],
        terminalExpr: 'w1 = "done" /\\ w2 = "done"',
        maxStates: 200
      };
      if (sourceNodeId)
        model2.sourceNodeId = sourceNodeId;
      return model2;
    }
    const model = {
      id: "model-retry-queue",
      name: "Retry Queue Lifecycle",
      moduleName: "RetryQueue",
      variables: [
        { name: "status", initial: "queued", allowedValues: ["queued", "running", "done", "dead"] },
        { name: "attempts", initial: 0, allowedValues: [0, 1, 2, 3] },
        { name: "maxAttempts", initial: 3 }
      ],
      actions: [
        {
          id: "act-dispatch",
          name: "Dispatch",
          guard: 'status = "queued" /\\ attempts < maxAttempts',
          updates: { status: '"running"', attempts: "attempts + 1" }
        },
        {
          id: "act-succeed",
          name: "Succeed",
          guard: 'status = "running"',
          updates: { status: '"done"' }
        },
        {
          id: "act-fail-retry",
          name: "FailAndRetry",
          guard: 'status = "running" /\\ attempts < maxAttempts',
          updates: { status: '"queued"' }
        },
        {
          id: "act-fail-dlq",
          name: "MoveToDeadLetter",
          guard: 'status = "running" /\\ attempts >= maxAttempts',
          updates: { status: '"dead"' }
        }
      ],
      invariants: [
        {
          id: "inv-attempt-bound",
          name: "AttemptsWithinBound",
          expr: "attempts >= 0 /\\ attempts <= maxAttempts"
        },
        {
          id: "inv-dead-exhausted",
          name: "DeadLetterOnlyWhenExhausted",
          expr: 'status = "dead" => attempts = maxAttempts'
        }
      ],
      goals: [
        {
          id: "goal-done",
          name: "JobCompleted",
          expr: 'status = "done"'
        },
        {
          id: "goal-dead",
          name: "DeadLetterReachable",
          expr: 'status = "dead"'
        }
      ],
      terminalExpr: 'status = "done" \\/ status = "dead"',
      maxStates: 200
    };
    if (sourceNodeId)
      model.sourceNodeId = sourceNodeId;
    return model;
  }

  // plugins/branch-map/src/ops.ts
  function createHistory(initial, maxEntries = 50) {
    return {
      past: [],
      present: initial,
      future: [],
      maxEntries: Math.max(1, Math.min(200, Math.floor(maxEntries)))
    };
  }
  function pushHistory(stack, next) {
    const nextPast = [...stack.past, stack.present];
    const trimmedPast = nextPast.length > stack.maxEntries ? nextPast.slice(nextPast.length - stack.maxEntries) : nextPast;
    return {
      past: trimmedPast,
      present: next,
      future: [],
      maxEntries: stack.maxEntries
    };
  }
  function undoHistory(stack) {
    if (stack.past.length === 0)
      return stack;
    const previous = stack.past[stack.past.length - 1];
    const nextPast = stack.past.slice(0, -1);
    return {
      past: nextPast,
      present: previous,
      future: [stack.present, ...stack.future].slice(0, stack.maxEntries),
      maxEntries: stack.maxEntries
    };
  }
  function redoHistory(stack) {
    if (stack.future.length === 0)
      return stack;
    const next = stack.future[0];
    const nextFuture = stack.future.slice(1);
    return {
      past: [...stack.past, stack.present].slice(-stack.maxEntries),
      present: next,
      future: nextFuture,
      maxEntries: stack.maxEntries
    };
  }
  function canUndo(stack) {
    return stack.past.length > 0;
  }
  function canRedo(stack) {
    return stack.future.length > 0;
  }

  // plugins/branch-map/src/tla.ts
  var MAX_EXPR_TOKENS = 256;
  var MAX_AST_DEPTH = 32;
  var MAX_TRANSITIONS = 2000;
  var MAX_EVAL_OPS = 50000;
  function tokenize(source) {
    const tokens = [];
    let i = 0;
    const len = source.length;
    const push = (kind, value, pos) => {
      if (tokens.length >= MAX_EXPR_TOKENS)
        return false;
      tokens.push({ kind, value, pos });
      return true;
    };
    while (i < len) {
      const ch = source[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === `
`) {
        i += 1;
        continue;
      }
      const start = i;
      if (ch === "/" && source[i + 1] === "\\") {
        if (!push("and", "/\\", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      if (ch === "\\" && source[i + 1] === "/") {
        if (!push("or", "\\/", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      if (ch === "\\" && source.slice(i, i + 3) === "\\in") {
        const nextCh = source[i + 3];
        if (nextCh === undefined || !/[A-Za-z0-9_]/.test(nextCh)) {
          if (!push("in", "\\in", start))
            return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
          i += 3;
          continue;
        }
      }
      if (ch === "=" && source[i + 1] === ">") {
        if (!push("implies", "=>", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      if (ch === "/" && source[i + 1] === "=") {
        if (!push("neq", "/=", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      if (ch === "<" && source[i + 1] === "=") {
        if (!push("lte", "<=", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      if (ch === ">" && source[i + 1] === "=") {
        if (!push("gte", ">=", start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 2;
        continue;
      }
      const singleMap = {
        "~": "not",
        "=": "eq",
        "<": "lt",
        ">": "gt",
        "+": "plus",
        "-": "minus",
        "*": "star",
        "(": "lparen",
        ")": "rparen",
        "{": "lbrace",
        "}": "rbrace",
        ",": "comma"
      };
      if (ch in singleMap) {
        if (!push(singleMap[ch], ch, start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        i += 1;
        continue;
      }
      if (ch === '"') {
        i += 1;
        let str = "";
        let closed = false;
        while (i < len) {
          const c = source[i];
          if (c === "\\") {
            if (i + 1 >= len) {
              return { ok: false, error: "Unterminated escape sequence in string literal.", pos: i };
            }
            const esc = source[i + 1];
            if (esc === '"' || esc === "\\")
              str += esc;
            else if (esc === "n")
              str += `
`;
            else if (esc === "t")
              str += "\t";
            else
              return { ok: false, error: `Unsupported escape "\\${esc}" in string literal.`, pos: i };
            i += 2;
            continue;
          }
          if (c === '"') {
            i += 1;
            closed = true;
            break;
          }
          str += c;
          i += 1;
        }
        if (!closed) {
          return { ok: false, error: "Unterminated string literal.", pos: start };
        }
        if (!push("string", str, start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        continue;
      }
      if (ch >= "0" && ch <= "9") {
        while (i < len && source[i] >= "0" && source[i] <= "9")
          i += 1;
        const numStr = source.slice(start, i);
        if (!push("number", numStr, start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        continue;
      }
      if (ch >= "A" && ch <= "Z" || ch >= "a" && ch <= "z") {
        while (i < len && /[A-Za-z0-9_]/.test(source[i]))
          i += 1;
        const word = source.slice(start, i);
        let kind = "ident";
        if (word === "TRUE" || word === "FALSE")
          kind = "bool";
        else if (word === "IF")
          kind = "if";
        else if (word === "THEN")
          kind = "then";
        else if (word === "ELSE")
          kind = "else";
        if (!push(kind, word, start))
          return { ok: false, error: `Expression exceeds token cap (${MAX_EXPR_TOKENS}).`, pos: start };
        continue;
      }
      return { ok: false, error: `Unexpected character "${ch}" at position ${start}.`, pos: start };
    }
    tokens.push({ kind: "eof", value: "", pos: len });
    return { ok: true, tokens };
  }
  function parseExpr(source) {
    if (typeof source !== "string" || source.trim().length === 0) {
      return { ok: false, error: "Expression cannot be empty.", pos: 0 };
    }
    const lexed = tokenize(source);
    if (!lexed.ok)
      return lexed;
    const tokens = lexed.tokens;
    let idx = 0;
    const peek = () => tokens[idx];
    const consume = () => tokens[idx++];
    function parseExpression(depth) {
      if (depth > MAX_AST_DEPTH) {
        throw Object.assign(new Error(`Expression nesting exceeds depth cap (${MAX_AST_DEPTH}).`), {
          pos: peek().pos
        });
      }
      if (peek().kind === "if") {
        consume();
        const cond = parseExpression(depth + 1);
        if (peek().kind !== "then") {
          throw Object.assign(new Error(`Expected THEN after IF condition, got "${peek().value || "end of input"}".`), {
            pos: peek().pos
          });
        }
        consume();
        const thenBranch = parseExpression(depth + 1);
        if (peek().kind !== "else") {
          throw Object.assign(new Error(`Expected ELSE after THEN branch, got "${peek().value || "end of input"}".`), {
            pos: peek().pos
          });
        }
        consume();
        const elseBranch = parseExpression(depth + 1);
        return { kind: "if", cond, thenBranch, elseBranch };
      }
      return parseImplies(depth);
    }
    function parseImplies(depth) {
      const left = parseOr(depth);
      if (peek().kind === "implies") {
        consume();
        const right = parseExpression(depth + 1);
        return { kind: "binary", op: "=>", left, right };
      }
      return left;
    }
    function parseOr(depth) {
      let node = parseAnd(depth);
      while (peek().kind === "or") {
        consume();
        const right = parseAnd(depth + 1);
        node = { kind: "binary", op: "\\/", left: node, right };
      }
      return node;
    }
    function parseAnd(depth) {
      let node = parseComparison(depth);
      while (peek().kind === "and") {
        consume();
        const right = parseComparison(depth + 1);
        node = { kind: "binary", op: "/\\", left: node, right };
      }
      return node;
    }
    function parseComparison(depth) {
      const left = parseAdditive(depth);
      const tok = peek();
      const opMap = {
        eq: "=",
        neq: "/=",
        lt: "<",
        lte: "<=",
        gt: ">",
        gte: ">=",
        in: "\\in"
      };
      const op = opMap[tok.kind];
      if (op) {
        consume();
        const right = parseAdditive(depth + 1);
        return { kind: "binary", op, left, right };
      }
      return left;
    }
    function parseAdditive(depth) {
      let node = parseMultiplicative(depth);
      while (peek().kind === "plus" || peek().kind === "minus") {
        const tok = consume();
        const right = parseMultiplicative(depth + 1);
        node = { kind: "binary", op: tok.kind === "plus" ? "+" : "-", left: node, right };
      }
      return node;
    }
    function parseMultiplicative(depth) {
      let node = parseUnary(depth);
      while (peek().kind === "star") {
        consume();
        const right = parseUnary(depth + 1);
        node = { kind: "binary", op: "*", left: node, right };
      }
      return node;
    }
    function parseUnary(depth) {
      if (depth > MAX_AST_DEPTH) {
        throw Object.assign(new Error(`Expression nesting exceeds depth cap (${MAX_AST_DEPTH}).`), {
          pos: peek().pos
        });
      }
      if (peek().kind === "not") {
        consume();
        return { kind: "unary", op: "~", operand: parseUnary(depth + 1) };
      }
      if (peek().kind === "minus") {
        consume();
        return { kind: "unary", op: "-", operand: parseUnary(depth + 1) };
      }
      return parsePrimary(depth);
    }
    function parsePrimary(depth) {
      const tok = peek();
      if (tok.kind === "number") {
        consume();
        const num = Number(tok.value);
        if (!Number.isSafeInteger(num)) {
          throw Object.assign(new Error(`Integer literal "${tok.value}" exceeds safe integer range.`), {
            pos: tok.pos
          });
        }
        return { kind: "literal", value: num };
      }
      if (tok.kind === "string") {
        consume();
        return { kind: "literal", value: tok.value };
      }
      if (tok.kind === "bool") {
        consume();
        return { kind: "literal", value: tok.value === "TRUE" };
      }
      if (tok.kind === "ident") {
        consume();
        return { kind: "ident", name: tok.value };
      }
      if (tok.kind === "lparen") {
        consume();
        const inner = parseExpression(depth + 1);
        if (peek().kind !== "rparen") {
          throw Object.assign(new Error(`Expected ")" to close grouping, got "${peek().value || "end of input"}".`), {
            pos: peek().pos
          });
        }
        consume();
        return inner;
      }
      if (tok.kind === "lbrace") {
        consume();
        const elements = [];
        if (peek().kind !== "rbrace") {
          elements.push(parseExpression(depth + 1));
          while (peek().kind === "comma") {
            consume();
            elements.push(parseExpression(depth + 1));
          }
        }
        if (peek().kind !== "rbrace") {
          throw Object.assign(new Error(`Expected "}" to close set literal, got "${peek().value || "end of input"}".`), {
            pos: peek().pos
          });
        }
        consume();
        return { kind: "set", elements };
      }
      throw Object.assign(new Error(`Unexpected token "${tok.value || "end of input"}" at position ${tok.pos}.`), { pos: tok.pos });
    }
    try {
      const ast = parseExpression(0);
      if (peek().kind !== "eof") {
        return {
          ok: false,
          error: `Unexpected trailing token "${peek().value}" at position ${peek().pos}.`,
          pos: peek().pos
        };
      }
      return { ok: true, ast };
    } catch (err) {
      const e = err;
      return { ok: false, error: e.message, pos: e.pos ?? 0 };
    }
  }
  function collectIdentifiers(ast, out = new Set) {
    switch (ast.kind) {
      case "ident":
        out.add(ast.name);
        break;
      case "unary":
        collectIdentifiers(ast.operand, out);
        break;
      case "binary":
        collectIdentifiers(ast.left, out);
        collectIdentifiers(ast.right, out);
        break;
      case "if":
        collectIdentifiers(ast.cond, out);
        collectIdentifiers(ast.thenBranch, out);
        collectIdentifiers(ast.elseBranch, out);
        break;
      case "set":
        for (const el of ast.elements)
          collectIdentifiers(el, out);
        break;
      case "literal":
        break;
    }
    return out;
  }
  function createEvalBudget(limit = MAX_EVAL_OPS) {
    return { ops: 0, limit, exhausted: false };
  }

  class EvalRuntimeError extends Error {
    code;
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  function tick(budget) {
    budget.ops += 1;
    if (budget.ops > budget.limit) {
      budget.exhausted = true;
      throw new EvalRuntimeError("budget", `AST evaluation budget (${budget.limit} ops) exceeded.`);
    }
  }
  function assertBoolean(v, context) {
    if (typeof v !== "boolean") {
      throw new EvalRuntimeError("type", `${context} expected a boolean, got ${typeof v}.`);
    }
    return v;
  }
  function assertNumber(v, context) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new EvalRuntimeError("type", `${context} expected a finite number, got ${typeof v}.`);
    }
    return v;
  }
  function assertSafeNumberResult(n, op) {
    if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) {
      throw new EvalRuntimeError("overflow", `Arithmetic overflow in "${op}".`);
    }
    return n;
  }
  function valuesEqual(a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b))
        return false;
      const setA = new Set(a.map((x) => `${typeof x}:${String(x)}`));
      const setB = new Set(b.map((x) => `${typeof x}:${String(x)}`));
      if (setA.size !== setB.size)
        return false;
      for (const item of setA) {
        if (!setB.has(item))
          return false;
      }
      return true;
    }
    return a === b;
  }
  function evalAst(ast, state, budget) {
    tick(budget);
    switch (ast.kind) {
      case "literal":
        return ast.value;
      case "ident": {
        if (!Object.prototype.hasOwnProperty.call(state, ast.name)) {
          throw new EvalRuntimeError("unknown_var", `Unknown variable "${ast.name}".`);
        }
        return state[ast.name];
      }
      case "set": {
        const result = [];
        for (const el of ast.elements) {
          const evaluated = evalAst(el, state, budget);
          if (Array.isArray(evaluated)) {
            throw new EvalRuntimeError("type", "Nested sets are not supported in scalar set literals.");
          }
          result.push(evaluated);
        }
        return result;
      }
      case "unary": {
        const val = evalAst(ast.operand, state, budget);
        if (ast.op === "~") {
          return !assertBoolean(val, "Logical negation (~)");
        }
        const num = assertNumber(val, "Unary minus (-)");
        return assertSafeNumberResult(-num, "unary -");
      }
      case "if": {
        const cond = assertBoolean(evalAst(ast.cond, state, budget), "IF condition");
        return cond ? evalAst(ast.thenBranch, state, budget) : evalAst(ast.elseBranch, state, budget);
      }
      case "binary": {
        if (ast.op === "/\\") {
          const left2 = assertBoolean(evalAst(ast.left, state, budget), "Conjunction (/\\)");
          if (!left2)
            return false;
          return assertBoolean(evalAst(ast.right, state, budget), "Conjunction (/\\)");
        }
        if (ast.op === "\\/") {
          const left2 = assertBoolean(evalAst(ast.left, state, budget), "Disjunction (\\/)");
          if (left2)
            return true;
          return assertBoolean(evalAst(ast.right, state, budget), "Disjunction (\\/)");
        }
        if (ast.op === "=>") {
          const left2 = assertBoolean(evalAst(ast.left, state, budget), "Implication (=>)");
          if (!left2)
            return true;
          return assertBoolean(evalAst(ast.right, state, budget), "Implication (=>)");
        }
        const left = evalAst(ast.left, state, budget);
        const right = evalAst(ast.right, state, budget);
        switch (ast.op) {
          case "=":
            return valuesEqual(left, right);
          case "/=":
            return !valuesEqual(left, right);
          case "<":
            return assertNumber(left, "<") < assertNumber(right, "<");
          case "<=":
            return assertNumber(left, "<=") <= assertNumber(right, "<=");
          case ">":
            return assertNumber(left, ">") > assertNumber(right, ">");
          case ">=":
            return assertNumber(left, ">=") >= assertNumber(right, ">=");
          case "+":
            return assertSafeNumberResult(assertNumber(left, "+") + assertNumber(right, "+"), "+");
          case "-":
            return assertSafeNumberResult(assertNumber(left, "-") - assertNumber(right, "-"), "-");
          case "*":
            return assertSafeNumberResult(assertNumber(left, "*") * assertNumber(right, "*"), "*");
          case "\\in": {
            if (Array.isArray(left)) {
              throw new EvalRuntimeError("type", "Left side of \\in must be a scalar value.");
            }
            if (!Array.isArray(right)) {
              throw new EvalRuntimeError("type", "Right side of \\in must be a set literal.");
            }
            return right.some((item) => item === left);
          }
        }
      }
    }
  }
  function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1;i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1;j <= n; j++) {
        const temp = dp[j];
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
        prev = temp;
      }
    }
    return dp[n];
  }
  function findClosestName(name, candidates) {
    let best;
    let bestDist = Infinity;
    const lower = name.toLowerCase();
    for (const cand of candidates) {
      const d = levenshtein(lower, cand.toLowerCase());
      if (d < bestDist) {
        bestDist = d;
        best = cand;
      }
    }
    if (best && bestDist <= Math.max(2, Math.floor(name.length / 2))) {
      return best;
    }
    return;
  }
  function lintModel(model) {
    const diagnostics = [];
    if (!TLA_IDENT_PATTERN.test(model.moduleName)) {
      diagnostics.push({
        severity: "error",
        location: "moduleName",
        message: `Invalid TLA+ module name "${model.moduleName}".`
      });
    }
    if (model.variables.length === 0) {
      diagnostics.push({
        severity: "error",
        location: "variables",
        message: "Model must define at least one state variable."
      });
    }
    const varNames = [];
    const varSet = new Set;
    for (const v of model.variables) {
      if (!TLA_IDENT_PATTERN.test(v.name)) {
        diagnostics.push({
          severity: "error",
          location: `variable:${v.name}`,
          message: `Invalid variable identifier "${v.name}".`
        });
      } else if (varSet.has(v.name)) {
        diagnostics.push({
          severity: "error",
          location: `variable:${v.name}`,
          message: `Duplicate variable "${v.name}".`
        });
      } else {
        varSet.add(v.name);
        varNames.push(v.name);
      }
      if (v.allowedValues && v.allowedValues.length > 0) {
        if (!v.allowedValues.includes(v.initial)) {
          diagnostics.push({
            severity: "warning",
            location: `variable:${v.name}`,
            message: `Initial value ${JSON.stringify(v.initial)} is not in allowedValues for "${v.name}".`
          });
        }
      }
    }
    const checkExpr = (expr, location) => {
      const parsed = parseExpr(expr);
      if (!parsed.ok) {
        diagnostics.push({
          severity: "error",
          location,
          message: parsed.error
        });
        return;
      }
      const refs = collectIdentifiers(parsed.ast);
      for (const ref of refs) {
        if (!varSet.has(ref)) {
          const hint = findClosestName(ref, varNames);
          const diag = {
            severity: "error",
            location,
            message: `Unknown variable "${ref}" referenced in ${location}.`
          };
          if (hint)
            diag.suggestion = `Did you mean "${hint}"?`;
          diagnostics.push(diag);
        }
      }
    };
    if (model.actions.length === 0) {
      diagnostics.push({
        severity: "warning",
        location: "actions",
        message: "Model has no actions; exploration will stop at the initial state."
      });
    }
    const seenActionNames = new Set;
    for (const action of model.actions) {
      if (seenActionNames.has(action.name)) {
        diagnostics.push({
          severity: "error",
          location: `action:${action.name}`,
          message: `Duplicate action name "${action.name}".`
        });
      }
      seenActionNames.add(action.name);
      checkExpr(action.guard, `action:${action.name}.guard`);
      for (const [targetVar, updateExpr] of Object.entries(action.updates)) {
        if (!varSet.has(targetVar)) {
          const hint = findClosestName(targetVar, varNames);
          const diag = {
            severity: "error",
            location: `action:${action.name}.updates.${targetVar}`,
            message: `Action "${action.name}" updates unknown variable "${targetVar}".`
          };
          if (hint)
            diag.suggestion = `Did you mean "${hint}"?`;
          diagnostics.push(diag);
        }
        checkExpr(updateExpr, `action:${action.name}.updates.${targetVar}`);
      }
    }
    const seenInvNames = new Set;
    for (const inv of model.invariants) {
      if (seenInvNames.has(inv.name)) {
        diagnostics.push({
          severity: "warning",
          location: `invariant:${inv.name}`,
          message: `Duplicate invariant name "${inv.name}".`
        });
      }
      seenInvNames.add(inv.name);
      checkExpr(inv.expr, `invariant:${inv.name}`);
    }
    for (const goal of model.goals) {
      checkExpr(goal.expr, `goal:${goal.name}`);
    }
    if (model.terminalExpr && model.terminalExpr.trim().length > 0) {
      checkExpr(model.terminalExpr, "terminalExpr");
    }
    const ok = !diagnostics.some((d) => d.severity === "error");
    return { ok, diagnostics };
  }
  function canonicalStateKey(state, varOrder) {
    return JSON.stringify(varOrder.map((name) => state[name]));
  }
  function computeDiffs(before, after, varOrder) {
    const diffs = [];
    for (const variable of varOrder) {
      if (before[variable] !== after[variable]) {
        diffs.push({
          variable,
          before: before[variable],
          after: after[variable]
        });
      }
    }
    return diffs;
  }
  function getEnabledSteps(model, currentState) {
    const varOrder = model.variables.map((v) => v.name);
    const budget = createEvalBudget(MAX_EVAL_OPS);
    const steps = [];
    for (const action of model.actions) {
      const guardParsed = parseExpr(action.guard);
      if (!guardParsed.ok)
        continue;
      let enabled = false;
      try {
        const val = evalAst(guardParsed.ast, currentState, budget);
        enabled = val === true;
      } catch {
        continue;
      }
      if (!enabled)
        continue;
      const nextState = { ...currentState };
      let failed = false;
      for (const [varName, updateExpr] of Object.entries(action.updates)) {
        const parsed = parseExpr(updateExpr);
        if (!parsed.ok) {
          failed = true;
          break;
        }
        try {
          const val = evalAst(parsed.ast, currentState, budget);
          if (Array.isArray(val)) {
            failed = true;
            break;
          }
          nextState[varName] = val;
        } catch {
          failed = true;
          break;
        }
      }
      if (!failed) {
        steps.push({
          actionId: action.id,
          actionName: action.name,
          nextState,
          diffs: computeDiffs(currentState, nextState, varOrder)
        });
      }
    }
    return steps;
  }
  function exploreModel(model, options) {
    const lint = lintModel(model);
    const maxStatesLimit = Math.min(Math.max(1, Math.floor(model.maxStates || DEFAULT_TLA_STATES)), MAX_TLA_STATES);
    const evalLimit = Math.min(options?.evalLimit ?? MAX_EVAL_OPS, MAX_EVAL_OPS);
    const maxTransitionsLimit = Math.min(options?.maxTransitions ?? MAX_TRANSITIONS, MAX_TRANSITIONS);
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
        warnings: ["Exploration skipped until static lint errors are fixed."],
        stats: {
          statesExplored: 0,
          transitionsExplored: 0,
          evalOpsUsed: 0,
          evalOpsLimit: evalLimit,
          maxStatesLimit
        }
      };
    }
    const compiledActions = model.actions.map((a) => {
      const guard = parseExpr(a.guard);
      const updates = [];
      for (const [variable, expr] of Object.entries(a.updates)) {
        const parsed = parseExpr(expr);
        if (parsed.ok)
          updates.push({ variable, ast: parsed.ast });
      }
      return {
        action: a,
        guardAst: guard.ok ? guard.ast : { kind: "literal", value: false },
        updates
      };
    });
    const compiledInvariants = model.invariants.map((inv) => {
      const parsed = parseExpr(inv.expr);
      return { inv, ast: parsed.ok ? parsed.ast : { kind: "literal", value: true } };
    });
    const compiledGoals = model.goals.map((goal) => {
      const parsed = parseExpr(goal.expr);
      return { goal, ast: parsed.ok ? parsed.ast : { kind: "literal", value: false } };
    });
    const terminalAst = model.terminalExpr && model.terminalExpr.trim().length > 0 ? (() => {
      const parsed = parseExpr(model.terminalExpr);
      return parsed.ok ? parsed.ast : null;
    })() : null;
    const varOrder = model.variables.map((v) => v.name);
    const allowedByVar = new Map;
    for (const v of model.variables) {
      if (v.allowedValues && v.allowedValues.length > 0) {
        allowedByVar.set(v.name, new Set(v.allowedValues));
      }
    }
    const initValues = {};
    for (const v of model.variables) {
      initValues[v.name] = v.initial;
    }
    const budget = createEvalBudget(evalLimit);
    const states = [];
    const transitions = [];
    const keyToIndex = new Map;
    const parentEdge = new Map;
    const enabledActionIds = new Set;
    const firstViolationByInv = new Map;
    const firstGoalById = new Map;
    const deadlocks = [];
    const warnings = [];
    let truncated = false;
    let truncationReason = null;
    const reconstructTrace = (stateId) => {
      const steps = [];
      let cur = stateId;
      let safety = 0;
      while (parentEdge.has(cur) && safety < MAX_TLA_STATES + 5) {
        const link = parentEdge.get(cur);
        steps.push(link.step);
        cur = link.prevStateId;
        safety += 1;
      }
      steps.reverse();
      return steps;
    };
    const createStateNode = (values, depth, isInitial) => {
      const index = states.length;
      const id = `s${index}`;
      const node = {
        id,
        index,
        depth,
        values: { ...values },
        isInitial,
        isTerminal: false,
        isDeadlock: false,
        violatedInvariants: [],
        satisfiedGoals: []
      };
      states.push(node);
      keyToIndex.set(canonicalStateKey(values, varOrder), index);
      return node;
    };
    createStateNode(initValues, 0, true);
    const queue = [0];
    try {
      while (queue.length > 0) {
        const curIdx = queue.shift();
        const curState = states[curIdx];
        if (terminalAst) {
          const isTerm = evalAst(terminalAst, curState.values, budget);
          if (isTerm === true) {
            curState.isTerminal = true;
          }
        }
        for (const [varName, allowed] of allowedByVar.entries()) {
          const val = curState.values[varName];
          if (!allowed.has(val)) {
            const invKey = `typeok:${varName}`;
            curState.violatedInvariants.push(`TypeOK(${varName})`);
            if (!firstViolationByInv.has(invKey)) {
              firstViolationByInv.set(invKey, {
                invariantId: invKey,
                invariantName: `TypeOK(${varName})`,
                stateId: curState.id,
                state: { ...curState.values },
                trace: reconstructTrace(curState.id)
              });
            }
          }
        }
        for (const { inv, ast } of compiledInvariants) {
          const holds = assertBoolean(evalAst(ast, curState.values, budget), `Invariant "${inv.name}"`);
          if (!holds) {
            curState.violatedInvariants.push(inv.name);
            if (!firstViolationByInv.has(inv.id)) {
              firstViolationByInv.set(inv.id, {
                invariantId: inv.id,
                invariantName: inv.name,
                stateId: curState.id,
                state: { ...curState.values },
                trace: reconstructTrace(curState.id)
              });
            }
          }
        }
        for (const { goal, ast } of compiledGoals) {
          const reached = assertBoolean(evalAst(ast, curState.values, budget), `Goal "${goal.name}"`);
          if (reached) {
            curState.satisfiedGoals.push(goal.name);
            if (!firstGoalById.has(goal.id)) {
              firstGoalById.set(goal.id, {
                goalId: goal.id,
                goalName: goal.name,
                reachable: true,
                stateId: curState.id,
                trace: reconstructTrace(curState.id)
              });
            }
          }
        }
        let enabledCount = 0;
        for (const { action, guardAst, updates } of compiledActions) {
          const enabled = assertBoolean(evalAst(guardAst, curState.values, budget), `Guard of "${action.name}"`);
          if (!enabled)
            continue;
          enabledCount += 1;
          enabledActionIds.add(action.id);
          const nextValues = { ...curState.values };
          for (const upd of updates) {
            const val = evalAst(upd.ast, curState.values, budget);
            if (Array.isArray(val)) {
              throw new EvalRuntimeError("type", `Update for "${upd.variable}" in action "${action.name}" produced a set instead of a scalar.`);
            }
            nextValues[upd.variable] = val;
          }
          const key = canonicalStateKey(nextValues, varOrder);
          let targetIdx = keyToIndex.get(key);
          let isBackEdge = false;
          if (targetIdx !== undefined) {
            isBackEdge = true;
          } else {
            if (states.length >= maxStatesLimit) {
              truncated = true;
              truncationReason = truncationReason ?? "max_states";
              continue;
            }
            const created = createStateNode(nextValues, curState.depth + 1, false);
            targetIdx = created.index;
            const diffs = computeDiffs(curState.values, nextValues, varOrder);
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
            });
            queue.push(targetIdx);
          }
          if (transitions.length >= maxTransitionsLimit) {
            truncated = true;
            truncationReason = truncationReason ?? "max_transitions";
            continue;
          }
          const targetState = states[targetIdx];
          transitions.push({
            id: `t${transitions.length}`,
            fromStateId: curState.id,
            toStateId: targetState.id,
            actionId: action.id,
            actionName: action.name,
            diffs: computeDiffs(curState.values, targetState.values, varOrder),
            isBackEdge
          });
        }
        if (enabledCount === 0 && !curState.isTerminal) {
          curState.isDeadlock = true;
          deadlocks.push({
            stateId: curState.id,
            state: { ...curState.values },
            trace: reconstructTrace(curState.id)
          });
        }
      }
    } catch (err) {
      if (err instanceof EvalRuntimeError) {
        if (err.code === "budget") {
          truncated = true;
          truncationReason = "eval_budget";
          warnings.push(`Stopped early: ${err.message}`);
        } else {
          warnings.push(`Runtime evaluation error: ${err.message}`);
        }
      } else {
        warnings.push(`Unexpected exploration error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (truncated) {
      if (truncationReason === "max_states") {
        warnings.push(`State exploration capped at ${maxStatesLimit} states (bounded check).`);
      } else if (truncationReason === "max_transitions") {
        warnings.push(`Transition exploration capped at ${maxTransitionsLimit} transitions (bounded check).`);
      }
    }
    const goals = model.goals.map((g) => {
      const found = firstGoalById.get(g.id);
      if (found)
        return found;
      return {
        goalId: g.id,
        goalName: g.name,
        reachable: false,
        trace: []
      };
    });
    const deadActions = model.actions.filter((a) => !enabledActionIds.has(a.id)).map((a) => ({ actionId: a.id, actionName: a.name }));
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
    };
  }
  function sanitizeTlaIdent(raw, fallback) {
    const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
    if (cleaned.length === 0)
      return fallback;
    return /^[A-Za-z]/.test(cleaned) ? cleaned : `${fallback}_${cleaned}`;
  }
  function formatTlaLiteral(value) {
    if (typeof value === "boolean")
      return value ? "TRUE" : "FALSE";
    if (typeof value === "number")
      return String(value);
    return JSON.stringify(value);
  }
  function formatUnchanged(vars) {
    if (vars.length === 0)
      return "";
    if (vars.length === 1)
      return `UNCHANGED ${vars[0]}`;
    return `UNCHANGED <<${vars.join(", ")}>>`;
  }
  function compileToTla(model) {
    const moduleName = sanitizeTlaIdent(model.moduleName || model.name, "BranchModel");
    const varNames = model.variables.map((v) => v.name);
    const lines = [];
    lines.push(`---- MODULE ${moduleName} ----`);
    lines.push("EXTENDS Integers");
    lines.push("");
    lines.push(`VARIABLES ${varNames.join(", ")}`);
    lines.push("");
    lines.push(`vars == <<${varNames.join(", ")}>>`);
    lines.push("");
    lines.push("Init ==");
    if (model.variables.length === 0) {
      lines.push("  TRUE");
    } else {
      for (const v of model.variables) {
        lines.push(`  /\\ ${v.name} = ${formatTlaLiteral(v.initial)}`);
      }
    }
    lines.push("");
    const actionIdents = [];
    const usedIdents = new Set(["Init", "Next", "Spec", "vars", "TypeOK"]);
    for (let i = 0;i < model.actions.length; i++) {
      const action = model.actions[i];
      let ident = sanitizeTlaIdent(action.name, `Action${i + 1}`);
      while (usedIdents.has(ident)) {
        ident = `${ident}_${i + 1}`;
      }
      usedIdents.add(ident);
      actionIdents.push(ident);
      const updatedVars = new Set(Object.keys(action.updates));
      const unchangedVars = varNames.filter((v) => !updatedVars.has(v));
      lines.push(`${ident} ==`);
      lines.push(`  /\\ (${action.guard.trim() || "TRUE"})`);
      for (const [varName, expr] of Object.entries(action.updates)) {
        lines.push(`  /\\ ${varName}' = ${expr.trim()}`);
      }
      if (unchangedVars.length > 0) {
        lines.push(`  /\\ ${formatUnchanged(unchangedVars)}`);
      }
      lines.push("");
    }
    lines.push("Next ==");
    if (actionIdents.length === 0) {
      lines.push("  UNCHANGED vars");
    } else {
      for (const ident of actionIdents) {
        lines.push(`  \\/ ${ident}`);
      }
    }
    lines.push("");
    lines.push("Spec == Init /\\ [][Next]_vars");
    lines.push("");
    const constrainedVars = model.variables.filter((v) => v.allowedValues && v.allowedValues.length > 0);
    const cfgInvariants = [];
    if (constrainedVars.length > 0) {
      lines.push("TypeOK ==");
      for (const v of constrainedVars) {
        const setLit = `{${v.allowedValues.map(formatTlaLiteral).join(", ")}}`;
        lines.push(`  /\\ ${v.name} \\in ${setLit}`);
      }
      lines.push("");
      cfgInvariants.push("TypeOK");
    }
    for (let i = 0;i < model.invariants.length; i++) {
      const inv = model.invariants[i];
      let ident = sanitizeTlaIdent(inv.name, `Invariant${i + 1}`);
      while (usedIdents.has(ident)) {
        ident = `${ident}_${i + 1}`;
      }
      usedIdents.add(ident);
      cfgInvariants.push(ident);
      lines.push(`${ident} == ${inv.expr.trim()}`);
    }
    if (model.invariants.length > 0) {
      lines.push("");
    }
    lines.push("====");
    const cfgLines = ["SPECIFICATION Spec"];
    for (const invName of cfgInvariants) {
      cfgLines.push(`INVARIANT ${invName}`);
    }
    return {
      moduleName,
      tlaFileName: `${moduleName}.tla`,
      cfgFileName: `${moduleName}.cfg`,
      tla: lines.join(`
`) + `
`,
      cfg: cfgLines.join(`
`) + `
`
    };
  }

  // plugins/branch-map/src/layout.ts
  var MIND_NODE_WIDTH = 200;
  var MIND_NODE_HEIGHT = 64;
  var MIND_H_GAP = 64;
  var MIND_V_GAP = 22;
  var MIND_PADDING = 36;
  function layoutMindMap(nodes, links, collapsedIds = new Set) {
    if (nodes.length === 0) {
      return { nodes: [], edges: [], crossLinks: [], width: 320, height: 200 };
    }
    const byId = new Map;
    const childrenMap = new Map;
    const roots = [];
    for (const node of nodes) {
      byId.set(node.id, node);
    }
    for (const node of nodes) {
      if (node.parentId === null || !byId.has(node.parentId)) {
        roots.push(node);
      } else {
        const list = childrenMap.get(node.parentId) ?? [];
        list.push(node);
        childrenMap.set(node.parentId, list);
      }
    }
    const countDescendants = (id, visited = new Set) => {
      if (visited.has(id))
        return 0;
      visited.add(id);
      const kids = childrenMap.get(id) ?? [];
      let count = kids.length;
      for (const k of kids) {
        count += countDescendants(k.id, visited);
      }
      return count;
    };
    const subtreeHeight = new Map;
    const computeHeight = (id, visited = new Set) => {
      if (visited.has(id))
        return MIND_NODE_HEIGHT;
      visited.add(id);
      const kids = collapsedIds.has(id) ? [] : childrenMap.get(id) ?? [];
      if (kids.length === 0) {
        subtreeHeight.set(id, MIND_NODE_HEIGHT);
        return MIND_NODE_HEIGHT;
      }
      let total = 0;
      for (let i = 0;i < kids.length; i++) {
        if (i > 0)
          total += MIND_V_GAP;
        total += computeHeight(kids[i].id, visited);
      }
      const h = Math.max(MIND_NODE_HEIGHT, total);
      subtreeHeight.set(id, h);
      return h;
    };
    for (const root of roots) {
      computeHeight(root.id);
    }
    const positioned = [];
    const posById = new Map;
    const edges = [];
    const placeSubtree = (node, depth, topY, visited = new Set) => {
      if (visited.has(node.id))
        return;
      visited.add(node.id);
      const allChildren = childrenMap.get(node.id) ?? [];
      const isCollapsed = collapsedIds.has(node.id);
      const visibleChildren = isCollapsed ? [] : allChildren;
      const h = subtreeHeight.get(node.id) ?? MIND_NODE_HEIGHT;
      const x = MIND_PADDING + depth * (MIND_NODE_WIDTH + MIND_H_GAP);
      const y = topY + (h - MIND_NODE_HEIGHT) / 2;
      const entry = {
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
      };
      positioned.push(entry);
      posById.set(node.id, entry);
      if (visibleChildren.length > 0) {
        let childTop = topY;
        let childrenTotal = 0;
        for (let i = 0;i < visibleChildren.length; i++) {
          if (i > 0)
            childrenTotal += MIND_V_GAP;
          childrenTotal += subtreeHeight.get(visibleChildren[i].id) ?? MIND_NODE_HEIGHT;
        }
        childTop = topY + (h - childrenTotal) / 2;
        for (const child of visibleChildren) {
          const ch = subtreeHeight.get(child.id) ?? MIND_NODE_HEIGHT;
          placeSubtree(child, depth + 1, childTop, visited);
          const childPos = posById.get(child.id);
          if (childPos) {
            edges.push({
              fromId: node.id,
              toId: child.id,
              x1: entry.x + entry.width,
              y1: entry.y + entry.height / 2,
              x2: childPos.x,
              y2: childPos.y + childPos.height / 2
            });
          }
          childTop += ch + MIND_V_GAP;
        }
      }
    };
    let cursorY = MIND_PADDING;
    for (let i = 0;i < roots.length; i++) {
      if (i > 0)
        cursorY += MIND_V_GAP * 2;
      const rh = subtreeHeight.get(roots[i].id) ?? MIND_NODE_HEIGHT;
      placeSubtree(roots[i], 0, cursorY);
      cursorY += rh;
    }
    const crossLinks = [];
    for (const link of links) {
      const from = posById.get(link.fromId);
      const to = posById.get(link.toId);
      if (!from || !to)
        continue;
      crossLinks.push({
        link,
        x1: from.x + from.width / 2,
        y1: from.y + from.height / 2,
        x2: to.x + to.width / 2,
        y2: to.y + to.height / 2
      });
    }
    let maxX = 0;
    let maxY = 0;
    for (const p of positioned) {
      if (p.x + p.width > maxX)
        maxX = p.x + p.width;
      if (p.y + p.height > maxY)
        maxY = p.y + p.height;
    }
    return {
      nodes: positioned,
      edges,
      crossLinks,
      width: Math.max(360, maxX + MIND_PADDING),
      height: Math.max(240, maxY + MIND_PADDING)
    };
  }
  var STATE_NODE_WIDTH = 176;
  var STATE_NODE_HEIGHT = 76;
  var STATE_H_GAP = 86;
  var STATE_V_GAP = 28;
  var STATE_PADDING = 36;
  function layoutStateGraph(report) {
    if (report.states.length === 0) {
      return { nodes: [], edges: [], width: 320, height: 200 };
    }
    const layers = new Map;
    let maxDepth = 0;
    for (const s of report.states) {
      if (s.depth > maxDepth)
        maxDepth = s.depth;
      const arr = layers.get(s.depth) ?? [];
      arr.push(s);
      layers.set(s.depth, arr);
    }
    let maxLayerHeight = 0;
    for (const list of layers.values()) {
      const h = list.length * STATE_NODE_HEIGHT + Math.max(0, list.length - 1) * STATE_V_GAP;
      if (h > maxLayerHeight)
        maxLayerHeight = h;
    }
    const positioned = [];
    const posById = new Map;
    for (let depth = 0;depth <= maxDepth; depth++) {
      const list = layers.get(depth) ?? [];
      const layerHeight = list.length * STATE_NODE_HEIGHT + Math.max(0, list.length - 1) * STATE_V_GAP;
      const startY = STATE_PADDING + (maxLayerHeight - layerHeight) / 2;
      for (let row = 0;row < list.length; row++) {
        const state = list[row];
        const x = STATE_PADDING + depth * (STATE_NODE_WIDTH + STATE_H_GAP);
        const y = startY + row * (STATE_NODE_HEIGHT + STATE_V_GAP);
        const entry = {
          id: state.id,
          state,
          x,
          y,
          width: STATE_NODE_WIDTH,
          height: STATE_NODE_HEIGHT
        };
        positioned.push(entry);
        posById.set(state.id, entry);
      }
    }
    const pairCounts = new Map;
    const edges = [];
    for (const tr of report.transitions) {
      const from = posById.get(tr.fromStateId);
      const to = posById.get(tr.toStateId);
      if (!from || !to)
        continue;
      const key = `${tr.fromStateId}->${tr.toStateId}`;
      const seen = pairCounts.get(key) ?? 0;
      pairCounts.set(key, seen + 1);
      const isSelfLoop = tr.fromStateId === tr.toStateId;
      const curveOffset = isSelfLoop ? 28 + seen * 18 : tr.isBackEdge ? -(32 + seen * 20) : seen === 0 ? 0 : (seen % 2 === 1 ? 1 : -1) * Math.ceil(seen / 2) * 22;
      edges.push({
        transition: tr,
        x1: isSelfLoop ? from.x + from.width / 2 : from.x + from.width,
        y1: isSelfLoop ? from.y : from.y + from.height / 2,
        x2: isSelfLoop ? to.x + to.width / 2 : to.x,
        y2: isSelfLoop ? to.y : to.y + to.height / 2,
        isSelfLoop,
        isBackEdge: tr.isBackEdge,
        curveOffset
      });
    }
    let maxX = 0;
    let maxY = 0;
    for (const p of positioned) {
      if (p.x + p.width > maxX)
        maxX = p.x + p.width;
      if (p.y + p.height > maxY)
        maxY = p.y + p.height;
    }
    return {
      nodes: positioned,
      edges,
      width: Math.max(360, maxX + STATE_PADDING),
      height: Math.max(240, maxY + STATE_PADDING * 2)
    };
  }

  // plugins/branch-map/src/panel/app.ts
  var SVG_NS = "http://www.w3.org/2000/svg";
  var VIEW_STORAGE_KEY = "branch-map:view-state";
  function defaultViewState() {
    return {
      panX: 20,
      panY: 20,
      zoom: 1,
      tlaPanX: 20,
      tlaPanY: 20,
      tlaZoom: 1,
      collapsedIds: [],
      selectedNodeId: "n-root",
      selectedModelId: null,
      activeLens: "counterexample",
      indexOpen: true,
      indexFilter: "all",
      editorOpen: false,
      editorTab: "variables"
    };
  }
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className)
      node.className = className;
    if (text !== undefined)
      node.textContent = text;
    return node;
  }
  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined)
      node.textContent = text;
    return node;
  }
  function truncateText(text, maxChars) {
    if (text.length <= maxChars)
      return text;
    return text.slice(0, Math.max(1, maxChars - 1)) + "…";
  }
  function formatDiffSummary(diffs) {
    if (diffs.length === 0)
      return "unchanged";
    return diffs.map((d) => `${d.variable}: ${JSON.stringify(d.before)}→${JSON.stringify(d.after)}`).join(", ");
  }
  function parseScalarInput(raw) {
    const trimmed = raw.trim();
    if (trimmed === "TRUE" || trimmed === "true")
      return true;
    if (trimmed === "FALSE" || trimmed === "false")
      return false;
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n))
        return n;
    }
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string")
          return parsed;
      } catch {}
    }
    return trimmed;
  }
  function formatScalarForInput(val) {
    if (typeof val === "boolean")
      return val ? "TRUE" : "FALSE";
    return String(val);
  }
  function cloneModel(model) {
    const cloned = {
      id: model.id,
      name: model.name,
      moduleName: model.moduleName,
      variables: model.variables.map((v) => {
        const nextVar = { name: v.name, initial: v.initial };
        if (v.allowedValues !== undefined)
          nextVar.allowedValues = [...v.allowedValues];
        return nextVar;
      }),
      actions: model.actions.map((a) => {
        const nextAct = {
          id: a.id,
          name: a.name,
          guard: a.guard,
          updates: { ...a.updates }
        };
        if (a.sourceNodeId !== undefined)
          nextAct.sourceNodeId = a.sourceNodeId;
        return nextAct;
      }),
      invariants: model.invariants.map((f) => ({ id: f.id, name: f.name, expr: f.expr })),
      goals: model.goals.map((f) => ({ id: f.id, name: f.name, expr: f.expr })),
      maxStates: model.maxStates
    };
    if (model.sourceNodeId !== undefined)
      cloned.sourceNodeId = model.sourceNodeId;
    if (model.terminalExpr !== undefined)
      cloned.terminalExpr = model.terminalExpr;
    return cloned;
  }

  class BranchMapPanel {
    root;
    orca;
    boards = [];
    activeSlug = null;
    board = null;
    history = null;
    viewMap = {};
    view = defaultViewState();
    syncState = "syncing";
    toast = null;
    promptPreview = null;
    showNewBoardSheet = false;
    showNewModelSheet = false;
    pulsingNodeIds = new Set;
    pulseTimers = new Map;
    saveViewTimer = null;
    visibilityTimer = null;
    modelReports = new Map;
    debuggerModelId = null;
    debugHistory = [];
    mindSvgHost = null;
    stateSvgHost = null;
    constructor(root, orca) {
      this.root = root;
      this.orca = orca;
    }
    async init() {
      this.orca.on("theme", ({ colorScheme }) => {
        document.documentElement.classList.toggle("light", colorScheme === "light");
        document.documentElement.classList.toggle("dark", colorScheme === "dark");
      });
      this.orca.plugin.on("boards.changed", (payload) => {
        this.boards = payload.boards;
        this.activeSlug = payload.activeSlug;
        this.render();
      });
      this.orca.plugin.on("board.changed", (payload) => {
        if (!this.board || payload.slug === this.board.id) {
          const isExternal = payload.source === "external";
          this.applyIncomingBoard(payload.board, payload.changedNodeIds ?? [], isExternal);
        }
      });
      document.addEventListener("visibilitychange", () => {
        this.notifyVisibility(!document.hidden);
      });
      window.addEventListener("pagehide", () => {
        this.notifyVisibility(false);
      });
      await this.loadViewMap();
      await this.notifyVisibility(!document.hidden);
      this.visibilityTimer = setInterval(() => {
        if (!document.hidden) {
          this.notifyVisibility(true);
        }
      }, 20000);
      await this.loadInitialBoard();
    }
    async notifyVisibility(visible) {
      try {
        await this.orca.plugin.request("panel.visibility", {
          visible: Boolean(visible),
          activeSlug: this.board?.id ?? this.activeSlug ?? null
        });
      } catch {}
    }
    async loadViewMap() {
      try {
        const stored = await this.orca.storage.get(VIEW_STORAGE_KEY);
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          this.viewMap = stored;
        }
      } catch {
        this.viewMap = {};
      }
    }
    restoreViewForBoard(board) {
      const saved = this.viewMap[board.id];
      this.view = saved ? { ...defaultViewState(), ...saved } : defaultViewState();
      if (!this.view.selectedNodeId || !board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
        this.view.selectedNodeId = board.nodes[0]?.id ?? null;
      }
      if (!this.view.selectedModelId || !board.tlaModels.some((m) => m.id === this.view.selectedModelId)) {
        this.view.selectedModelId = board.tlaModels[0]?.id ?? null;
      }
    }
    schedulePersistView() {
      if (!this.board)
        return;
      this.viewMap[this.board.id] = { ...this.view };
      if (this.saveViewTimer)
        clearTimeout(this.saveViewTimer);
      this.saveViewTimer = setTimeout(() => {
        this.saveViewTimer = null;
        this.orca.storage.set(VIEW_STORAGE_KEY, sanitizeJsonPayload(this.viewMap)).catch(() => {});
      }, 200);
    }
    setToast(kind, text) {
      this.toast = { kind, text };
      this.render();
    }
    async loadInitialBoard() {
      this.syncState = "syncing";
      this.render();
      try {
        const list = await this.orca.plugin.request("boards.list");
        this.boards = list.boards;
        this.activeSlug = list.activeSlug;
        const loadInput = list.activeSlug ? { slug: list.activeSlug } : {};
        const loaded = await this.orca.plugin.request("board.load", loadInput);
        this.activeSlug = loaded.activeSlug;
        this.setBoard(loaded.board, true);
        const refreshedList = await this.orca.plugin.request("boards.list");
        this.boards = refreshedList.boards;
        this.syncState = "live";
        this.render();
      } catch (err) {
        this.syncState = "error";
        this.setToast("error", `Failed to load board: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    async switchBoard(slug) {
      this.syncState = "syncing";
      this.render();
      try {
        const res = await this.orca.plugin.request("board.setActive", { slug });
        this.activeSlug = res.activeSlug;
        this.setBoard(res.board, true);
        this.syncState = "live";
        this.render();
      } catch (err) {
        this.syncState = "error";
        this.setToast("error", `Unable to switch board: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setBoard(board, resetHistory) {
      this.board = board;
      if (resetHistory || !this.history) {
        this.history = createHistory(board, 40);
      } else if (this.history.present.revision !== board.revision) {
        this.history = pushHistory(this.history, board);
      }
      this.restoreViewForBoard(board);
      this.recomputeReports();
      this.resetDebuggerIfNeeded();
    }
    applyIncomingBoard(board, changedNodeIds, isExternal) {
      const prevRev = this.board?.revision;
      this.board = board;
      if (!this.history || this.history.present.id !== board.id) {
        this.history = createHistory(board, 40);
      } else if (prevRev !== board.revision) {
        this.history = pushHistory(this.history, board);
      }
      if (!this.view.selectedNodeId || !board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
        this.view.selectedNodeId = board.nodes[0]?.id ?? null;
      }
      if (!this.view.selectedModelId || !board.tlaModels.some((m) => m.id === this.view.selectedModelId)) {
        this.view.selectedModelId = board.tlaModels[0]?.id ?? null;
      }
      if (isExternal && changedNodeIds.length > 0) {
        for (const id of changedNodeIds) {
          this.triggerNodePulse(id);
        }
        this.toast = {
          kind: "info",
          text: `Live sync: updated ${changedNodeIds.length} branch${changedNodeIds.length === 1 ? "" : "es"} (rev ${board.revision}).`
        };
      }
      this.recomputeReports();
      this.resetDebuggerIfNeeded();
      this.syncState = "live";
      this.render();
    }
    triggerNodePulse(nodeId) {
      this.pulsingNodeIds.add(nodeId);
      const existing = this.pulseTimers.get(nodeId);
      if (existing)
        clearTimeout(existing);
      const timer = setTimeout(() => {
        this.pulsingNodeIds.delete(nodeId);
        this.pulseTimers.delete(nodeId);
        this.render();
      }, 3000);
      this.pulseTimers.set(nodeId, timer);
    }
    recomputeReports() {
      this.modelReports.clear();
      if (!this.board)
        return;
      for (const model of this.board.tlaModels) {
        this.modelReports.set(model.id, exploreModel(model));
      }
    }
    getSelectedModel() {
      if (!this.board || !this.view.selectedModelId)
        return null;
      return this.board.tlaModels.find((m) => m.id === this.view.selectedModelId) ?? null;
    }
    resetDebuggerIfNeeded(force = false) {
      const model = this.getSelectedModel();
      if (!model) {
        this.debuggerModelId = null;
        this.debugHistory = [];
        return;
      }
      if (force || this.debuggerModelId !== model.id || this.debugHistory.length === 0) {
        const initState = {};
        for (const v of model.variables)
          initState[v.name] = v.initial;
        this.debuggerModelId = model.id;
        this.debugHistory = [{ actionName: "Init", diffs: [], state: initState }];
      }
    }
    async runOps(ops, successMsg) {
      if (!this.board)
        return false;
      this.syncState = "syncing";
      this.render();
      try {
        const cleanOps = sanitizeJsonPayload(ops);
        const res = await this.orca.plugin.request("board.applyOps", {
          slug: this.board.id,
          expectedRevision: this.board.revision,
          ops: cleanOps
        });
        this.board = res.board;
        this.history = this.history ? pushHistory(this.history, res.board) : createHistory(res.board, 40);
        if (!this.board.nodes.some((n) => n.id === this.view.selectedNodeId)) {
          this.view.selectedNodeId = this.board.nodes[0]?.id ?? null;
        }
        if (!this.board.tlaModels.some((m) => m.id === this.view.selectedModelId)) {
          this.view.selectedModelId = this.board.tlaModels[0]?.id ?? null;
        }
        this.recomputeReports();
        this.resetDebuggerIfNeeded(res.changedModelIds.length > 0);
        this.syncState = "live";
        if (successMsg)
          this.toast = { kind: "success", text: successMsg };
        this.schedulePersistView();
        this.render();
        return true;
      } catch (err) {
        const code = err?.code;
        if (code === "conflict") {
          this.toast = {
            kind: "error",
            text: "Board changed externally (revision conflict). Reloading latest snapshot…"
          };
          await this.loadInitialBoard();
        } else {
          this.syncState = "error";
          this.setToast("error", err instanceof Error ? err.message : String(err));
        }
        return false;
      }
    }
    async applyHistoryBoard(target) {
      if (!this.board)
        return;
      const ops = [];
      if (target.title !== this.board.title)
        ops.push({ op: "setTitle", title: target.title });
      if (target.mode !== this.board.mode)
        ops.push({ op: "setMode", mode: target.mode });
      const curNodeIds = new Set(this.board.nodes.map((n) => n.id));
      const targetNodeIds = new Set(target.nodes.map((n) => n.id));
      const remaining = target.nodes.filter((n) => !curNodeIds.has(n.id));
      let guard = 0;
      while (remaining.length > 0 && guard < 1000) {
        guard++;
        const idx = remaining.findIndex((n2) => n2.parentId !== null && (curNodeIds.has(n2.parentId) || !remaining.some((r) => r.id === n2.parentId)));
        if (idx < 0)
          break;
        const n = remaining.splice(idx, 1)[0];
        if (n.parentId !== null) {
          ops.push({
            op: "addNode",
            id: n.id,
            parentId: n.parentId,
            label: n.label,
            summary: n.summary,
            kind: n.kind,
            source: n.source
          });
          curNodeIds.add(n.id);
        }
      }
      const curNodeMap = new Map(this.board.nodes.map((n) => [n.id, n]));
      for (const tn of target.nodes) {
        const cn = curNodeMap.get(tn.id);
        if (!cn)
          continue;
        if (cn.parentId !== tn.parentId && tn.parentId !== null) {
          ops.push({ op: "reparentNode", id: tn.id, newParentId: tn.parentId });
        }
        if (cn.label !== tn.label || cn.summary !== tn.summary || cn.kind !== tn.kind) {
          ops.push({
            op: "updateNode",
            id: tn.id,
            label: tn.label,
            summary: tn.summary,
            kind: tn.kind
          });
        }
      }
      const toDelete = this.board.nodes.filter((n) => !targetNodeIds.has(n.id) && n.parentId !== null);
      for (const dn of toDelete.reverse()) {
        ops.push({ op: "deleteNode", id: dn.id, deleteSubtree: false });
      }
      const targetModelIds = new Set(target.tlaModels.map((m) => m.id));
      for (const tm of target.tlaModels) {
        const cm = this.board.tlaModels.find((m) => m.id === tm.id);
        if (!cm || JSON.stringify(cm) !== JSON.stringify(tm)) {
          ops.push({ op: "upsertTlaModel", model: tm });
        }
      }
      for (const cm of this.board.tlaModels) {
        if (!targetModelIds.has(cm.id)) {
          ops.push({ op: "deleteTlaModel", modelId: cm.id });
        }
      }
      if (ops.length === 0)
        return;
      try {
        const cleanOps = sanitizeJsonPayload(ops);
        const res = await this.orca.plugin.request("board.applyOps", {
          slug: this.board.id,
          expectedRevision: this.board.revision,
          ops: cleanOps
        });
        this.board = res.board;
        this.recomputeReports();
        this.resetDebuggerIfNeeded(true);
        this.render();
      } catch (err) {
        this.setToast("error", `History step failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    async handleUndo() {
      if (!this.history || !canUndo(this.history))
        return;
      const next = undoHistory(this.history);
      this.history = next;
      await this.applyHistoryBoard(next.present);
    }
    async handleRedo() {
      if (!this.history || !canRedo(this.history))
        return;
      const next = redoHistory(this.history);
      this.history = next;
      await this.applyHistoryBoard(next.present);
    }
    async copyText(text, label) {
      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (copied) {
        this.promptPreview = text;
        this.setToast("success", `${label} copied to clipboard.`);
      } else {
        this.promptPreview = text;
        this.setToast("info", `${label} ready below (select & copy).`);
      }
    }
    async exportTlaFile(kind) {
      const model = this.getSelectedModel();
      if (!this.board || !model)
        return;
      const bundle = compileToTla(model);
      const fileName = kind === "tla" ? bundle.tlaFileName : bundle.cfgFileName;
      const content = kind === "tla" ? bundle.tla : bundle.cfg;
      if (this.orca.files && typeof this.orca.files.saveAs === "function") {
        try {
          const res = await this.orca.files.saveAs({
            suggestedName: fileName,
            mimeType: "text/plain",
            data: content
          });
          if (res.status === "saved") {
            this.setToast("success", `Saved ${fileName}.`);
            return;
          }
          this.setToast("info", `Save cancelled for ${fileName}.`);
          return;
        } catch {}
      }
      await this.copyText(content, fileName);
    }
    centerOnMindNode(nodeId, layout) {
      const target = layout.nodes.find((n) => n.id === nodeId);
      if (!target || !this.mindSvgHost)
        return;
      const rect = this.mindSvgHost.getBoundingClientRect();
      const cx = target.x + target.width / 2;
      const cy = target.y + target.height / 2;
      this.view.panX = rect.width / 2 - cx * this.view.zoom;
      this.view.panY = rect.height / 2 - cy * this.view.zoom;
      this.schedulePersistView();
      this.render();
    }
    async promoteBranchToTla(node) {
      if (!this.board)
        return;
      const modelId = `m-${node.id.replace(/[^a-zA-Z0-9_-]/g, "")}-${this.board.tlaModels.length + 1}`;
      const modName = toTlaModuleName(node.label);
      const children = this.board.nodes.filter((n) => n.parentId === node.id);
      const actions = children.length > 0 ? children.slice(0, 6).map((c, idx) => ({
        id: `act-${idx + 1}`,
        name: toTlaModuleName(c.label) || `Step${idx + 1}`,
        guard: 'phase = "start"',
        updates: { phase: `"${c.id}"`, steps: "steps + 1" },
        sourceNodeId: c.id
      })) : [
        {
          id: "act-progress",
          name: "Advance",
          guard: 'phase = "start"',
          updates: { phase: '"done"', steps: "steps + 1" }
        }
      ];
      const allowedPhases = [
        "start",
        ...children.length > 0 ? children.slice(0, 6).map((c) => c.id) : ["done"]
      ];
      const newModel = {
        id: modelId,
        name: node.label,
        moduleName: modName,
        sourceNodeId: node.id,
        variables: [
          { name: "phase", initial: "start", allowedValues: allowedPhases },
          { name: "steps", initial: 0, allowedValues: [0, 1, 2, 3, 4] }
        ],
        actions,
        invariants: [
          { id: "inv-steps", name: "BoundedSteps", expr: "steps <= 4" }
        ],
        goals: [
          {
            id: "goal-left-start",
            name: "ProgressMade",
            expr: 'phase /= "start"'
          }
        ],
        terminalExpr: 'phase /= "start"',
        maxStates: DEFAULT_TLA_STATES
      };
      const ok = await this.runOps([
        { op: "upsertTlaModel", model: newModel },
        { op: "setMode", mode: "tla" }
      ], `Promoted "${node.label}" to TLA+ model "${modName}".`);
      if (ok) {
        this.view.selectedModelId = modelId;
        this.view.activeLens = "counterexample";
        this.resetDebuggerIfNeeded(true);
        this.schedulePersistView();
        this.render();
      }
    }
    render() {
      const frag = document.createDocumentFragment();
      frag.appendChild(this.renderTopBar());
      if (this.toast) {
        const bar = el("div", `bm-toast ${this.toast.kind}`);
        bar.appendChild(el("span", undefined, this.toast.text));
        const closeBtn = el("button", "bm-btn bm-btn-sm", "×");
        closeBtn.addEventListener("click", () => {
          this.toast = null;
          this.render();
        });
        bar.appendChild(closeBtn);
        frag.appendChild(bar);
      }
      if (this.showNewBoardSheet) {
        frag.appendChild(this.renderNewBoardSheet());
      }
      if (this.promptPreview) {
        frag.appendChild(this.renderPromptPreview());
      }
      if (!this.board) {
        frag.appendChild(el("div", "bm-empty", "Loading Branch Map…"));
      } else if (this.board.mode === "mindmap") {
        frag.appendChild(this.renderMindMapView(this.board));
      } else {
        frag.appendChild(this.renderTlaView(this.board));
      }
      this.root.replaceChildren(frag);
    }
    renderTopBar() {
      const bar = el("div", "bm-topbar");
      const picker = el("select", "bm-select bm-board-select");
      picker.setAttribute("aria-label", "Select board");
      for (const b of this.boards) {
        const opt = el("option", undefined, `${b.title} (${b.nodeCount})`);
        opt.value = b.id;
        if (this.board && b.id === this.board.id)
          opt.selected = true;
        picker.appendChild(opt);
      }
      picker.addEventListener("change", () => {
        if (picker.value)
          this.switchBoard(picker.value);
      });
      bar.appendChild(picker);
      const newBtn = el("button", "bm-btn", "+ New Board");
      newBtn.addEventListener("click", () => {
        this.showNewBoardSheet = !this.showNewBoardSheet;
        this.render();
      });
      bar.appendChild(newBtn);
      const seg = el("div", "bm-segmented");
      const mindBtn = el("button", `bm-seg-btn${this.board?.mode === "mindmap" ? " active" : ""}`, "Mind Map");
      mindBtn.addEventListener("click", () => {
        if (this.board && this.board.mode !== "mindmap") {
          this.runOps([{ op: "setMode", mode: "mindmap" }]);
        }
      });
      const tlaBtn = el("button", `bm-seg-btn${this.board?.mode === "tla" ? " active" : ""}`, `TLA+${this.board && this.board.tlaModels.length > 0 ? ` (${this.board.tlaModels.length})` : ""}`);
      tlaBtn.addEventListener("click", () => {
        if (this.board && this.board.mode !== "tla") {
          this.runOps([{ op: "setMode", mode: "tla" }]);
        }
      });
      seg.appendChild(mindBtn);
      seg.appendChild(tlaBtn);
      bar.appendChild(seg);
      const undoBtn = el("button", "bm-btn bm-btn-sm", "↶");
      undoBtn.title = "Undo";
      undoBtn.disabled = !this.history || !canUndo(this.history);
      undoBtn.addEventListener("click", () => void this.handleUndo());
      bar.appendChild(undoBtn);
      const redoBtn = el("button", "bm-btn bm-btn-sm", "↷");
      redoBtn.title = "Redo";
      redoBtn.disabled = !this.history || !canRedo(this.history);
      redoBtn.addEventListener("click", () => void this.handleRedo());
      bar.appendChild(redoBtn);
      bar.appendChild(el("div", "bm-spacer"));
      const pill = el("div", "bm-sync-pill");
      const dot = el("span", `bm-sync-dot${this.syncState === "syncing" ? " syncing" : this.syncState === "error" ? " error" : ""}`);
      pill.appendChild(dot);
      pill.appendChild(el("span", undefined, this.board ? `rev ${this.board.revision}` : this.syncState));
      bar.appendChild(pill);
      return bar;
    }
    renderNewBoardSheet() {
      const sheet = el("div", "bm-sheet");
      sheet.appendChild(el("strong", undefined, "Create New Brainstorm Board"));
      const row = el("div", "bm-row");
      const titleInput = el("input", "bm-input");
      titleInput.placeholder = "Board title (e.g. Auth Session Flow)";
      titleInput.style.flex = "1";
      row.appendChild(titleInput);
      const templateSel = el("select", "bm-select");
      for (const [val, lbl] of [
        ["blank", "Blank Mind Map"],
        ["retry-queue", "Starter: Retry Queue (TLA+)"],
        ["worker-lock", "Starter: Worker Lock (TLA+)"]
      ]) {
        const opt = el("option", undefined, lbl);
        opt.value = val;
        templateSel.appendChild(opt);
      }
      row.appendChild(templateSel);
      const createBtn = el("button", "bm-btn bm-btn-primary", "Create");
      createBtn.addEventListener("click", async () => {
        const title = titleInput.value.trim();
        if (!title) {
          this.setToast("error", "Please enter a board title.");
          return;
        }
        try {
          const res = await this.orca.plugin.request("board.create", {
            title,
            template: templateSel.value
          });
          this.boards = res.boards;
          this.activeSlug = res.activeSlug;
          this.showNewBoardSheet = false;
          this.setBoard(res.board, true);
          this.setToast("success", `Created board "${res.board.id}".`);
        } catch (err) {
          this.setToast("error", err instanceof Error ? err.message : String(err));
        }
      });
      row.appendChild(createBtn);
      const cancelBtn = el("button", "bm-btn", "Cancel");
      cancelBtn.addEventListener("click", () => {
        this.showNewBoardSheet = false;
        this.render();
      });
      row.appendChild(cancelBtn);
      sheet.appendChild(row);
      return sheet;
    }
    renderPromptPreview() {
      const sheet = el("div", "bm-sheet");
      const head = el("div", "bm-drawer-header");
      head.appendChild(el("strong", undefined, "Agent Focus Prompt (Ancestry Breadcrumb)"));
      const closeBtn = el("button", "bm-btn bm-btn-sm", "Close");
      closeBtn.addEventListener("click", () => {
        this.promptPreview = null;
        this.render();
      });
      head.appendChild(closeBtn);
      sheet.appendChild(head);
      const area = el("textarea", "bm-textarea bm-code");
      area.rows = 5;
      area.readOnly = true;
      area.value = this.promptPreview ?? "";
      sheet.appendChild(area);
      return sheet;
    }
    renderMindMapView(board) {
      const container = el("div", "bm-tla-wrap");
      const collapsedSet = new Set(this.view.collapsedIds);
      const layout = layoutMindMap(board.nodes, board.links, collapsedSet);
      const main = el("div", "bm-main");
      if (this.view.indexOpen) {
        main.appendChild(this.renderQuickBranchIndex(board, layout));
      }
      const canvasWrap = el("div", "bm-canvas-wrap");
      this.mindSvgHost = canvasWrap;
      const leftControls = el("div", "bm-canvas-controls-left");
      const toggleIdxBtn = el("button", "bm-btn bm-btn-sm", this.view.indexOpen ? "◧ Hide Index" : "◧ Index");
      toggleIdxBtn.addEventListener("click", () => {
        this.view.indexOpen = !this.view.indexOpen;
        this.schedulePersistView();
        this.render();
      });
      leftControls.appendChild(toggleIdxBtn);
      canvasWrap.appendChild(leftControls);
      const controls = el("div", "bm-canvas-controls");
      const zoomOut = el("button", "bm-btn bm-btn-sm", "−");
      zoomOut.addEventListener("click", () => {
        this.view.zoom = Math.max(0.35, Number((this.view.zoom - 0.15).toFixed(2)));
        this.schedulePersistView();
        this.render();
      });
      const zoomReset = el("button", "bm-btn bm-btn-sm", `${Math.round(this.view.zoom * 100)}%`);
      zoomReset.addEventListener("click", () => {
        this.view.panX = 20;
        this.view.panY = 20;
        this.view.zoom = 1;
        this.schedulePersistView();
        this.render();
      });
      const zoomIn = el("button", "bm-btn bm-btn-sm", "+");
      zoomIn.addEventListener("click", () => {
        this.view.zoom = Math.min(2.2, Number((this.view.zoom + 0.15).toFixed(2)));
        this.schedulePersistView();
        this.render();
      });
      controls.appendChild(zoomOut);
      controls.appendChild(zoomReset);
      controls.appendChild(zoomIn);
      canvasWrap.appendChild(controls);
      const svg = this.renderMindMapSvg(layout);
      this.attachPanZoom(canvasWrap, svg, "mindmap");
      canvasWrap.appendChild(svg);
      main.appendChild(canvasWrap);
      container.appendChild(main);
      const selectedNode = board.nodes.find((n) => n.id === this.view.selectedNodeId) ?? board.nodes[0] ?? null;
      if (selectedNode) {
        container.appendChild(this.renderNodeInspector(board, selectedNode));
      }
      return container;
    }
    renderQuickBranchIndex(board, layout) {
      const sidebar = el("aside", "bm-index");
      const head = el("div", "bm-index-head");
      head.appendChild(el("strong", undefined, `Branches (${board.nodes.length})`));
      const filters = el("div", "bm-filter-row");
      for (const f of ["all", "decision", "question", "parked"]) {
        const chip = el("button", `bm-chip${this.view.indexFilter === f ? " active" : ""}`, f);
        chip.addEventListener("click", () => {
          this.view.indexFilter = f;
          this.schedulePersistView();
          this.render();
        });
        filters.appendChild(chip);
      }
      head.appendChild(filters);
      sidebar.appendChild(head);
      const list = el("div", "bm-index-list");
      const matching = board.nodes.filter((n) => this.view.indexFilter === "all" ? true : n.kind === this.view.indexFilter);
      if (matching.length === 0) {
        list.appendChild(el("div", "bm-empty", `No ${this.view.indexFilter} branches yet.`));
      } else {
        for (const n of matching) {
          const item = el("button", `bm-index-item${this.view.selectedNodeId === n.id ? " selected" : ""}`);
          item.appendChild(el("span", "bm-index-item-title", n.label));
          item.appendChild(el("span", "bm-index-item-meta", `${n.kind} · ${n.source}${n.id ? ` · ${n.id}` : ""}`));
          item.addEventListener("click", () => {
            this.view.selectedNodeId = n.id;
            let cur = n;
            let changed = false;
            const set = new Set(this.view.collapsedIds);
            while (cur && cur.parentId) {
              if (set.delete(cur.parentId))
                changed = true;
              cur = board.nodes.find((x) => x.id === cur.parentId);
            }
            if (changed)
              this.view.collapsedIds = [...set];
            const freshLayout = changed ? layoutMindMap(board.nodes, board.links, new Set(this.view.collapsedIds)) : layout;
            this.centerOnMindNode(n.id, freshLayout);
          });
          list.appendChild(item);
        }
      }
      sidebar.appendChild(list);
      return sidebar;
    }
    renderMindMapSvg(layout) {
      const svg = svgEl("svg", { class: "bm-svg" });
      const viewport = svgEl("g", {
        "data-viewport": "1",
        transform: `translate(${this.view.panX}, ${this.view.panY}) scale(${this.view.zoom})`
      });
      for (const edge of layout.edges) {
        const midX = (edge.x1 + edge.x2) / 2;
        const d = `M ${edge.x1} ${edge.y1} C ${midX} ${edge.y1}, ${midX} ${edge.y2}, ${edge.x2} ${edge.y2}`;
        viewport.appendChild(svgEl("path", { d, class: "bm-edge" }));
      }
      for (const cl of layout.crossLinks) {
        const midX = (cl.x1 + cl.x2) / 2;
        const midY = (cl.y1 + cl.y2) / 2 - 28;
        const d = `M ${cl.x1} ${cl.y1} Q ${midX} ${midY}, ${cl.x2} ${cl.y2}`;
        viewport.appendChild(svgEl("path", { d, class: "bm-cross-edge" }));
        if (cl.link.label) {
          viewport.appendChild(svgEl("text", { x: midX, y: midY - 4, class: "bm-state-edge-label", "text-anchor": "middle" }, truncateText(cl.link.label, 24)));
        }
      }
      for (const item of layout.nodes) {
        const isSelected = this.view.selectedNodeId === item.id;
        const isPulsing = this.pulsingNodeIds.has(item.id);
        const g = svgEl("g", {
          class: `bm-node-group kind-${item.node.kind}${isSelected ? " selected" : ""}${isPulsing ? " node-pulse" : ""}`,
          transform: `translate(${item.x}, ${item.y})`
        });
        g.appendChild(svgEl("rect", {
          class: "bm-node-rect",
          width: item.width,
          height: item.height
        }));
        g.appendChild(svgEl("text", { class: "bm-node-label", x: 12, y: 24 }, truncateText(item.node.label, 25)));
        const metaLine = `${item.node.kind} · ${item.node.source}`;
        g.appendChild(svgEl("text", { class: "bm-node-meta", x: 12, y: 42 }, metaLine));
        if (item.node.summary) {
          g.appendChild(svgEl("text", { class: "bm-node-meta", x: 12, y: 55 }, truncateText(item.node.summary, 30)));
        }
        g.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.view.selectedNodeId = item.id;
          this.schedulePersistView();
          this.render();
        });
        if (item.hasChildren) {
          const btn = svgEl("g", {
            class: "bm-collapse-btn",
            transform: `translate(${item.width}, ${item.height / 2})`
          });
          btn.appendChild(svgEl("circle", { class: "bm-collapse-circle", r: 10 }));
          btn.appendChild(svgEl("text", { class: "bm-collapse-text", x: 0, y: 0 }, item.collapsed ? `+${item.hiddenDescendantCount}` : "−"));
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const set = new Set(this.view.collapsedIds);
            if (set.has(item.id))
              set.delete(item.id);
            else
              set.add(item.id);
            this.view.collapsedIds = [...set];
            this.schedulePersistView();
            this.render();
          });
          g.appendChild(btn);
        }
        viewport.appendChild(g);
      }
      svg.appendChild(viewport);
      return svg;
    }
    renderNodeInspector(board, node) {
      const drawer = el("section", "bm-drawer");
      const header = el("div", "bm-drawer-header");
      const left = el("div", "bm-row");
      left.appendChild(el("strong", undefined, "Branch Inspector"));
      left.appendChild(el("span", "bm-badge accent", node.id));
      left.appendChild(el("span", "bm-badge", node.source));
      header.appendChild(left);
      const actions = el("div", "bm-row");
      const focusBtn = el("button", "bm-btn bm-btn-primary bm-btn-sm", "Focus Branch");
      focusBtn.title = "Copy token-efficient Ancestry Breadcrumb Prompt for your agent";
      focusBtn.addEventListener("click", async () => {
        try {
          const res = await this.orca.plugin.request("board.focusPrompt", {
            slug: board.id,
            nodeId: node.id
          });
          await this.copyText(res.prompt, "Focus Branch prompt");
        } catch (err) {
          this.setToast("error", err instanceof Error ? err.message : String(err));
        }
      });
      actions.appendChild(focusBtn);
      const promoteBtn = el("button", "bm-btn bm-btn-sm", "Promote → TLA+");
      promoteBtn.addEventListener("click", () => void this.promoteBranchToTla(node));
      actions.appendChild(promoteBtn);
      if (node.parentId !== null) {
        const delBtn = el("button", "bm-btn bm-btn-danger bm-btn-sm", "Prune");
        delBtn.addEventListener("click", () => {
          this.runOps([{ op: "deleteNode", id: node.id, deleteSubtree: true }], `Pruned "${node.label}".`);
        });
        actions.appendChild(delBtn);
      }
      header.appendChild(actions);
      drawer.appendChild(header);
      const editRow = el("div", "bm-row");
      const labelInput = el("input", "bm-input");
      labelInput.value = node.label;
      labelInput.style.flex = "2";
      labelInput.placeholder = "Branch label";
      const kindSelect = el("select", "bm-select");
      for (const k of NODE_KINDS) {
        if (k === "root" && node.parentId !== null)
          continue;
        const opt = el("option", undefined, k);
        opt.value = k;
        if (node.kind === k)
          opt.selected = true;
        kindSelect.appendChild(opt);
      }
      if (node.parentId === null)
        kindSelect.disabled = true;
      const saveBtn = el("button", "bm-btn bm-btn-sm", "Save");
      saveBtn.addEventListener("click", () => {
        const nextLabel = labelInput.value.trim();
        if (!nextLabel)
          return;
        this.runOps([
          {
            op: "updateNode",
            id: node.id,
            label: nextLabel,
            summary: summaryInput.value,
            kind: kindSelect.value,
            source: "user"
          }
        ], "Saved branch.");
      });
      editRow.appendChild(labelInput);
      editRow.appendChild(kindSelect);
      editRow.appendChild(saveBtn);
      drawer.appendChild(editRow);
      const summaryInput = el("textarea", "bm-textarea");
      summaryInput.rows = 2;
      summaryInput.value = node.summary;
      summaryInput.placeholder = "Concise summary or reasoning for this branch…";
      drawer.appendChild(summaryInput);
      const addRow = el("div", "bm-row");
      const childInput = el("input", "bm-input");
      childInput.placeholder = `Add child under "${truncateText(node.label, 24)}"…`;
      childInput.style.flex = "1";
      const childKind = el("select", "bm-select");
      for (const k of ["idea", "question", "decision", "pro", "con", "parked"]) {
        const opt = el("option", undefined, k);
        opt.value = k;
        childKind.appendChild(opt);
      }
      const addChildBtn = el("button", "bm-btn bm-btn-sm", "+ Add Child");
      const submitChild = () => {
        const label = childInput.value.trim();
        if (!label)
          return;
        this.runOps([
          {
            op: "addNode",
            parentId: node.id,
            label,
            kind: childKind.value,
            source: "user"
          }
        ], `Added "${label}".`);
      };
      addChildBtn.addEventListener("click", submitChild);
      childInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter")
          submitChild();
      });
      addRow.appendChild(childInput);
      addRow.appendChild(childKind);
      addRow.appendChild(addChildBtn);
      drawer.appendChild(addRow);
      return drawer;
    }
    renderTlaView(board) {
      const wrap = el("div", "bm-tla-wrap");
      const subbar = el("div", "bm-tla-subbar");
      const modelSel = el("select", "bm-select");
      modelSel.setAttribute("aria-label", "Select TLA+ model");
      for (const m of board.tlaModels) {
        const rep = this.modelReports.get(m.id);
        const statusTag = rep ? rep.violations.length > 0 ? `✗ ${rep.violations.length} inv` : rep.deadlocks.length > 0 ? `⚠ ${rep.deadlocks.length} dlk` : `✓ ${rep.stats.statesExplored}s` : "";
        const opt = el("option", undefined, `${m.name} (${statusTag})`);
        opt.value = m.id;
        if (m.id === this.view.selectedModelId)
          opt.selected = true;
        modelSel.appendChild(opt);
      }
      modelSel.addEventListener("change", () => {
        this.view.selectedModelId = modelSel.value;
        this.resetDebuggerIfNeeded(true);
        this.schedulePersistView();
        this.render();
      });
      subbar.appendChild(modelSel);
      const addModelBtn = el("button", "bm-btn bm-btn-sm", "+ Model");
      addModelBtn.addEventListener("click", () => {
        this.showNewModelSheet = !this.showNewModelSheet;
        this.render();
      });
      subbar.appendChild(addModelBtn);
      const lensSeg = el("div", "bm-segmented");
      for (const [id, label] of [
        ["counterexample", "Counterexample"],
        ["debugger", "Debugger"],
        ["graph", "State Graph"]
      ]) {
        const b = el("button", `bm-seg-btn${this.view.activeLens === id ? " active" : ""}`, label);
        b.addEventListener("click", () => {
          this.view.activeLens = id;
          this.schedulePersistView();
          this.render();
        });
        lensSeg.appendChild(b);
      }
      subbar.appendChild(lensSeg);
      const editToggle = el("button", `bm-btn bm-btn-sm${this.view.editorOpen ? " bm-btn-primary" : ""}`, this.view.editorOpen ? "Hide Editor" : "Edit Model");
      editToggle.addEventListener("click", () => {
        this.view.editorOpen = !this.view.editorOpen;
        this.schedulePersistView();
        this.render();
      });
      subbar.appendChild(editToggle);
      const exportTlaBtn = el("button", "bm-btn bm-btn-sm", "Export .tla");
      exportTlaBtn.addEventListener("click", () => void this.exportTlaFile("tla"));
      subbar.appendChild(exportTlaBtn);
      const exportCfgBtn = el("button", "bm-btn bm-btn-sm", "Export .cfg");
      exportCfgBtn.addEventListener("click", () => void this.exportTlaFile("cfg"));
      subbar.appendChild(exportCfgBtn);
      wrap.appendChild(subbar);
      if (this.showNewModelSheet) {
        wrap.appendChild(this.renderNewModelSheet(board));
      }
      const model = this.getSelectedModel();
      if (!model) {
        const empty = el("div", "bm-empty");
        empty.appendChild(el("p", undefined, 'No TLA+ models on this board yet. Click "+ Model" above or promote any Mind Map branch.'));
        wrap.appendChild(empty);
        return wrap;
      }
      const report = this.modelReports.get(model.id) ?? exploreModel(model);
      if (this.view.activeLens === "graph") {
        wrap.appendChild(this.renderTlaGraphLens(model, report));
      } else {
        const body = el("div", "bm-tla-body");
        body.appendChild(this.renderTlaSummaryBar(board, model, report));
        if (report.lint.diagnostics.length > 0) {
          body.appendChild(this.renderLintCard(report));
        }
        if (this.view.activeLens === "counterexample") {
          body.appendChild(this.renderCounterexampleLens(board, report));
        } else {
          body.appendChild(this.renderDebuggerLens(model, report));
        }
        wrap.appendChild(body);
      }
      if (this.view.editorOpen) {
        wrap.appendChild(this.renderModelEditor(board, model));
      }
      return wrap;
    }
    renderNewModelSheet(board) {
      const sheet = el("div", "bm-sheet");
      sheet.appendChild(el("strong", undefined, "Add TLA+ Model"));
      const row = el("div", "bm-row");
      const nameInput = el("input", "bm-input");
      nameInput.placeholder = "Model name (for blank template)";
      nameInput.style.flex = "1";
      const tpl = el("select", "bm-select");
      for (const [v, l] of [
        ["retry-queue", "Starter: Retry Queue"],
        ["worker-lock", "Starter: Worker Lock"],
        ["blank", "Blank Model"]
      ]) {
        const opt = el("option", undefined, l);
        opt.value = v;
        tpl.appendChild(opt);
      }
      const addBtn = el("button", "bm-btn bm-btn-primary", "Add");
      addBtn.addEventListener("click", async () => {
        let model;
        const suffix = board.tlaModels.length + 1;
        if (tpl.value === "retry-queue" || tpl.value === "worker-lock") {
          const starter = createStarterTlaModel(tpl.value);
          model = {
            ...starter,
            id: `${starter.id}-${suffix}`,
            name: nameInput.value.trim() || starter.name
          };
        } else {
          const name = nameInput.value.trim() || `Model ${suffix}`;
          model = {
            id: `model-${suffix}`,
            name,
            moduleName: toTlaModuleName(name),
            variables: [{ name: "state", initial: "init", allowedValues: ["init", "done"] }],
            actions: [
              {
                id: "act-finish",
                name: "Finish",
                guard: 'state = "init"',
                updates: { state: '"done"' }
              }
            ],
            invariants: [{ id: "inv-1", name: "ValidState", expr: 'state \\in {"init", "done"}' }],
            goals: [{ id: "goal-1", name: "ReachedDone", expr: 'state = "done"' }],
            terminalExpr: 'state = "done"',
            maxStates: DEFAULT_TLA_STATES
          };
        }
        const ok = await this.runOps([{ op: "upsertTlaModel", model }], `Added TLA+ model "${model.name}".`);
        if (ok) {
          this.showNewModelSheet = false;
          this.view.selectedModelId = model.id;
          this.resetDebuggerIfNeeded(true);
          this.schedulePersistView();
          this.render();
        }
      });
      const cancel = el("button", "bm-btn", "Cancel");
      cancel.addEventListener("click", () => {
        this.showNewModelSheet = false;
        this.render();
      });
      row.appendChild(nameInput);
      row.appendChild(tpl);
      row.appendChild(addBtn);
      row.appendChild(cancel);
      sheet.appendChild(row);
      return sheet;
    }
    renderTlaSummaryBar(board, model, report) {
      const card = el("div", "bm-card");
      const row = el("div", "bm-row");
      row.appendChild(el("strong", undefined, `${model.name} (${model.moduleName})`));
      row.appendChild(el("span", "bm-badge accent", `${report.stats.statesExplored} states`));
      row.appendChild(el("span", "bm-badge", `${report.stats.transitionsExplored} transitions`));
      const invBadge = el("span", `bm-badge ${report.violations.length > 0 ? "err" : "ok"}`, report.violations.length > 0 ? `${report.violations.length} invariant failure${report.violations.length === 1 ? "" : "s"}` : "Invariants OK");
      row.appendChild(invBadge);
      const dlkBadge = el("span", `bm-badge ${report.deadlocks.length > 0 ? "warn" : "ok"}`, report.deadlocks.length > 0 ? `${report.deadlocks.length} deadlock${report.deadlocks.length === 1 ? "" : "s"}` : "No deadlocks");
      row.appendChild(dlkBadge);
      const reachedGoals = report.goals.filter((g) => g.reachable).length;
      if (report.goals.length > 0) {
        row.appendChild(el("span", `bm-badge ${reachedGoals === report.goals.length ? "ok" : "warn"}`, `Goals ${reachedGoals}/${report.goals.length}`));
      }
      if (report.truncated) {
        row.appendChild(el("span", "bm-badge warn", `Bounded (${report.truncationReason})`));
      }
      row.appendChild(el("div", "bm-spacer"));
      const copyPromptBtn = el("button", "bm-btn bm-btn-sm", "Focus Model Prompt");
      copyPromptBtn.addEventListener("click", async () => {
        try {
          const res = await this.orca.plugin.request("board.focusPrompt", {
            slug: board.id,
            modelId: model.id
          });
          await this.copyText(res.prompt, "TLA+ analysis prompt");
        } catch (err) {
          this.setToast("error", err instanceof Error ? err.message : String(err));
        }
      });
      row.appendChild(copyPromptBtn);
      card.appendChild(row);
      return card;
    }
    renderLintCard(report) {
      const hasErr = !report.lint.ok;
      const card = el("div", `bm-card ${hasErr ? "err" : "warn"}`);
      card.appendChild(el("div", "bm-card-title", hasErr ? "Static Linter Errors" : "Static Linter Warnings"));
      for (const d of report.lint.diagnostics) {
        const line = el("div", "bm-code");
        const hint = d.suggestion ? ` — ${d.suggestion}` : "";
        line.textContent = `[${d.severity.toUpperCase()}] ${d.location}: ${d.message}${hint}`;
        card.appendChild(line);
      }
      return card;
    }
    renderCounterexampleLens(_board, report) {
      const frag = el("div", "bm-tla-body");
      frag.style.padding = "0";
      for (const warn of report.warnings) {
        const wCard = el("div", "bm-card warn");
        wCard.appendChild(el("span", undefined, warn));
        frag.appendChild(wCard);
      }
      if (report.violations.length === 0 && report.deadlocks.length === 0 && report.lint.ok) {
        const okCard = el("div", "bm-card ok");
        okCard.appendChild(el("div", "bm-card-title", "All invariants hold across every explored state with zero deadlocks."));
        frag.appendChild(okCard);
      }
      for (const v of report.violations) {
        const card = el("div", "bm-card err");
        const title = el("div", "bm-card-title");
        title.appendChild(el("span", undefined, `Invariant Violated: ${v.invariantName}`));
        title.appendChild(el("span", "bm-badge err", `State ${v.stateId}`));
        card.appendChild(title);
        if (v.trace.length === 0) {
          card.appendChild(el("div", "bm-code", `Initial state s0: ${JSON.stringify(v.state)}`));
        } else {
          for (let i = 0;i < v.trace.length; i++) {
            const step = v.trace[i];
            const stepDiv = el("div", "bm-trace-step");
            stepDiv.appendChild(el("strong", undefined, `${i + 1}. ${step.actionName} (${step.fromStateId} → ${step.toStateId})`));
            stepDiv.appendChild(el("span", "bm-diff-pill", formatDiffSummary(step.diffs)));
            card.appendChild(stepDiv);
          }
          card.appendChild(el("div", "bm-code", `Failing state ${v.stateId}: ${JSON.stringify(v.state)}`));
        }
        frag.appendChild(card);
      }
      for (const d of report.deadlocks) {
        const card = el("div", "bm-card warn");
        const title = el("div", "bm-card-title");
        title.appendChild(el("span", undefined, `Deadlock at ${d.stateId}`));
        title.appendChild(el("span", "bm-badge warn", "0 enabled actions"));
        card.appendChild(title);
        for (let i = 0;i < d.trace.length; i++) {
          const step = d.trace[i];
          const stepDiv = el("div", "bm-trace-step");
          stepDiv.appendChild(el("strong", undefined, `${i + 1}. ${step.actionName} (${step.fromStateId} → ${step.toStateId})`));
          stepDiv.appendChild(el("span", "bm-diff-pill", formatDiffSummary(step.diffs)));
          card.appendChild(stepDiv);
        }
        card.appendChild(el("div", "bm-code", `Deadlocked state: ${JSON.stringify(d.state)}`));
        frag.appendChild(card);
      }
      if (report.goals.length > 0) {
        const gCard = el("div", "bm-card");
        gCard.appendChild(el("div", "bm-card-title", "Goal Reachability"));
        for (const g of report.goals) {
          const row = el("div", "bm-row");
          row.appendChild(el("span", `bm-badge ${g.reachable ? "ok" : "warn"}`, g.reachable ? "Reachable" : "Unreachable"));
          row.appendChild(el("strong", undefined, g.goalName));
          if (g.reachable) {
            row.appendChild(el("span", "bm-index-item-meta", `via ${g.trace.length} step${g.trace.length === 1 ? "" : "s"} (${g.stateId})`));
          }
          gCard.appendChild(row);
        }
        frag.appendChild(gCard);
      }
      if (report.deadActions.length > 0) {
        const daCard = el("div", "bm-card warn");
        daCard.appendChild(el("div", "bm-card-title", "Never-Enabled (Dead) Actions"));
        const row = el("div", "bm-row");
        for (const a of report.deadActions) {
          row.appendChild(el("span", "bm-badge warn", a.actionName));
        }
        daCard.appendChild(row);
        frag.appendChild(daCard);
      }
      return frag;
    }
    renderDebuggerLens(model, _report) {
      this.resetDebuggerIfNeeded();
      const current = this.debugHistory[this.debugHistory.length - 1];
      const enabled = getEnabledSteps(model, current.state);
      const wrap = el("div", "bm-tla-body");
      wrap.style.padding = "0";
      const stateCard = el("div", "bm-card");
      const head = el("div", "bm-card-title");
      head.appendChild(el("span", undefined, `Step ${this.debugHistory.length - 1}: ${current.actionName}`));
      const btns = el("div", "bm-row");
      const backBtn = el("button", "bm-btn bm-btn-sm", "← Back");
      backBtn.disabled = this.debugHistory.length <= 1;
      backBtn.addEventListener("click", () => {
        if (this.debugHistory.length > 1) {
          this.debugHistory.pop();
          this.render();
        }
      });
      const resetBtn = el("button", "bm-btn bm-btn-sm", "Reset Init");
      resetBtn.addEventListener("click", () => {
        this.resetDebuggerIfNeeded(true);
        this.render();
      });
      btns.appendChild(backBtn);
      btns.appendChild(resetBtn);
      head.appendChild(btns);
      stateCard.appendChild(head);
      const varsBox = el("div", "bm-code");
      varsBox.textContent = model.variables.map((v) => `${v.name} = ${JSON.stringify(current.state[v.name])}`).join(`
`);
      stateCard.appendChild(varsBox);
      wrap.appendChild(stateCard);
      const nextCard = el("div", "bm-card");
      nextCard.appendChild(el("div", "bm-card-title", `Enabled Actions (${enabled.length})`));
      if (enabled.length === 0) {
        nextCard.appendChild(el("div", "bm-empty", "No actions enabled in this state (terminal or deadlock)."));
      } else {
        for (const step of enabled) {
          const btn = el("button", "bm-btn");
          btn.style.justifyContent = "space-between";
          btn.style.width = "100%";
          btn.appendChild(el("strong", undefined, `▶ ${step.actionName}`));
          btn.appendChild(el("span", "bm-diff-pill", formatDiffSummary(step.diffs)));
          btn.addEventListener("click", () => {
            this.debugHistory.push({
              actionName: step.actionName,
              diffs: step.diffs,
              state: step.nextState
            });
            this.render();
          });
          nextCard.appendChild(btn);
        }
      }
      wrap.appendChild(nextCard);
      return wrap;
    }
    renderTlaGraphLens(_model, report) {
      const canvasWrap = el("div", "bm-canvas-wrap");
      this.stateSvgHost = canvasWrap;
      const controls = el("div", "bm-canvas-controls");
      const zOut = el("button", "bm-btn bm-btn-sm", "−");
      zOut.addEventListener("click", () => {
        this.view.tlaZoom = Math.max(0.35, Number((this.view.tlaZoom - 0.15).toFixed(2)));
        this.schedulePersistView();
        this.render();
      });
      const zReset = el("button", "bm-btn bm-btn-sm", `${Math.round(this.view.tlaZoom * 100)}%`);
      zReset.addEventListener("click", () => {
        this.view.tlaPanX = 20;
        this.view.tlaPanY = 20;
        this.view.tlaZoom = 1;
        this.schedulePersistView();
        this.render();
      });
      const zIn = el("button", "bm-btn bm-btn-sm", "+");
      zIn.addEventListener("click", () => {
        this.view.tlaZoom = Math.min(2.2, Number((this.view.tlaZoom + 0.15).toFixed(2)));
        this.schedulePersistView();
        this.render();
      });
      controls.appendChild(zOut);
      controls.appendChild(zReset);
      controls.appendChild(zIn);
      canvasWrap.appendChild(controls);
      if (!report.lint.ok || report.states.length === 0) {
        canvasWrap.appendChild(el("div", "bm-empty", "Fix static lint errors to view the state graph."));
        return canvasWrap;
      }
      const layout = layoutStateGraph(report);
      const svg = svgEl("svg", { class: "bm-svg" });
      const defs = svgEl("defs");
      const marker = svgEl("marker", {
        id: "bm-arrow",
        viewBox: "0 0 10 10",
        refX: 9,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto-start-reverse"
      });
      marker.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "var(--bm-muted)" }));
      defs.appendChild(marker);
      svg.appendChild(defs);
      const viewport = svgEl("g", {
        "data-viewport": "1",
        transform: `translate(${this.view.tlaPanX}, ${this.view.tlaPanY}) scale(${this.view.tlaZoom})`
      });
      for (const edge of layout.edges) {
        let pathD;
        let labelX;
        let labelY;
        if (edge.isSelfLoop) {
          const r = edge.curveOffset;
          pathD = `M ${edge.x1 - 12} ${edge.y1} C ${edge.x1 - r} ${edge.y1 - r * 1.5}, ${edge.x1 + r} ${edge.y1 - r * 1.5}, ${edge.x1 + 12} ${edge.y1}`;
          labelX = edge.x1;
          labelY = edge.y1 - r * 1.25;
        } else {
          const midX = (edge.x1 + edge.x2) / 2;
          const midY = (edge.y1 + edge.y2) / 2 + edge.curveOffset;
          pathD = `M ${edge.x1} ${edge.y1} Q ${midX} ${midY}, ${edge.x2} ${edge.y2}`;
          labelX = midX;
          labelY = midY - 4;
        }
        viewport.appendChild(svgEl("path", {
          d: pathD,
          class: `bm-state-edge${edge.isBackEdge ? " back" : ""}`,
          "marker-end": "url(#bm-arrow)"
        }));
        const diffLabel = edge.transition.diffs.length > 0 ? `${edge.transition.actionName} [${truncateText(formatDiffSummary(edge.transition.diffs), 26)}]` : edge.transition.actionName;
        viewport.appendChild(svgEl("text", {
          x: labelX,
          y: labelY,
          class: "bm-state-edge-label",
          "text-anchor": "middle"
        }, diffLabel));
      }
      for (const item of layout.nodes) {
        const s = item.state;
        const cls = [
          "bm-state-group",
          s.isInitial ? "initial" : "",
          s.isTerminal ? "terminal" : "",
          s.satisfiedGoals.length > 0 ? "goal" : "",
          s.violatedInvariants.length > 0 ? "violation" : "",
          s.isDeadlock ? "deadlock" : ""
        ].filter(Boolean).join(" ");
        const g = svgEl("g", {
          class: cls,
          transform: `translate(${item.x}, ${item.y})`
        });
        g.appendChild(svgEl("rect", {
          class: "bm-state-rect",
          width: item.width,
          height: item.height
        }));
        const tag = s.violatedInvariants.length > 0 ? `${s.id} ✗` : s.isDeadlock ? `${s.id} ⚠` : s.isInitial ? `${s.id} (Init)` : s.isTerminal ? `${s.id} (End)` : s.id;
        g.appendChild(svgEl("text", { class: "bm-node-label", x: 10, y: 18 }, tag));
        const entries = Object.entries(s.values).slice(0, 3);
        entries.forEach(([k, v], idx) => {
          g.appendChild(svgEl("text", { class: "bm-node-meta", x: 10, y: 34 + idx * 13 }, truncateText(`${k}=${JSON.stringify(v)}`, 24)));
        });
        viewport.appendChild(g);
      }
      svg.appendChild(viewport);
      this.attachPanZoom(canvasWrap, svg, "tla");
      canvasWrap.appendChild(svg);
      return canvasWrap;
    }
    renderModelEditor(board, model) {
      const drawer = el("section", "bm-drawer");
      const draft = cloneModel(model);
      const head = el("div", "bm-drawer-header");
      const tabs = el("div", "bm-row");
      for (const [id, label] of [
        ["variables", `Vars (${model.variables.length})`],
        ["actions", `Actions (${model.actions.length})`],
        ["invariants", `Invariants (${model.invariants.length})`],
        ["goals", `Goals (${model.goals.length})`],
        ["settings", "Settings"]
      ]) {
        const btn = el("button", `bm-chip${this.view.editorTab === id ? " active" : ""}`, label);
        btn.addEventListener("click", () => {
          this.view.editorTab = id;
          this.schedulePersistView();
          this.render();
        });
        tabs.appendChild(btn);
      }
      head.appendChild(tabs);
      const delBtn = el("button", "bm-btn bm-btn-danger bm-btn-sm", "Delete Model");
      delBtn.addEventListener("click", () => {
        this.runOps([{ op: "deleteTlaModel", modelId: model.id }], `Deleted model "${model.name}".`);
      });
      head.appendChild(delBtn);
      drawer.appendChild(head);
      const commitModel = (updated, msg) => {
        const lint = lintModel(updated);
        this.runOps([{ op: "upsertTlaModel", model: updated }], lint.ok ? msg : `${msg} (${lint.diagnostics.length} lint note(s))`);
      };
      if (this.view.editorTab === "variables") {
        for (let i = 0;i < draft.variables.length; i++) {
          const v = draft.variables[i];
          const row = el("div", "bm-row");
          row.appendChild(el("span", "bm-badge accent", v.name));
          row.appendChild(el("span", "bm-code", `init=${JSON.stringify(v.initial)}`));
          if (v.allowedValues) {
            row.appendChild(el("span", "bm-index-item-meta", `∈ {${v.allowedValues.join(", ")}}`));
          }
          const rm = el("button", "bm-btn bm-btn-sm bm-btn-danger", "×");
          rm.addEventListener("click", () => {
            const next = cloneModel(model);
            next.variables.splice(i, 1);
            commitModel(next, `Removed variable "${v.name}".`);
          });
          row.appendChild(rm);
          drawer.appendChild(row);
        }
        const addRow = el("div", "bm-row");
        const nameIn = el("input", "bm-input");
        nameIn.placeholder = "varName";
        const initIn = el("input", "bm-input");
        initIn.placeholder = 'initial (0, TRUE, "idle")';
        const allowedIn = el("input", "bm-input");
        allowedIn.placeholder = "allowed (comma-separated, opt)";
        const addBtn = el("button", "bm-btn bm-btn-primary bm-btn-sm", "+ Var");
        addBtn.addEventListener("click", () => {
          const name = nameIn.value.trim();
          if (!name)
            return;
          const nextVar = {
            name,
            initial: parseScalarInput(initIn.value || "0")
          };
          if (allowedIn.value.trim()) {
            nextVar.allowedValues = allowedIn.value.split(",").map((s) => parseScalarInput(s));
          }
          const next = cloneModel(model);
          next.variables.push(nextVar);
          commitModel(next, `Added variable "${name}".`);
        });
        addRow.appendChild(nameIn);
        addRow.appendChild(initIn);
        addRow.appendChild(allowedIn);
        addRow.appendChild(addBtn);
        drawer.appendChild(addRow);
      } else if (this.view.editorTab === "actions") {
        for (let i = 0;i < draft.actions.length; i++) {
          const a = draft.actions[i];
          const row = el("div", "bm-row");
          row.appendChild(el("strong", undefined, a.name));
          row.appendChild(el("span", "bm-code", `guard: ${a.guard}`));
          row.appendChild(el("span", "bm-index-item-meta", Object.entries(a.updates).map(([k, v]) => `${k}'=${v}`).join(", ")));
          const rm = el("button", "bm-btn bm-btn-sm bm-btn-danger", "×");
          rm.addEventListener("click", () => {
            const next = cloneModel(model);
            next.actions.splice(i, 1);
            commitModel(next, `Removed action "${a.name}".`);
          });
          row.appendChild(rm);
          drawer.appendChild(row);
        }
        const addRow = el("div", "bm-row");
        const aName = el("input", "bm-input");
        aName.placeholder = "ActionName";
        const aGuard = el("input", "bm-input");
        aGuard.placeholder = "guard (e.g. attempts < 3)";
        aGuard.style.flex = "1";
        const aUpd = el("input", "bm-input");
        aUpd.placeholder = 'updates (e.g. attempts=attempts+1; status="done")';
        aUpd.style.flex = "1";
        const addBtn = el("button", "bm-btn bm-btn-primary bm-btn-sm", "+ Action");
        addBtn.addEventListener("click", () => {
          const name = aName.value.trim();
          if (!name)
            return;
          const updates = {};
          for (const piece of aUpd.value.split(";")) {
            const eqIdx = piece.indexOf("=");
            if (eqIdx > 0) {
              const k = piece.slice(0, eqIdx).trim();
              const expr = piece.slice(eqIdx + 1).trim();
              if (k && expr)
                updates[k] = expr;
            }
          }
          const next = cloneModel(model);
          next.actions.push({
            id: `act-${Date.now().toString(36)}`,
            name,
            guard: aGuard.value.trim() || "TRUE",
            updates
          });
          commitModel(next, `Added action "${name}".`);
        });
        addRow.appendChild(aName);
        addRow.appendChild(aGuard);
        addRow.appendChild(aUpd);
        addRow.appendChild(addBtn);
        drawer.appendChild(addRow);
      } else if (this.view.editorTab === "invariants" || this.view.editorTab === "goals") {
        const field = this.view.editorTab;
        const list = draft[field];
        for (let i = 0;i < list.length; i++) {
          const f = list[i];
          const row = el("div", "bm-row");
          row.appendChild(el("strong", undefined, f.name));
          row.appendChild(el("span", "bm-code", f.expr));
          const rm = el("button", "bm-btn bm-btn-sm bm-btn-danger", "×");
          rm.addEventListener("click", () => {
            const next = cloneModel(model);
            next[field].splice(i, 1);
            commitModel(next, `Removed ${field.slice(0, -1)} "${f.name}".`);
          });
          row.appendChild(rm);
          drawer.appendChild(row);
        }
        const addRow = el("div", "bm-row");
        const fName = el("input", "bm-input");
        fName.placeholder = field === "invariants" ? "InvariantName" : "GoalName";
        const fExpr = el("input", "bm-input");
        fExpr.placeholder = "TLA+ boolean expression";
        fExpr.style.flex = "1";
        const addBtn = el("button", "bm-btn bm-btn-primary bm-btn-sm", field === "invariants" ? "+ Invariant" : "+ Goal");
        addBtn.addEventListener("click", () => {
          const name = fName.value.trim();
          const expr = fExpr.value.trim();
          if (!name || !expr)
            return;
          const next = cloneModel(model);
          const entry = { id: `${field[0]}-${Date.now().toString(36)}`, name, expr };
          next[field].push(entry);
          commitModel(next, `Added "${name}".`);
        });
        addRow.appendChild(fName);
        addRow.appendChild(fExpr);
        addRow.appendChild(addBtn);
        drawer.appendChild(addRow);
      } else {
        const grid = el("div", "bm-field-grid");
        const nameWrap = el("div");
        nameWrap.appendChild(el("div", "bm-field-label", "Model Name"));
        const nameIn = el("input", "bm-input");
        nameIn.value = model.name;
        nameIn.style.width = "100%";
        nameWrap.appendChild(nameIn);
        const modWrap = el("div");
        modWrap.appendChild(el("div", "bm-field-label", "TLA+ Module Name"));
        const modIn = el("input", "bm-input");
        modIn.value = model.moduleName;
        modIn.style.width = "100%";
        modWrap.appendChild(modIn);
        const termWrap = el("div");
        termWrap.appendChild(el("div", "bm-field-label", "Terminal State Expr (non-deadlock)"));
        const termIn = el("input", "bm-input");
        termIn.value = model.terminalExpr ?? "";
        termIn.placeholder = 'e.g. status = "done"';
        termIn.style.width = "100%";
        termWrap.appendChild(termIn);
        const capWrap = el("div");
        capWrap.appendChild(el("div", "bm-field-label", `Max States (1..${MAX_TLA_STATES})`));
        const capIn = el("input", "bm-input");
        capIn.type = "number";
        capIn.min = "1";
        capIn.max = String(MAX_TLA_STATES);
        capIn.value = String(model.maxStates);
        capIn.style.width = "100%";
        capWrap.appendChild(capIn);
        grid.appendChild(nameWrap);
        grid.appendChild(modWrap);
        grid.appendChild(termWrap);
        grid.appendChild(capWrap);
        drawer.appendChild(grid);
        const saveBtn = el("button", "bm-btn bm-btn-primary bm-btn-sm", "Save Settings");
        saveBtn.addEventListener("click", () => {
          const next = cloneModel(model);
          next.name = nameIn.value.trim() || model.name;
          next.moduleName = modIn.value.trim() || model.moduleName;
          const trimmedTerminal = termIn.value.trim();
          if (trimmedTerminal) {
            next.terminalExpr = trimmedTerminal;
          } else {
            delete next.terminalExpr;
          }
          const parsedCap = Number.parseInt(capIn.value, 10);
          next.maxStates = Number.isInteger(parsedCap) ? Math.max(1, Math.min(MAX_TLA_STATES, parsedCap)) : DEFAULT_TLA_STATES;
          commitModel(next, "Saved model settings.");
        });
        drawer.appendChild(saveBtn);
      }
      return drawer;
    }
    attachPanZoom(wrap, svg, mode) {
      let dragging = false;
      let startX = 0;
      let startY = 0;
      let basePanX = 0;
      let basePanY = 0;
      svg.addEventListener("pointerdown", (e) => {
        if (e.target?.closest(".bm-node-group, .bm-collapse-btn"))
          return;
        dragging = true;
        wrap.classList.add("panning");
        startX = e.clientX;
        startY = e.clientY;
        basePanX = mode === "mindmap" ? this.view.panX : this.view.tlaPanX;
        basePanY = mode === "mindmap" ? this.view.panY : this.view.tlaPanY;
        svg.setPointerCapture(e.pointerId);
      });
      svg.addEventListener("pointermove", (e) => {
        if (!dragging)
          return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const g = svg.querySelector('g[data-viewport="1"]');
        const nextX = basePanX + dx;
        const nextY = basePanY + dy;
        if (mode === "mindmap") {
          this.view.panX = nextX;
          this.view.panY = nextY;
          if (g)
            g.setAttribute("transform", `translate(${nextX}, ${nextY}) scale(${this.view.zoom})`);
        } else {
          this.view.tlaPanX = nextX;
          this.view.tlaPanY = nextY;
          if (g)
            g.setAttribute("transform", `translate(${nextX}, ${nextY}) scale(${this.view.tlaZoom})`);
        }
      });
      const finishDrag = () => {
        if (!dragging)
          return;
        dragging = false;
        wrap.classList.remove("panning");
        this.schedulePersistView();
      };
      svg.addEventListener("pointerup", finishDrag);
      svg.addEventListener("pointercancel", finishDrag);
      wrap.addEventListener("wheel", (e) => {
        e.preventDefault();
        const delta = e.deltaY > 0 ? -0.1 : 0.1;
        if (mode === "mindmap") {
          this.view.zoom = Math.max(0.35, Math.min(2.2, Number((this.view.zoom + delta).toFixed(2))));
        } else {
          this.view.tlaZoom = Math.max(0.35, Math.min(2.2, Number((this.view.tlaZoom + delta).toFixed(2))));
        }
        this.schedulePersistView();
        this.render();
      }, { passive: false });
    }
  }
  function bootstrap() {
    const root = document.getElementById("app");
    if (!root)
      return;
    if (!window.orca) {
      root.textContent = "Branch Map must run inside an Orca panel frame.";
      return;
    }
    const app = new BranchMapPanel(root, window.orca);
    app.init();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();
