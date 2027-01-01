# testgate core module

- Owner: シラツル (`bot-38094207`)
- Manifest: [module.json](./module.json)
- Function & data-flow diagram: [../../../feature-map.md](../../../feature-map.md)
- Registration contract v1: [../../../registration-contract.md](../../../registration-contract.md)
- CI diff-linked template (`--base` / `TESTGATE_BASE`): [../../../ci-template.md](../../../ci-template.md)

## Scope & Ports
- Entry points: `bin/testgate.mjs` (`hook`, `run`, `check-mac-scope`, `verify-tree`, `exec-timeout`, `decide`, `inspect`, `post`, stopped `prune`).
- Mac CI intake gate: `lib/mac-scope.mjs` (`checkMacScope`, `parseCheckMacScopeArgs`, `formatRejection`) validates `.testgate-mac.json`, `.github/workflows/*.yml` gating/binding, scaled anti-full-suite cap, and depth-<=2 static OS-surface reachability in `classify` before Linux/Mac tests run, emitting self-service `::error::` remediation output on rejection. Design: [../../../mac-ci-intake-gate.md](../../../mac-ci-intake-gate.md).
- Selection gate: `lib/gate.mjs` (`decide`) resolves external `--base` / `TESTGATE_BASE` via `resolveBaseRef` (merge-base) or falls back to the last full pass of the same entry (`lastFullPassByEntry`: root x entry key) in `state.json`.
- PR evidence verification: `lib/pr-evidence.mjs` (`verifyTreeEvidence`, `isValidPrEvidenceRow`) validates `HEAD^{tree}` against `log.jsonl` (accepting `event: "none"` and passing `subset`/`full`/standard-entry `passthrough`, rejecting `treeStable: false` and explicit single-file `passthrough`).
- Command timeout wrapper: `lib/exec-timeout.mjs` (`execTimeout`, `wrapAntigravityTimeout`) enforces process-tree-safe command timeouts (`SIGTERM`→5s→`SIGKILL` on POSIX detached PGID, `taskkill /T /F /PID` on Windows, exit `124`) for non-test `hook antigravity` commands only when `BELLTEAM_BOT_ID` is set (default 180s, override via `TESTGATE_CMD_TIMEOUT_SEC`, otherwise raised to `TESTGATE_FULL_LIMIT_SEC` + 30s, excluding `testgate`, `aiterm-wait`, and leading `timeout`).
- CI-first stop: `lib/ci-first.mjs` (`ciFirstStops`) makes `run` refuse a whole-suite entry (exit 3, `event: "refused"`) only on a host with the `ci-first-host` marker, for a repository declaring `testgate.ciFirst`. Design: [../../../ci-first.md](../../../ci-first.md).
- Logging & state: `lib/log.mjs`, `lib/git.mjs` (raw `log.jsonl` including `testedCommit`/`treeHash`/`treeId`/`treeStable` on both `run` and `none` rows + internal `state.json`).
