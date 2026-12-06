# Branch Map — Orca Plugin

> **Turn linear AI chats into live collaborative Mind Maps and formally verified TLA+ state machines right inside Orca's sidebar.**

Long brainstorming conversations with AI agents flatten naturally branching ideas, trade-offs, and protocol edge cases into a single scrolling wall of text. **Branch Map** pairs a live, interactive **Mind Map** canvas with a safe, deterministic, zero-dependency **TLA+ State-Space Explorer & Compiler** so you and your Orca agents can explore alternatives visually and mathematically verify state machines side-by-side in real time.

---

## Screenshots

### Live Mind Map Mode
Branch ideas, decisions, pros, cons, open questions, and cross-links while your Orca bot updates the tree live with a 3-second highlight pulse:

![Branch Map Mind Map Mode](docs/images/mind-map-view.png)

### Safe TLA+ State Explorer Mode
Compare competing protocol designs side-by-side, inspect shortest invariant counterexample traces, step through state transitions, and export standard `.tla` + `.cfg` files for TLC:

![Branch Map TLA+ State Explorer Mode](docs/images/tla-mode-view.png)

---

## Key Features

### 1. Live Collaborative Mind Map Mode
- **Pan & Zoom Horizontal SVG Canvas**: Deterministic non-overlapping tree layout with semantic color accents for `root`, `idea`, `decision`, `pro`, `con`, `question`, and `parked` branches, plus dashed labeled cross-links between branches.
- **Quick Branch Index**: Collapsible sidebar index with instant filtering (`all | decision | question | parked`) so large brainstorms stay navigable.
- **Inline Branch Inspector**: Edit titles, summaries, and kinds directly in the panel, add child branches, reparent, collapse subtrees, or promote any branch into a linked TLA+ model with one click (**Promote -> TLA+**).
- **Real-Time Bot Sync**: External updates written by an agent via `bin/bmap.mjs` sync live over debounced `fs.watch` (80 ms) + visibility-gated stat polling and highlight newly added or modified nodes for 3 seconds.

### 2. Safe In-Memory TLA+ State-Space Explorer (3 View Lenses)
- **Multi-Model Switcher**: Attach up to 20 competing TLA+ models to a single board (for example, `Safe: Optimistic Revision Sync` vs. `Buggy: Whole-File Overwrite`).
- **Pre-Flight Static Linter**: Catches undefined variable typos with Levenshtein *"Did you mean…?"* hints before exploration runs.
- **Deterministic Bounded BFS Explorer**: Explores reachable states in memory (zero external Java/TLC install needed for rapid iteration) to detect **shortest invariant counterexample traces**, **deadlocks** (with optional `terminalExpr` for expected terminal states), **goal reachability**, and **dead actions**.
- **3 Interactive View Lenses**:
  1. **Counterexample Trace**: Step-by-step shortest failing path with per-step variable diffs and failing state snapshot.
  2. **Step-by-Step Debugger**: Interactively choose enabled actions from any state and trace how variables evolve.
  3. **Full State Graph**: Layered BFS SVG graph with variable-diff edge labels and click-to-inspect state details.
- **Standard `.tla` + `.cfg` Compiler**: Generates valid TLA+ modules with `EXTENDS Integers`, `Init`, explicit `UNCHANGED <<...>>`, `Next`, `Spec`, `TypeOK`, invariants, and matching TLC `.cfg` files.

### 3. Two-Way Chat Loop
- **Focus Branch Prompts**: Click **Focus Branch** on any node (or **Focus Model Prompt** on a TLA+ counterexample) to generate a token-efficient *Ancestry Breadcrumb Prompt* (`Root -> Parent -> Selected` + siblings + revision number) ready to paste back into your Orca chat.
- **Companion Bot Skill**: Drop [`skills/branch-map/SKILL.md`](skills/branch-map/SKILL.md) into your Orca bot's `skills/` directory so the bot knows how to create boards, branch ideas live, and verify TLA+ models via `bin/bmap.mjs`.

### 4. Atomic Operations & Optimistic Concurrency
- **Conflict-Safe Edits**: Every write carries an `expectedRevision`. If you edit the board in the panel while a bot prepares an update, the stale CLI write fails cleanly with exit code `2` (`"code": "conflict"`) so the bot re-reads your changes instead of overwriting them.
- **Atomic Persistence & Undo/Redo**: Pure immutable operation engine (`src/ops.ts`) with bounded undo/redo history and exclusive temp-file + `fsync` + retry-safe `rename` writes (`src/store.ts`).

---

## Architecture

