# Mac CI Intake Gate — Canonical Design & Contract (v2, post-Eternity F1–F7 revision)

- **Status**: Revised for Eternity re-audit (`bot-38094207/macos-ci-intake-gate-20261229/t1b-eternity-design-reaudit`)
- **Owner**: Shiratsuru (`bot-38094207`, Testgate & CI Environment Coordinator)
- **Target canonical paths on adoption**:
  - `kitepon/testgate`: `docs/mac-ci-intake-gate.md`, `docs/feature-map.md`, `docs/ci-template.md`, `docs/architecture/modules/core/module.json`, `docs/architecture/modules/core/README.md`
- **Governing Owner Directives (2026-12-29 JST)**:
  1. **16:33 JST**: Mechanically enforce Linux-first + macOS-only non-duplicate CI at CI intake while keeping Linux full and Windows independent.
  2. **16:35 JST**: No Linux re-run loop — static/reachability duplicate check MUST run BEFORE the Linux full suite starts (in `classify`, step budget `<= 5s`) so bad Mac test lists fail immediately without wasting Linux or Mac time.
  3. **16:37 JST**: **NO MacBook host `job-started` hook** (*"hookにする話じゃないですね。もしhookなら撤去した方がいい。CIの受付機構の問題。"*). Keep MacBook Air host hooks untouched (orphan reaper only). All gate logic lives strictly in the CI intake layer.
  4. **16:39–16:44 JST**: Rejection logs MUST emit actionable self-service fix instructions in stderr and `::error::` annotations. **NO GitHub Runner Group repository allowlist** (*"許可リスト？何を守ってんのそれ。全部でいいじゃん。"*): keep `macos-native` open to all org repos; enforce strictly via CI intake (`classify` + `ownership` + `testgate check-mac-scope`) and branch protection Required Status Checks.
  5. **2026-10-31 JST (Brid `docs/host-responsibility.md`)**: No cross-product resource scheduling or waiting on MacBook Air.

---

## 1. End-to-End Architecture & Data-Flow Diagram

```mermaid
flowchart TD
  EV["GitHub Event (pull_request / push / schedule / workflow_dispatch)"] --> OWN["Job: ownership (ubuntu-latest, Required Status Check on public repos)"]
  EV --> CL["Job: classify (ubuntu-latest or linux-workstation, Required Status Check)"]

  OWN --> OWN_CHK["Scan all .github/workflows/*.yml: verify classify invokes check-mac-scope and no ungated macos-native jobs exist"]

  subgraph INTAKE["CI Intake Layer (runs BEFORE Linux/Windows/Mac)"]
    CL --> PLAN["Step 1: plan (product_change, environments, prior_full)"]
    PLAN -->|product_change=false| DOCS["Run docs check only -> skip full CI"]
    PLAN -->|product_change=true & no macos-native| OUT_NOMAC["Emit mac_scope_verified=false (not needed)"]
    PLAN -->|product_change=true & macos-native requested| FETCH["Fetch pinned 40-char SHA kitepon/testgate into runner.temp/testgate (no npm ci)"]
    FETCH --> CHECK["Step 2: testgate check-mac-scope (step budget <= 5s, static check + workflow binding check)"]
    CHECK -->|REJECT exit 1| FAIL["Emit ::error:: annotations + self-service fix guide -> FAIL classify"]
    CHECK -->|PASS exit 0| OUT_OK["Emit mac_scope_verified=true, mac_mode, mac_scope_json"]
  end

  OUT_NOMAC --> LINUX["Job: linux (needs: classify, linux-workstation: full or diff-scoped suite)"]
  OUT_NOMAC --> WIN["Job: windows (needs: classify, windows-native: independent)"]
  OUT_OK --> LINUX
  OUT_OK --> WIN

  LINUX -->|success| MAC["Job: macos (needs: [classify, linux], macos-native: reads .testgate-mac.json / PRODUCT_CI_MAC_SCOPE_JSON as single source of truth)"]
  LINUX -->|failure / cancelled| MAC_SKIP["Job: macos SKIPPED (MacBook Air never scheduled)"]
  LINUX -->|skipped & workflow_dispatch env=macos-native OR prior_full has linux-workstation| MAC

  DOCS --> GATE["Job: gate (needs: [classify, linux, windows, macos], if: always(), Required Status Check)"]
  FAIL --> GATE
  LINUX --> GATE
  WIN --> GATE
  MAC --> GATE
  MAC_SKIP --> GATE
  OWN_CHK --> BP["Branch Protection on main (public repos require ownership + full / classify + full / gate)"]
  GATE --> BP
```

