---
name: branch-map
description: Use when brainstorming ideas, exploring trade-offs, structuring Mind Map branches, or formally verifying state machines and protocols with TLA+ inside Orca's Branch Map plugin via `bin/bmap.mjs`.
---

# Branch Map — Companion Skill for Orca Bots & Agents

Use this skill whenever the user wants to brainstorm visually, organize branching ideas/decisions/questions, or model and verify a state machine with TLA+ inside the **Branch Map** Orca right-sidebar panel.

## Locating `bmap.mjs` & Board Storage

Invoke `bmap.mjs` with Node 22+ from whichever location matches your setup:

- **Local dev checkout inside a workspace/bot**: `node plugins/branch-map/bin/bmap.mjs <command>`
- **Inside a standalone clone of this repo**: `node bin/bmap.mjs <command>`
- **Installed via `orca plugin install janiceho96/orca-plugin-branch-map`**: `node ~/.orca/plugins/janiceho96.branch-map/bin/bmap.mjs <command>` (on Windows: `node "$HOME\.orca\plugins\janiceho96.branch-map\bin\bmap.mjs" <command>`)

By default, both the Orca plugin worker and `bmap.mjs` resolve the board directory in the same portable order:
1. `--dir <path>` CLI flag or `ORCA_BRANCH_MAP_DIR` environment variable (highest priority).
2. `../../brainstorms` if the plugin sits inside `<workspace>/plugins/<plugin>` and `<workspace>/brainstorms/` already exists.
3. `~/.orca/branch-map/brainstorms` (portable user-home default across Windows, macOS, and Linux).

Each board is stored as `<slug>.bmap.json` and the active board slug is stored in `.active`. Whenever you update a board with `bmap.mjs`, the Branch Map Orca panel syncs in real time and highlights newly added or updated branches for 3 seconds.

## Core Rule: Always Pass JSON via `--stdin` or `--file`

Never pass complex JSON inline as shell arguments (quoting and newlines differ across shells and corrupt inline JSON). Always pipe UTF-8 JSON via `--stdin` or pass `--file <path>`:

```bash
# macOS / Linux (bash / zsh)
BMAP="node plugins/branch-map/bin/bmap.mjs" # or ~/.orca/plugins/janiceho96.branch-map/bin/bmap.mjs
```

```powershell
# Windows PowerShell
$BMAP = "plugins/branch-map/bin/bmap.mjs" # or "$HOME/.orca/plugins/janiceho96.branch-map/bin/bmap.mjs"
```

## Quick Workflow

### 1. Discover Existing Boards & Active Board

```bash
node bin/bmap.mjs list
node bin/bmap.mjs active
node bin/bmap.mjs show
```

### 2. Create a New Board

Pass `{ title, slug?, rootSummary?, mode?, template? }` via `--stdin` or `--file` (`template` can be `"blank"`, `"retry-queue"`, or `"worker-lock"`):

```bash
cat <<'EOF' | node bin/bmap.mjs create --stdin
{
  "title": "Payment Webhook Reliability",
  "slug": "payment-webhooks",
  "rootSummary": "Brainstorm idempotency, retries, and dead-letter handling.",
  "mode": "mindmap",
  "template": "retry-queue"
}
EOF
```

In PowerShell, use a single-quoted here-string (`@' ... '@ | node bin/bmap.mjs create --stdin`) or `--file <path>`.

### 3. Add / Update Mind Map Branches Live (`apply`)

Always pass `expectedRevision` from your latest `show` output so concurrent edits by the user in the panel are never silently overwritten. If `apply` exits with code `2` (`"code": "conflict"`), re-run `show`, inspect the user's edits, and re-apply against the new revision.

Valid node `kind` values: `"idea"`, `"question"`, `"decision"`, `"pro"`, `"con"`, `"parked"` (`"root"` is reserved for the root node). Always set `"source": "bot"` on nodes you add or refine.

```bash
cat <<'EOF' | node bin/bmap.mjs apply --stdin
{
  "slug": "payment-webhooks",
  "expectedRevision": 1,
  "ops": [
    {
      "op": "addNode",
      "id": "n-idempotency",
      "parentId": "n-root",
      "label": "Idempotency Key Store",
      "summary": "Deduplicate webhook deliveries using provider event IDs.",
      "kind": "decision",
      "source": "bot"
    },
    {
      "op": "addNode",
      "id": "n-ttl-question",
      "parentId": "n-idempotency",
      "label": "How long to retain keys?",
      "summary": "24h vs 7d retention window vs storage cost.",
      "kind": "question",
      "source": "bot"
    },
    {
      "op": "addLink",
      "fromId": "n-idempotency",
      "toId": "n-model-branch",
      "label": "feeds retry state"
    }
  ]
}
EOF
```