```mermaid
flowchart LR
  subgraph OrcaUI["Orca Right-Sidebar Panel (Sandboxed HTML Frame)"]
    Panel["panel/index.html + panel/app.js<br/>Vanilla SVG + CSS (--orca-* tokens)"]
  end

  subgraph Worker["Orca Trusted Worker (storage:own only)"]
    W["src/worker.ts<br/>Panel RPC + 80ms fs.watch + visibility-gated sync"]
    Ops["src/ops.ts & src/schema.ts<br/>Immutable Ops + Strict Validator"]
    TLA["src/tla.ts & src/layout.ts<br/>Safe AST Evaluator + BFS Explorer + Compiler"]
    Store["src/store.ts<br/>Path-Jailed Atomic Store"]
  end

  subgraph Disk["Portable Board Storage"]
    Files["&lt;slug&gt;.bmap.json + .active"]
  end

  subgraph Agent["Orca Bot / AI Agent"]
    Skill["skills/branch-map/SKILL.md"]
    CLI["bin/bmap.mjs<br/>(--stdin / --file JSON)"]
  end

  Panel <-->|"Typed RPC & board.changed events"| W
  W --> Ops
  W --> TLA
  W --> Store
  Store <-->|"Atomic temp-file rename"| Files
  Skill --> CLI
  CLI --> Ops
  CLI --> TLA
  CLI --> Store
```

See [DESIGN.md](DESIGN.md) for module boundaries, domain vs. view state separation, and threat-model details.

---

## Installation

### 1. Direct Install from GitHub (Recommended)

Install directly from GitHub with Orca's CLI:

```bash
orca plugin install janiceho96/orca-plugin-branch-map
```

