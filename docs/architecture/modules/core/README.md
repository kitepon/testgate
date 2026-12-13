# testgate core module

- Owner: シラツル (`bot-38094207`)
- Manifest: [module.json](./module.json)
- Function & data-flow diagram: [../../../feature-map.md](../../../feature-map.md)
- Registration contract v1: [../../../registration-contract.md](../../../registration-contract.md)
- CI diff-linked template (`--base` / `TESTGATE_BASE`): [../../../ci-template.md](../../../ci-template.md)

## Scope & Ports
- Entry points: `bin/testgate.mjs` (`hook`, `run`, `decide`, `inspect`, `post`, stopped `prune`).
- Selection gate: `lib/gate.mjs` (`decide`) resolves external `--base` / `TESTGATE_BASE` via `resolveBaseRef` (merge-base) or falls back to `lastFullPass` in `state.json`.
- Logging & state: `lib/log.mjs`, `lib/git.mjs` (raw `log.jsonl` + internal `state.json`).