### Key Properties
- **Fast fail (step budget `<= 5s`)**: Invalid, unbound, or Linux-duplicate macOS test lists fail in `classify` before `linux`, `windows`, or `macos` ever start (zero wasted Linux or Mac runner minutes; zero Linux re-run loop).
- **Single source of truth (F1 fix)**: `.testgate-mac.json` is the ONLY list of macOS tests. Each repo's macOS runner reads `.testgate-mac.json` directly (or `PRODUCT_CI_MAC_SCOPE_JSON` exported by `classify`), eliminating duplicate hardcoded arrays in JS/Makefile scripts.
- **Linux-first with `always()` dispatch/prior-full safety (F3 fix)**: `macos` has `needs: [classify, linux]` and an explicit `if: always() && ...` guard so `workflow_dispatch(environment=macos-native)` and `prior_full` linux skips still run `macos`, while any `linux` failure/cancel skips `macos`.
- **Windows independent**: `windows` has `needs: [classify]` only; never waits on Linux or Mac.
- **Zero host hooks, zero Runner Group allowlist**: MacBook Air host remains strictly on `factory-runner-scaler.mjs` (`maxRunning: 1`) + `factory-runner-reap-orphans.sh`, open to all org repos.

---

## 2. Module Ownership & Public Contracts

| Component | Owner (Bot ID) | Canonical Path | Public Port (`provides`) | Consumes (`uses`) | State Ownership |
| --- | --- | --- | --- | --- | --- |
| `testgate` (`core`) | Shiratsuru (`bot-38094207`) | `kitepon/testgate`: `lib/mac-scope.mjs`, `bin/testgate.mjs`, `docs/mac-ci-intake-gate.md`, `docs/ci-template.md`, `docs/feature-map.md`, `docs/architecture/modules/core/module.json`, `docs/architecture/modules/core/README.md` | CLI `testgate check-mac-scope [--cwd DIR] [--manifest PATH] [--override-full] [--gha-annotations]` -> JSON stdout + `::error::` stderr + exit `0\|1\|2` | Repo filesystem (read-only). Zero external deps; does NOT import `adapters/` | Stateless |
| Product Manifest | Each Product Coordinator | `<product-repo>/.testgate-mac.json` | Declarative schema v1 (`version`, `mode`, `tests`, `smokeTests`, `allowedWorkflows`) | None | Version-controlled in product repo |
| Product Runner Script | Each Product Coordinator | `<product-repo>/scripts/run-product-ci-tests.mjs` (or `Makefile` / `scripts/run-ci.mjs` / `scripts/run-tests.mjs`) | Reads `.testgate-mac.json` (or `PRODUCT_CI_MAC_SCOPE_JSON`) directly on `darwin`; branches on `mode` (`narrowed`, `macos-build`, `override-full`, `ios-app`) | `.testgate-mac.json` / `PRODUCT_CI_MAC_SCOPE_JSON` (preserved through any env allowlists such as Spotter `PASSED_THROUGH`) | Stateless |
| Product CI Workflows | Each Product Coordinator | `<product-repo>/.github/workflows/*.yml` | `ownership` + `classify` intake step, `linux`/`windows`/`macos` job graph, `gate` final verifier | Pinned 40-char SHA `kitepon/testgate` fetched into `${{ runner.temp }}/testgate` (no `npm ci`, system Node >= 20) | Stateless GitHub Actions run outputs |
| Branch Protection | Each Product Coordinator | GitHub Repo Branch Protection (`main`) | Public repos require `ownership`, `full / classify`, `full / gate`. Private repos (`ServerManager`, `nextflic`): see Section 3.4 | None | GitHub Repo settings |
| MacBook Air Host Runner | Dorothy (`bot-62c62f61`) / Trina (`bot-25d171c3`) | `kitepon/dotagents` scaler & reaper | **UNTOUCHED** (no host hook; Runner Group open to all org repos) | None | Existing scaler/reaper only |