Supported atomic operations in `ops[]`:
- `addNode`: `{ op: "addNode", id?, parentId, label, summary?, kind?, source: "bot" }`
- `updateNode`: `{ op: "updateNode", id, label?, summary?, kind?, source: "bot" }`
- `reparentNode`: `{ op: "reparentNode", id, newParentId }`
- `deleteNode`: `{ op: "deleteNode", id, deleteSubtree?: true | false }`
- `addLink`: `{ op: "addLink", id?, fromId, toId, label? }`
- `removeLink`: `{ op: "removeLink", id }`
- `upsertTlaModel`: `{ op: "upsertTlaModel", model: { id, name, moduleName, sourceNodeId?, variables[], actions[], invariants[], goals[], terminalExpr?, maxStates } }`
- `deleteTlaModel`: `{ op: "deleteTlaModel", modelId }`
- `addTlaAction`: `{ op: "addTlaAction", modelId, action: { id, name, guard, updates, sourceNodeId? } }`
- `setMode`: `{ op: "setMode", mode: "mindmap" | "tla" }`
- `setTitle`: `{ op: "setTitle", title }`

### 4. Add & Model-Check a TLA+ Specification Live

Upsert a TLA+ model onto the board (boards support up to 20 TLA+ models), then run `check-tla` to get static lint diagnostics, invariant counterexample traces, deadlock traces, goal reachability, and dead actions:

```bash
cat <<'EOF' | node bin/bmap.mjs apply --stdin
{
  "slug": "payment-webhooks",
  "expectedRevision": 2,
  "ops": [
    {
      "op": "upsertTlaModel",
      "model": {
        "id": "model-webhook-dedup",
        "name": "Webhook Deduplication",
        "moduleName": "WebhookDedup",
        "sourceNodeId": "n-idempotency",
        "variables": [
          { "name": "seen", "initial": false, "allowedValues": [false, true] },
          { "name": "charged", "initial": 0, "allowedValues": [0, 1, 2] }
        ],
        "actions": [
          {
            "id": "act-first",
            "name": "ProcessFirst",
            "guard": "~seen",
            "updates": { "seen": "TRUE", "charged": "charged + 1" }
          },
          {
            "id": "act-dup",
            "name": "IgnoreDuplicate",
            "guard": "seen",
            "updates": {}
          }
        ],
        "invariants": [
          { "id": "inv-once", "name": "ChargedAtMostOnce", "expr": "charged <= 1" }
        ],
        "goals": [
          { "id": "goal-done", "name": "Processed", "expr": "seen /\\ charged = 1" }
        ],
        "terminalExpr": "seen",
        "maxStates": 200
      }
    },
    { "op": "setMode", "mode": "tla" }
  ]
}
EOF

node bin/bmap.mjs check-tla payment-webhooks model-webhook-dedup
```

### 5. Export Standard `.tla` and `.cfg` Files

```bash
node bin/bmap.mjs export-tla payment-webhooks model-webhook-dedup
# Or raw text:
node bin/bmap.mjs export-tla payment-webhooks model-webhook-dedup --raw-tla
node bin/bmap.mjs export-tla payment-webhooks model-webhook-dedup --raw-cfg
```

## TLA+ Expression Syntax Supported by Branch Map

- Boolean operators: `/\` (and), `\/` (or), `~` (not), `=>` (implies), `TRUE`, `FALSE`
- Comparisons & sets: `=`, `/=`, `<`, `<=`, `>`, `>=`, `\in`, `{1, 2}`, `{"a", "b"}`
- Arithmetic: `+`, `-` (unary & binary), `*`
- Conditionals: `IF <cond> THEN <expr1> ELSE <expr2>`
- Parentheses: `(...)`

## Working with "Focus Branch" Prompts from the User

When the user clicks **Focus Branch** in the panel and pastes the ancestry breadcrumb prompt into chat, it includes the exact `Board: <slug> (rev N) | Node: <nodeId>` header and ancestry path. Keep your response focused on that branch, add concrete child branches (`pro`, `con`, `question`, `decision`) under `parentId: "<nodeId>"` via `bmap.mjs apply --stdin` (or `--file`), and summarize what you added.
