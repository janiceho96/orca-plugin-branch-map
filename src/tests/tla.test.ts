import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createStarterTlaModel, type TlaModel } from '../schema.ts'
import {
  compileToTla,
  createEvalBudget,
  evaluateExpression,
  exploreModel,
  getEnabledSteps,
  lintModel,
  parseExpr
} from '../tla.ts'

describe('TLA+ safe parser, evaluator, linter, BFS explorer, and compiler', () => {
  test('respects TLA+ operator precedence and supports IF/THEN/ELSE and \\in sets', () => {
    const state = { a: 2, b: 3, status: 'queued', flag: false }

    // Arithmetic precedence: 2 + 3 * 4 = 14
    const r1 = evaluateExpression('a + b * 4', state)
    assert.equal(r1.ok && r1.value, 14)

    // Logical precedence: ~flag /\ a < b \/ FALSE => TRUE
    const r2 = evaluateExpression('~flag /\\ a < b \\/ FALSE', state)
    assert.equal(r2.ok && r2.value, true)

    // Implication: FALSE => (1 = 2) is TRUE
    const r3 = evaluateExpression('flag => a = 99', state)
    assert.equal(r3.ok && r3.value, true)

    // Membership & conditional
    const r4 = evaluateExpression(
      'IF status \\in {"queued", "running"} THEN a + 10 ELSE 0',
      state
    )
    assert.equal(r4.ok && r4.value, 12)

    // Unary minus
    const r5 = evaluateExpression('-a + b', state)
    assert.equal(r5.ok && r5.value, 1)
  })

  test('rejects code injection payloads and enforces eval budget', () => {
    const payloads = [
      'process.exit(1)',
      'constructor.constructor("return 1")()',
      'a; b',
      'a[0]',
      'alert(1)',
      '`template`'
    ]
    for (const bad of payloads) {
      const parsed = parseExpr(bad)
      assert.equal(parsed.ok, false, `expected parse failure for: ${bad}`)
    }

    // Eval budget cap
    const tinyBudget = createEvalBudget(3)
    const res = evaluateExpression('(1 + 2) + (3 + 4) + (5 + 6)', {}, tinyBudget)
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.budgetExhausted, true)
    }
  })

  test('static linter catches typos with Levenshtein "did you mean" hints', () => {
    const broken: TlaModel = {
      id: 'm-lint',
      name: 'Lint Test',
      moduleName: 'LintTest',
      variables: [{ name: 'attempts', initial: 0 }],
      actions: [
        {
          id: 'a1',
          name: 'Inc',
          guard: 'attemts < 3',
          updates: { attemts: 'attempts + 1' }
        }
      ],
      invariants: [{ id: 'i1', name: 'Ok', expr: 'attempts >= 0' }],
      goals: [],
      maxStates: 50
    }
    const lint = lintModel(broken)
    assert.equal(lint.ok, false)
    assert.ok(lint.diagnostics.some((d) => d.suggestion === 'Did you mean "attempts"?'))
  })

  test('starter RetryQueue model verifies cleanly with zero violations and zero deadlocks', () => {
    const model = createStarterTlaModel('retry-queue')
    const report = exploreModel(model)
    assert.equal(report.lint.ok, true)
    assert.equal(report.violations.length, 0)
    assert.equal(report.deadlocks.length, 0)
    assert.equal(report.deadActions.length, 0)
    assert.ok(report.goals.every((g) => g.reachable))
    assert.ok(report.states.length > 3)

    // Verify step-by-step debugger transitions from initial state
    const steps = getEnabledSteps(model, report.states[0].values)
    assert.equal(steps.length, 1)
    assert.equal(steps[0].actionName, 'Dispatch')
    assert.ok(steps[0].diffs.some((d) => d.variable === 'attempts' && d.before === 0 && d.after === 1))
  })

  test('finds shortest invariant counterexample trace, deadlocks, unreachable goals, and dead actions', () => {
    const buggy: TlaModel = {
      id: 'm-buggy',
      name: 'Buggy Lock',
      moduleName: 'BuggyLock',
      variables: [
        { name: 'count', initial: 0 },
        { name: 'stuck', initial: false }
      ],
      actions: [
        {
          id: 'a-inc',
          name: 'Increment',
          guard: '~stuck /\\ count < 3',
          updates: { count: 'count + 1' }
        },
        {
          id: 'a-freeze',
          name: 'Freeze',
          guard: '~stuck /\\ count = 1',
          updates: { stuck: 'TRUE' }
        },
        {
          id: 'a-dead',
          name: 'ImpossibleAction',
          guard: 'count > 100',
          updates: { count: '0' }
        }
      ],
      invariants: [
        { id: 'inv-max2', name: 'CountAtMost2', expr: 'count <= 2' }
      ],
      goals: [
        { id: 'g-hit2', name: 'Reach2', expr: 'count = 2' },
        { id: 'g-never', name: 'Reach99', expr: 'count = 99' }
      ],
      // Deliberately omit terminalExpr so frozen/capped states are flagged as deadlocks
      maxStates: 100
    }

    const report = exploreModel(buggy)
    assert.equal(report.lint.ok, true)

    // Shortest violation of count <= 2 is 3 Increment steps (0 -> 1 -> 2 -> 3)
    assert.equal(report.violations.length, 1)
    assert.equal(report.violations[0].invariantName, 'CountAtMost2')
    assert.equal(report.violations[0].trace.length, 3)
    assert.equal(report.violations[0].state.count, 3)

    // Deadlocks detected (count=1, stuck=TRUE and count=3, stuck=FALSE)
    assert.ok(report.deadlocks.length >= 1)

    // Goal reachability
    const g2 = report.goals.find((g) => g.goalId === 'g-hit2')
    const g99 = report.goals.find((g) => g.goalId === 'g-never')
    assert.equal(g2?.reachable, true)
    assert.equal(g2?.trace.length, 2)
    assert.equal(g99?.reachable, false)

    // Dead action reported
    assert.deepEqual(report.deadActions, [{ actionId: 'a-dead', actionName: 'ImpossibleAction' }])
  })

  test('enforces bounded maxStates cap cleanly with warning', () => {
    const infiniteCounter: TlaModel = {
      id: 'm-inf',
      name: 'Unbounded Counter',
      moduleName: 'UnboundedCounter',
      variables: [{ name: 'n', initial: 0 }],
      actions: [{ id: 'a-inc', name: 'Inc', guard: 'TRUE', updates: { n: 'n + 1' } }],
      invariants: [{ id: 'i-pos', name: 'NonNeg', expr: 'n >= 0' }],
      goals: [],
      maxStates: 15
    }
    const report = exploreModel(infiniteCounter)
    assert.equal(report.states.length, 15)
    assert.equal(report.truncated, true)
    assert.equal(report.truncationReason, 'max_states')
    assert.ok(report.warnings.length > 0)
  })

  test('compiles valid .tla module with explicit UNCHANGED and matching .cfg', () => {
    const model = createStarterTlaModel('worker-lock')
    const bundle = compileToTla(model)
    assert.equal(bundle.tlaFileName, 'WorkerLock.tla')
    assert.equal(bundle.cfgFileName, 'WorkerLock.cfg')
    assert.match(bundle.tla, /---- MODULE WorkerLock ----/)
    assert.match(bundle.tla, /EXTENDS Integers/)
    assert.match(bundle.tla, /VARIABLES lockOwner, w1, w2/)
    assert.match(bundle.tla, /vars == <<lockOwner, w1, w2>>/)
    assert.match(bundle.tla, /UNCHANGED w2/)
    assert.match(bundle.tla, /Spec == Init \/\\ \[\]\[Next\]_vars/)
    assert.match(bundle.tla, /====\s*$/)
    assert.match(bundle.cfg, /SPECIFICATION Spec/)
    assert.match(bundle.cfg, /INVARIANT TypeOK/)
    assert.match(bundle.cfg, /INVARIANT MutualExclusion/)
    assert.match(bundle.cfg, /INVARIANT OwnerConsistent/)
  })
})