Boundary rules:
- `lib/mac-scope.mjs` lives inside `testgate` `core` and MUST NOT import `adapters/` internals.
- Local `npm test` remains standalone without `testgate` (`products.standalone`).
- In `t2`, `docs/architecture/modules/core/module.json`, `docs/architecture/modules/core/README.md`, `docs/feature-map.md`, and `bin/testgate.mjs` usage string are updated together so `who-owns.mjs --repo <clone> --all --check` passes (F7 fix).

---

## 3. Public Contracts

### 3.1 Product Manifest Schema (`.testgate-mac.json`, v1)

```json
{
  "version": 1,
  "mode": "narrowed",
  "tests": [
    "test/seat-env.test.mjs",
    "test/tmux-pty.test.mjs"
  ],
  "allowedWorkflows": [
    {
      "file": ".github/workflows/runtime.yml",
      "reason": "macos-build",
      "maxTimeoutMinutes": 60
    }
  ]
}
```

| Field | Required | Allowed Values & Rules |
| --- | --- | --- |
| `version` | Yes | Integer `1` |
| `mode` | Yes | `"narrowed"` \| `"ios-app"` \| `"macos-build"` \| `"none"` |
| `tests` | When `mode == "narrowed"` | Non-empty array of concrete repo-relative POSIX file paths. No globs (`*`, `?`, `[`), no `..`, no absolute paths, no directories, no duplicates. Must be omitted or empty for other modes. |
| `smokeTests` | Optional when `mode == "macos-build"` | Array of `<= 5` concrete repo-relative test file paths (same hygiene + OS-surface reachability rules). |
| `allowedWorkflows` | Optional | Array of `{ file, reason: "macos-build" \| "ios-app", maxTimeoutMinutes? }` declaring secondary workflows that legitimately target `macos-native` (e.g., `aiterm-mcp` `runtime.yml` binary packaging, `nextflic` `screens.yml`). Any `macos-native` workflow neither gated by `classify` + `linux` nor declared here fails with `UNGATED_MACOS_WORKFLOW` (F2 fix). |

### 3.2 Runner Consumption Contract (F1 & F7 fix — Eliminating Split-Brain Drift)
Every `mode: "narrowed"` / `"macos-build"` repository MUST consume `.testgate-mac.json` directly as its single source of truth on `darwin`:
1. **No duplicate hardcoded test arrays**: Runner scripts (`scripts/run-product-ci-tests.mjs`, `scripts/run-tests.mjs`, `scripts/run-ci.mjs`, `scripts/product-ci-tests.mjs`, `Makefile`) read `.testgate-mac.json` (or env `PRODUCT_CI_MAC_SCOPE_JSON` exported by `classify` — preserved across any env-filtering allowlist such as Spotter `PASSED_THROUGH`).
2. **Multi-runner / monorepo partitioning**: Monorepos with multiple test runners (e.g., Lattice `test/*.test.mjs` via `node --test` + `sensor/__tests__/*.test.ts` via `vitest`; Caveat `packages/`/`apps/` via `vitest` + `scripts/` via `node --test`) partition the single `tests` array from `.testgate-mac.json` by path prefix/extension inside their runner script.
3. **Mode branching (F7 fix)**:
   - `mode == "override-full"` (from `--override-full` on `workflow_dispatch` `macos_full: true`): `macos` job sets `PRODUCT_CI_MACOS_FULL=1` and runs the full suite — NEVER passes empty `tests: []` to `node --test` / `vitest`.
   - `mode == "narrowed"`: runs build/precheck + ONLY `tests` from `.testgate-mac.json`.
   - `mode == "macos-build"`: runs macOS build/packaging steps + optional `smokeTests` (`<= 5`).
   - `mode == "ios-app"`: runs `xcodebuild` / Swift test flow; OS-independent Python/JS scripts run on `ubuntu-latest` / `linux-workstation`.