Orca uses an explicit **two-step capability approval** flow (`ap1-...`) for security:
1. Running `orca plugin install janiceho96/orca-plugin-branch-map` inspects the manifest, shows its requested capabilities (`storage:own` only), and prints an `ap1-...` approval fingerprint.
2. Re-run the install command with `--approve <ap1-fingerprint>` (or approve it in Orca's UI) to complete installation.

### 2. Open the Branch Map Panel

Open the panel from the Orca right-sidebar **Branch Map** icon, or via CLI:

```bash
orca plugin open janiceho96.branch-map --panel branch-map
```

### 3. Install the Companion Bot Skill (Optional, Recommended)

To let your Orca bot update boards and model-check TLA+ specs automatically while chatting, copy [`skills/branch-map/SKILL.md`](skills/branch-map/SKILL.md) into your bot's skills folder:

```bash
# Example: inside an Orca bot home directory
mkdir -p skills/branch-map
cp ~/.orca/plugins/janiceho96.branch-map/skills/branch-map/SKILL.md skills/branch-map/SKILL.md
```

### 4. Portable Board Storage Resolution

Both the plugin worker and `bin/bmap.mjs` resolve the brainstorms directory in the same cross-platform order (Windows, macOS, Linux):
1. `--dir <path>` (CLI flag) or `ORCA_BRANCH_MAP_DIR` environment variable.
2. `../../brainstorms` if the plugin sits inside `<workspace>/plugins/<plugin>` and `<workspace>/brainstorms/` already exists (seamless local dev in an Orca bot workspace).
3. `~/.orca/branch-map/brainstorms` (portable default).

### 5. Local Development Setup

Clone the repository and load it as an Orca dev plugin:

```bash
git clone https://github.com/janiceho96/orca-plugin-branch-map.git
cd orca-plugin-branch-map

# 1. Inspect manifest and capabilities
orca plugin inspect .

# 2. Print the ap1-... approval fingerprint
orca plugin dev load .

# 3. Approve and load
orca plugin dev load . --approve <ap1-fingerprint>

# 4. Open the dev panel
orca plugin open local.branch-map --panel branch-map

# Reload after edits (no re-approval needed when capabilities are unchanged)
orca plugin dev reload .
```

> **Note:** `panel/app.js` is checked into the repository so `orca plugin install` works with zero build step. If you modify `src/panel/app.ts`, rebuild it deterministically with:
> ```bash
> bun build src/panel/app.ts --target=browser --format=iife --outfile=panel/app.js
> ```

---

## Quickstart & Examples

Explore the bundled sample boards, atomic operation payloads, and exported TLA+ specs in [`examples/`](examples/):

| File | Description |
| --- | --- |
| [`examples/optimistic-sync.bmap.json`](examples/optimistic-sync.bmap.json) | Collaborative sync Mind Map + **two competing TLA+ models**: `Safe: Optimistic Revision Sync` (0 violations, goal reachable) vs. `Buggy: Whole-File Overwrite` (3-step `NoLostUpdates` counterexample trace) |
| [`examples/retry-queue.bmap.json`](examples/retry-queue.bmap.json) | Microservice Retry Queue & Dead-Letter Queue Mind Map + verified `RetryQueue` TLA+ model |
| [`examples/api-rate-limiter.bmap.json`](examples/api-rate-limiter.bmap.json) | Token Bucket vs. Sliding Window API Rate Limiter brainstorm + verified `ApiRateLimiter` TLA+ model |
| [`examples/ops-sample.json`](examples/ops-sample.json) | Ready-to-run `apply --file` JSON payload demonstrating `addNode`, `addLink`, and `upsertTlaModel` |
| [`examples/tla/OptimisticSync.tla`](examples/tla/OptimisticSync.tla) & [`.cfg`](examples/tla/OptimisticSync.cfg) | Standard TLA+ module and TLC config exported directly from `examples/optimistic-sync.bmap.json` |
| [`examples/tla/RetryQueue.tla`](examples/tla/RetryQueue.tla) & [`.cfg`](examples/tla/RetryQueue.cfg) | Standard TLA+ module and TLC config exported directly from `examples/retry-queue.bmap.json` |

### Try `bmap.mjs` in 30 Seconds (Requires Node 22+)

```bash
# 1. Model-check the bundled examples directly (no modifications to your boards)
node bin/bmap.mjs check-tla optimistic-sync model-optimistic-sync --dir examples
node bin/bmap.mjs check-tla optimistic-sync model-naive-overwrite --dir examples
node bin/bmap.mjs check-tla retry-queue --dir examples
node bin/bmap.mjs check-tla api-rate-limiter --dir examples

# 2. Export standard TLA+ and TLC config text
node bin/bmap.mjs export-tla optimistic-sync model-optimistic-sync --dir examples --raw-tla
node bin/bmap.mjs export-tla optimistic-sync model-optimistic-sync --dir examples --raw-cfg

# 3. Create a fresh board and apply examples/ops-sample.json
echo '{"title":"Payment Webhooks","slug":"payment-webhooks"}' | node bin/bmap.mjs create --stdin
node bin/bmap.mjs apply payment-webhooks --file examples/ops-sample.json
node bin/bmap.mjs check-tla payment-webhooks model-webhook-dedup
```

On Windows PowerShell, pipe JSON using a single-quoted here-string (`@' ... '@ | node bin/bmap.mjs create --stdin`) or pass `--file <path>`.

---

## TLA+ Expression Syntax Reference

Branch Map parses TLA+ guards, updates, invariants, goals, and `terminalExpr` with a dedicated recursive-descent parser and budgeted AST evaluator (`src/tla.ts`):

| Category | Supported Syntax | Examples |
| --- | --- | --- |
| **Boolean literals & logic** | `TRUE`, `FALSE`, `/\` (and), `\/` (or), `~` (not), `=>` (implies) | `~uiSaved /\ uiBase = diskRev`, `status = "dead" => attempts = maxAttempts` |
| **Comparisons** | `=`, `/=`, `<`, `<=`, `>`, `>=` | `attempts < maxAttempts`, `tokens >= 0 /\ tokens <= capacity` |
| **Sets & membership** | `\in`, `{v1, v2, ...}` | `status \in {"done", "dead"}`, `attempts \in {0, 1, 2, 3}` |
| **Arithmetic** | `+`, `-` (unary & binary), `*` | `attempts + 1`, `tokens - 1`, `diskRev = -1` |
| **Conditionals** | `IF <cond> THEN <expr1> ELSE <expr2>` | `IF tokens + 1 > capacity THEN capacity ELSE tokens + 1` |
| **Grouping & literals** | `(...)`, integers, `"strings"` | `(IF uiSaved THEN 1 ELSE 0) + (IF botSaved THEN 1 ELSE 0)` |

Function calls, property access (`.`), indexing (`[]`), and semicolons are intentionally rejected at lex/parse time.

---

## Security & Privacy Model

Branch Map is engineered for safety-first local operation:

- **Zero Runtime Dependencies**: Plain TypeScript, Node 22+ built-ins, and vanilla browser SVG/CSS — no `node_modules` supply-chain surface.
- **Minimal Orca Capability Footprint**: `orca-plugin.json` requests **only** `storage:own` (for per-board view state like pan/zoom/collapse). Zero `terminal:write`, zero `workspace:*`, zero `agent:*`, zero shell or network capabilities.
- **Zero Dynamic Code Execution or Subprocesses**: Automated static security tests verify zero `eval()`, `new Function()`, `child_process`, `fetch()`, or `node:http(s)` usage across the entire plugin.
- **Hard Resource Budgets**: Enforces strict caps on expressions (256 tokens, AST depth 32, 50,000 AST eval ops per run), state exploration (`maxStates <= 500`, `maxTransitions <= 2,000`), graph size (500 nodes, 500 links, 20 TLA+ models), and serialized board size (**512 KiB**).
- **Path Jail & Symlink Protection**: Strict slug validation (`^[a-z0-9][a-z0-9-]{0,63}$`), `path.resolve` containment checks, `fs.lstat` symlink rejection on directories and files, and prototype-pollution key filtering (`__proto__`, `constructor`, `prototype`).
- **XSS-Safe Rendering**: The panel builds every HTML and SVG element strictly via `document.createElement`, `document.createElementNS`, and `textContent` — zero `innerHTML`, `outerHTML`, or `document.write`.

---

## Testing & Verification

Run the full Orca validation, inspection, static check, and automated test suite:

```bash
orca plugin validate .
orca plugin inspect .
orca plugin check .
orca plugin test .
```

The test suite (`src/tests/`) covers schema validation & security caps, immutable ops & conflict detection, TLA+ parser/evaluator/linter/BFS/compiler, SVG layout & focus prompts, path-jailing/symlink/atomic-write/CLI/portability/static security audits, and full Orca worker lifecycle regression tests.

---

## License

MIT — see [LICENSE](LICENSE).
