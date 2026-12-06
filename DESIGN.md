# Branch Map — Design & Security Specification

## 1. Purpose & Architecture Overview

**Branch Map** (`id: "branch-map"`) is a zero-dependency native Orca plugin combining:
1. A live collaborative **Mind Map** right-sidebar canvas for structured brainstorming between the user and Orca agents.
2. A safe, deterministic **TLA+ State-Space Explorer & `.tla` / `.cfg` Compiler** supporting multiple formal models per board.

### Runtime Topology

```
Orca Bot / Agent ──(JSON via --stdin / --file)──▶ bin/bmap.mjs
                                                        │
                                                 src/store.ts (path-jailed)
                                                        │
                                            brainstorms/<slug>.bmap.json
                                            brainstorms/.active
                                                        │
                                       fs.watch (80ms debounce) + visibility-gated stat sync
                                                        │
                                                 src/worker.ts (Orca trusted-worker)
                                                        │
                                       orca.panels.handle / orca.panels.post
                                                        │
                                           panel/index.html + panel/app.js
                                        (Orca sandboxed HTML frame, SVG + CSS)
```

### Module Boundaries

| Module | Environment | Responsibility |
| --- | --- | --- |
| `src/schema.ts` | Pure (zero Node/DOM) | `.bmap.json` v1 schema, limits, starter TLA+ templates, strict prototype-pollution-safe validator |
| `src/ops.ts` | Pure (zero Node/DOM) | Immutable atomic ops, optimistic `expectedRevision` conflict checks, bounded undo/redo stack |
| `src/tla.ts` | Pure (zero Node/DOM) | Safe recursive-descent TLA+ parser & budgeted AST evaluator, Levenshtein static linter, deterministic bounded BFS explorer, `.tla` + `.cfg` compiler |
| `src/layout.ts` | Pure (zero Node/DOM) | Non-overlapping horizontal Mind Map tree layout, layered BFS TLA+ state-graph layout, token-efficient Ancestry Breadcrumb & counterexample prompt builders |
| `src/store.ts` | Node built-ins only | Path-jailed `brainstorms/` store, strict slug validation, `lstat` symlink rejection, 512 KiB cap, Windows-safe atomic rename with bounded retry |
| `src/protocol.ts` | Shared types | End-to-end typed `PluginRequests` and `PluginPanelEvents` declaration merging on `'orca'` |
| `src/worker.ts` | Orca trusted-worker | Panel RPC handlers, debounced `fs.watch` (80 ms), panel-visibility-gated `mtimeMs/size` fallback sync, live push updates |
| `bin/bmap.mjs` | Node 22+ ESM CLI | Zero-dep CLI sharing `src/*.ts` directly; accepts JSON via `--stdin` or `--file` |
| `src/panel/app.ts` → `panel/app.js` | Orca sandboxed HTML frame | Vanilla SVG + CSS UI using `--orca-*` theme variables, zero `innerHTML`/`outerHTML`, view state in `orca.storage` |

## 2. Domain vs. View State Separation

- **Domain state (`.bmap.json`)**: `version`, `id`, `title`, `revision`, `mode`, `nodes[]`, `links[]`, `tlaModels[]`, `updatedAt`. No UI state is ever stored on disk.
- **View state (`orca.storage` via `storage:own`)**: per-board `panX`, `panY`, `zoom`, `tlaPanX`, `tlaPanY`, `tlaZoom`, `collapsedIds`, `selectedNodeId`, `selectedModelId`, `activeLens`, `indexOpen`, `indexFilter`, `editorOpen`, `editorTab`.

## 3. Security Model & Mitigations

| Threat | Mitigation |
| --- | --- |
| Over-privileged Orca plugin | Manifest declares **only** `storage:own`. Zero `terminal:write`, zero `workspace:*`, zero `agent:*`, zero shell or network capabilities. |
| Code injection via TLA+ expressions | Zero `eval()` and zero `new Function()`. Expressions are tokenized and parsed by a strict recursive-descent parser (`src/tla.ts`) supporting only TLA+ scalar/boolean/set/arithmetic operators. Function calls, property access (`.`), indexing (`[]`), and semicolons are rejected at lex/parse time. |
| Denial of Service (infinite loops / state explosion) | Hard safety caps enforced in `src/schema.ts` and `src/tla.ts`: max 256 tokens per expression, max AST depth 32, max 50,000 AST eval ops per exploration, max 500 states (`maxStates` hard ceiling), max 2,000 transitions, max 500 nodes, max 20 TLA+ models, max 512 KiB serialized document size. |
| Prototype pollution (`__proto__`, `constructor`, `prototype`) | `safeJsonParse` (custom JSON reviver) and `findForbiddenKeys` recursively reject forbidden keys across board documents, CLI inputs, and op payloads. |
| Path traversal & symlink escapes | `BrainstormStore` enforces strict slug regex `^[a-z0-9][a-z0-9-]{0,63}$`, verifies `path.resolve` containment inside `brainstorms/`, and checks `fs.lstat` on both the directory and every file before read/write/delete to reject symlinks. |
| Windows file corruption / lock races | Atomic writes create an exclusive (`wx`, mode `0600`) temporary file in the same directory, `sync()` + `close()`, and `rename()` with bounded retry (3 × 25 ms on `EBUSY`/`EPERM`/`EACCES`). |
| Cross-Site Scripting (XSS) in panel UI | Panel constructs all HTML and SVG exclusively via `document.createElement`, `document.createElementNS`, and `textContent`. Zero `innerHTML`, zero `outerHTML`, zero inline scripts or dynamic URLs. |
| Supply-chain bloat | Zero third-party runtime npm dependencies; no `node_modules` directory. |
| Background CPU drain | `src/worker.ts` runs its `mtimeMs/size` fallback stat check **only** while at least one panel is registered as open and visible, stopping both watcher and timer on hide, lease expiry, or `deactivate()`. |