4. **Static binding check (`MAC_WORKFLOW_UNBOUND`)**: `check-mac-scope` verifies that at least one workflow or script invoked by `macos-native` references `.testgate-mac.json` or `PRODUCT_CI_MAC_SCOPE_JSON`.

### 3.3 Exact Workflow Graph & `macos.if` / `gate` Contract (F3 & F5 fix)

**Fetch in `classify` (F5 fix)**: Works on both `ubuntu-latest` and `linux-workstation` (system Node `>= 20`, zero `npm ci`):
```bash
rm -rf "${{ runner.temp }}/testgate"
git init -q "${{ runner.temp }}/testgate"
git -C "${{ runner.temp }}/testgate" fetch -q --depth 1 https://github.com/kitepon/testgate.git <40-char-sha>
git -C "${{ runner.temp }}/testgate" checkout -q FETCH_HEAD
node "${{ runner.temp }}/testgate/bin/testgate.mjs" check-mac-scope --gha-annotations ...
```
`~5s` is the `check-mac-scope` step budget (checkout + git fetch + `node ... check-mac-scope`).

**Exact `macos` job condition (F3 fix)**:
```yaml
macos:
  needs: [classify, linux]
  if: >-
    always() &&
    needs.classify.result == 'success' &&
    needs.classify.outputs.product_change == 'true' &&
    needs.classify.outputs.mac_scope_verified == 'true' &&
    contains(fromJSON(needs.classify.outputs.environments), 'macos-native') &&
    (
      needs.linux.result == 'success' ||
      (
        needs.linux.result == 'skipped' &&
        (
          (github.event_name == 'workflow_dispatch' && inputs.environment == 'macos-native') ||
          contains(needs.classify.outputs.prior_full, '"linux-workstation"')
        )
      )
    )
```

**`gate` & `aiterm-mcp` compatibility (F3 fix)**:
- `gate` takes `needs: [classify, linux, windows, macos]` with `if: always()` and aggregates per-OS results (`linux`, `windows`, `macos`) into a single `FULL_RESULT` (`success` if every planned environment succeeded or was satisfied by `prior_full`; `skipped` if `product_change == 'false'`; otherwise `failure`).
- `aiterm-mcp` compatibility: `product-ci-plan.mjs` `priorFullEnvironments` matches both legacy `full (<env>)` and split job names (`linux`, `windows`, `macos` -> `linux-workstation`, `windows-native`, `macos-native`), and `ci.yml` `publish` keeps `needs: [ownership, full]` (where `full` is the reusable workflow whose `gate` job determines overall success).

### 3.4 Workflow Scan & Branch Protection Posture (F2 fix)
1. **Full `.github/workflows/*.yml` scan**: `check-mac-scope` scans EVERY workflow file in `.github/workflows/` (not only the caller). Every job whose `runs-on` references `macos-native` MUST either:
   - be gated in the workflow (`needs` includes `classify` and `linux`, `classify` invokes `testgate check-mac-scope`, and `--override-full` is gated behind `github.event_name == 'workflow_dispatch' && inputs.macos_full == true`), OR
   - be explicitly listed in `.testgate-mac.json` `allowedWorkflows`.
   Otherwise `check-mac-scope` fails with `UNGATED_MACOS_WORKFLOW` or `UNCONDITIONAL_OVERRIDE_FULL`.
2. **Public repos (7 repos: `aiterm-mcp`, `Lattice`, `Spotter`, `Caveat`, `dotagents`, `Throughline`, `peertable`)**:
   - Required Status Checks on `main`: `ownership`, `full / classify`, `full / gate`.
   - `ownership` (running on `ubuntu-latest`) also invokes `testgate check-mac-scope --workflows-only` (or verifies `.github/workflows/` calls `check-mac-scope`) so a PR editing `.github/workflows/` to strip `check-mac-scope` cannot pass `ownership` even if it fakes `classify` green.
