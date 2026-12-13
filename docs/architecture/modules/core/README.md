# testgate core module

- Owner: シラツル (`bot-38094207`)
- Manifest: [module.json](./module.json)
- Function & data-flow diagram: [../../../feature-map.md](../../../feature-map.md)
- Registration contract v1: [../../../registration-contract.md](../../../registration-contract.md)
- CI diff-linked template (`--base` / `TESTGATE_BASE`): [../../../ci-template.md](../../../ci-template.md)

## Scope & Ports
- Entry points: `bin/testgate.mjs` (`hook`, `run`, `verify-tree`, `exec-timeout`, `decide`, `inspect`, `post`, stopped `prune`).
- Selection gate: `lib/gate.mjs` (`decide`) resolves external `--base` / `TESTGATE_BASE` via `resolveBaseRef` (merge-base) or falls back to `lastFullPass` in `state.json`.
- PR evidence verification: `lib/pr-evidence.mjs` (`verifyTreeEvidence`, `isValidPrEvidenceRow`) validates `HEAD^{tree}` against `log.jsonl` (accepting `event: "none"` and passing `subset`/`full`/standard-entry `passthrough`, rejecting `treeStable: false` and explicit single-file `passthrough`).
- Command timeout wrapper: `lib/exec-timeout.mjs` (`execTimeout`, `wrapAntigravityTimeout`) enforces process-tree-safe command timeouts (`SIGTERM`→5s→`SIGKILL` on POSIX detached PGID, `taskkill /T /F /PID` on Windows, exit `124`) for non-test `hook antigravity` commands only when `BELLTEAM_BOT_ID` is set (default 180s, override via `TESTGATE_CMD_TIMEOUT_SEC`, excluding `testgate`, `aiterm-wait`, and leading `timeout`).
- Logging & state: `lib/log.mjs`, `lib/git.mjs` (raw `log.jsonl` including `testedCommit`/`treeHash`/`treeId`/`treeStable` on both `run` and `none` rows + internal `state.json`).