3. **Private repos (`ServerManager`, `nextflic`)**:
   - Current GitHub plan returns HTTP 403 for private-repo branch protection/rulesets, so branch protection is NOT assumed for private repos.
   - `ServerManager`: removes `macos-native` from its CI workflow matrix (`mode: "none"`).
   - `nextflic`: moves its 2 Python tests (`tools/test_*.py`) to `ubuntu-latest`, sets `.testgate-mac.json` `mode: "ios-app"`, and declares `screens.yml` in `allowedWorkflows`.

### 3.5 CLI Port (`testgate check-mac-scope`)
```text
node <testgate>/bin/testgate.mjs check-mac-scope
  [--cwd <repo-root>]          # default: process.cwd()
  [--manifest <rel-path>]      # default: .testgate-mac.json
  [--override-full]            # ONLY when github.event_name == 'workflow_dispatch' && inputs.macos_full == true
  [--workflows-only]           # run workflow/binding scan only (for ownership job)
  [--gha-annotations]          # emit ::error:: lines (auto-enabled when GITHUB_ACTIONS=true)
```
Exit codes: `0` pass, `1` rejected (contract violations), `2` invalid CLI args / unreadable `--cwd`.

---

## 4. Static Reachability & Anti-Duplicate Rules (`lib/mac-scope.mjs`) (F4, F6, F7 fixes)

Hard bounds: wall-clock budget `3500 ms`, max repo walk entries `50,000`, max source file bytes `2 MB`, max visited modules per test `500`, **max static import depth `<= 2`** (test file = depth 0, direct local imports = depth 1, their local imports = depth 2). Ignores `.git`, `node_modules`, `dist`, `build`, `.next`, `target`, `vendor`, `_work*`.

### Evaluation Order (F7 fix: `mode == "none"` BEFORE `--override-full`)
1. **Manifest presence & schema**: Valid JSON, `version === 1`, valid `mode` -> else `MANIFEST_MISSING` / `MANIFEST_INVALID`.
2. **`mode == "none"` guard (evaluated BEFORE `--override-full`)**: Rejects with `MACOS_NOT_APPLICABLE` if `macos-native` is requested (even with `--override-full`).
3. **Workflow & binding scan (F1 + F2)**: Scan `.github/workflows/*.yml` for ungated `macos-native` jobs (`UNGATED_MACOS_WORKFLOW`), unconditional `--override-full` (`UNCONDITIONAL_OVERRIDE_FULL`), and missing `.testgate-mac.json`/`PRODUCT_CI_MAC_SCOPE_JSON` runner binding (`MAC_WORKFLOW_UNBOUND`).
4. **`--override-full` short-circuit**: If passed (and steps 1–3 passed), exit `0` with `mode: "override-full"`, `tests: []`, `reason: "explicit_workflow_dispatch_override"`.
5. **`ios-app` marker proof (F6 fix)**: Exclude `test/`, `tests/`, `__tests__/`, `fixtures/`, `examples/`, `vendor/`. Require either `*.xcodeproj/project.pbxproj`, root/app `Package.swift`, or `project.yml` containing XcodeGen Apple target keys (`bundleIdPrefix` or `platform:\s*(iOS|macOS|tvOS|watchOS)`). Else `IOS_APP_MARKER_MISSING`.
6. **Path hygiene (`narrowed` / `macos-build.smokeTests`)**: Concrete repo-relative paths, no globs/`..`/duplicates, every file exists -> else `EMPTY_TEST_LIST`, `INVALID_TEST_PATH`, `DUPLICATE_TEST_ENTRY`, `TEST_FILE_NOT_FOUND`.
7. **Anti-full-suite scaled cap (F4 fix)**:
   - Discover `totalRepoTests` matching `*.test.{js,mjs,cjs,ts,tsx,mts,cts}`, `*.spec.{js,mjs,cjs,ts,tsx}`, `*.integration.{js,mjs,cjs,ts,tsx}`, `tests/**/*.sh`, `test_*.py`, `*_test.py`, `*_test.go`.
   - For `narrowed`:
     - If `totalRepoTests > 10`: `tests.length <= Math.min(45, Math.max(30, Math.ceil(totalRepoTests * 0.05)))` AND `tests.length / totalRepoTests <= 0.30`. (For Lattice 820 tests: cap = `41`, passing 31–33 valid darwin tests cleanly.)
     - If `5 < totalRepoTests <= 10`: `tests.length < totalRepoTests`.
   - For `macos-build.smokeTests`: `<= 5`.
   - Violations: `MAC_SCOPE_TOO_BROAD` / `MAC_SCOPE_FULL_SUITE`.
8. **Scoped static reachability OS-surface proof (F4 fix)**:
   - **Comment stripping**: Strip `//...`, `/*...*/` (JS/TS/Go/Rust), and `#...` (shell/Python) before signal matching so prose comments like `"on macOS"` or `"tmux"` do NOT trigger false positives.
   - **Shared test-helper exclusion**: Do NOT traverse into or count signals from shared test harness helpers matching `/(^|\/)(.*test-env.*|.*seat-env.*|helpers\/|fixtures\/|.*tmp\.(m?js|cjs|ts))$/` (prevents Throughline `./test-env.mjs` / Caveat / Lattice shared-helper false passes).
   - **Import resolution rules**:
     - Relative `./` and `../` imports: resolve exact path, `.js`/`.mjs` -> `.ts`/`.tsx`/`.mts` twin, `dist/<p>.js` -> `src/<p>.ts`, directory `index.{ts,js,mjs}`.
     - `package.json` `#imports` subpath maps and workspace packages (`packages/*`, `apps/*`, `sensor/*`) resolved via repo `package.json` workspaces.
     - Shell `.sh` files: resolve `source <path>` / `. <path>` relative to repo root or script dir.
   - **Strong OS-surface signals (per file type)**:
     - **JS/TS/Python/Go/Rust** (at least one strong signal in `Reach(T)` depth `<= 2`):
       - Explicit platform/darwin: `\bdarwin\b`, `process\.platform`, `os\.platform\s*\(`, `os\.type\s*\(`, `sys\.platform`, `runtime\.GOOS`, `target_os\s*=\s*"macos"`, `//go:build\s+.*darwin`, `launchctl`, `launchd`, `LaunchAgents`, `LaunchDaemons`, `xcrun`, `xcodebuild`, `xcodegen`, `codesign`, `dseditgroup`, `sysctl`, `sw_vers`, `osascript`, `pbcopy`, `pbpaste`, `swiftc`, `\.swift\b`, `\.mm\b`, `keychain`, `security\s+(find|add|delete)-`, `write-ban`, `DYLD_`
       - OS-level IPC / PTY / signals / FS semantics: `process\.kill\b`, `\b(SIGTERM|SIGINT|SIGKILL|SIGHUP)\b`, `\btmux\b`, `node-pty`, `\.sock\b`, `\b(symlink|symlinkSync|lstat|lstatSync|chmod|chmodSync|umask|flock)\b`, `fs\.watch`
     - **Shell `.sh` files only**: `uname`, `launchctl`, `chmod`, `umask`, `ln -s`, `kill`, `trap`, `dseditgroup`, `sysctl`, `sw_vers`, `security`, `tmux`. (`exec` is NOT a signal in JS/TS, preventing `DatabaseSync.exec()` / `RegExp.exec()` false passes.)
     - **Explicitly excluded as standalone signals**: bare `child_process`, `node:net`, `createServer`, `realpath`, generic `node:fs`/`node:path`/`node:os` (`tmpdir`/`homedir`), `node:test`/`node:assert`.
   - **Budget safety (`guards.unknown-is-not-danger`)**: If 3,500 ms budget expires, emit `REACHABILITY_BUDGET_EXCEEDED` warning and allow unwalked files.

---

## 5. Actionable Rejection Output Contract

When `check-mac-scope` rejects (exit `1`), stderr emits both `::error::` annotations and a structured remediation guide naming exact offending files, reason codes, concrete fix steps, and a pointer to `https://github.com/kitepon/testgate/blob/main/docs/ci-template.md#os-split-macos-ci-contract` so any AI can self-repair directly from the CI failure log.

---

## 6. State Transition Table (`state x event -> next state`)

Stateless per workflow run (zero persistent state on runners; restart/re-run begins at `IDLE`).

| Current State | Event | Next State | Action / Effect |
| --- | --- | --- | --- |
| `IDLE` | PR / push / schedule / dispatch | `INTAKE_CLASSIFY` | Start `classify` (`ubuntu-latest` or `linux-workstation`) and `ownership` (`ubuntu-latest`) |
| `INTAKE_CLASSIFY` | `product_change == false` (docs-only) | `DOCS_ONLY_PASS` | Run docs check; skip `linux`, `windows`, `macos` |
| `INTAKE_CLASSIFY` | `macos-native` not in `environments` | `LINUX_AND_WIN_RUNNING` | Skip `check-mac-scope`; start `linux` and/or `windows` |
| `INTAKE_CLASSIFY` | `check-mac-scope` exit `1` | `INTAKE_REJECTED` | Emit `::error::` + fix guide; `linux`, `windows`, `macos` NEVER start |
| `INTAKE_CLASSIFY` | `check-mac-scope` exit `0` (or budget warning) | `LINUX_AND_WIN_RUNNING` | Export `mac_scope_verified=true`, `mac_mode`, `mac_scope_json`; start `linux` + `windows` |
| `INTAKE_CLASSIFY` | `workflow_dispatch(environment=macos-native)` & check exit `0` | `MAC_RUNNING` | `linux` skipped; `macos` `if: always() && ...` runs `mac_scope_json` (or `PRODUCT_CI_MACOS_FULL=1`) |
| `INTAKE_REJECTED` | Fix `.testgate-mac.json` / workflow & push | `INTAKE_CLASSIFY` | **Self-exit**: re-evaluates in `<= 5s` |
| `INTAKE_REJECTED` | `workflow_dispatch(macos_full=true)` (when `mode != "none"`) | `INTAKE_CLASSIFY` | **Self-exit**: passes via `--override-full` |
| `LINUX_AND_WIN_RUNNING` | `linux` fails or cancelled | `MAC_SKIPPED` | `macos` skipped; MacBook Air never scheduled; `windows` finishes independently |
| `LINUX_AND_WIN_RUNNING` | `linux` succeeds (or skipped via `prior_full`) | `MAC_RUNNING` | Start `macos` on `macos-native` reading `.testgate-mac.json` / `PRODUCT_CI_MAC_SCOPE_JSON` |
| `MAC_RUNNING` | `macos` succeeds (and `linux` + `windows` ok) | `GATE_PASS` | `gate` exits `0` |
| `MAC_RUNNING` | `macos` fails / times out / cancelled | `GATE_FAIL` | `gate` exits `2` |
| `ANY` (Bypass attempt) | PR removes `check-mac-scope` or `gate` | `MERGE_BLOCKED` | Public repos: `ownership` fails workflow scan + branch protection (`ownership`, `full / classify`, `full / gate`) blocks merge |

---

## 7. Guard Compliance (`SECTION guards`)
- **Named Protection**: Prevents **wrong target connection** (routing OS-independent Linux suites onto the single-slot shared MacBook Air runner).
- **Zero unnamed/excess guards**: No MacBook host hook (16:37 JST ruling) and no GitHub Runner Group allowlist (16:44 JST ruling).
- **Unknown Is Not Danger**: 3.5s reachability budget exhaustion warns and allows.
- **Self-Exit Proven**: Fix manifest/workflow + push (`<= 5s`), `workflow_dispatch(macos_full=true)`, or `ios-app`/`macos-build` mode.
