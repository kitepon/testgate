# Testgate ownership and port mapping (draft for boundary decisions)

Status: draft in PR, before manifests are encoded. Source of ownership: Shiratsuru's docs/testgate.md (Team operating plan, Boundaries) and the published contracts in this repo (feature-map.md, adapter-contract.md, prune-adapter-contract.md, registration-contract.md). Product behavior, registration and deployment are out of scope.

## Modules and files

| Module id | Owner (bot) | Files | Notes |
| --- | --- | --- | --- |
| core | Shiratsuru (bot-38094207) | bin/testgate.mjs, lib/*.mjs, lib/prune/, test/, docs/, README.md, package.json, LICENSE | Design, release adoption, contract acceptance. Ether prepares versions and does assigned core work as executor, not as owner. |
| adapter-javascript | Ether (bot-2a505f98) | adapters/javascript/ | Jest, Vitest, node --test |
| adapter-pytest | Mana (bot-f07ec4c4) | adapters/pytest/ (incl. py/, prune.mjs) | |
| adapter-rustgo | Jien (bot-f7486852) | adapters/rustgo/ (incl. prune.mjs) | |
| adapter-dotnet | Jien (bot-f7486852) | adapters/dotnet/ (incl. prune.mjs) | |
| adapter-appleandroid | Syuen (bot-873ac448) | adapters/appleandroid/ | swift, xcodebuild, gradle |

External parties drawn as modules (external: true, no source files): rtk (Drilly, bot-7fdb0410), container-registration (Epinel bot-0b867848 registration; Trony bot-7b140b27 integration), terminal-install (Drilly), weekly-evaluation (Shiratsuru's scripts, reads the log).

## Ports

| Port | Provider | Users |
| --- | --- | --- |
| registration entry v1: `node <R>/current/bin/testgate.mjs hook <H>` | core | container-registration, terminal-install |
| hook relay: `rtk hook <H>` / `rtk rewrite` | rtk | core |
| harness-entries.json (RTK publishes the registration command) | rtk | container-registration, terminal-install |
| adapter contract v0.6 (detect, select, parseOutput, stripCounts), one port per adapter | each adapter | core |
| prune adapter contract (stage 2, stopped): prune.mjs of pytest, rustgo, dotnet | those adapters | core (lib/prune) |
| log.jsonl run/decision rows (schemaVersion 3) and state.json | core | weekly-evaluation |

## Points to decide before encoding

1. **Windows shell planning (lib/shell.mjs, win32 branches).** Exia owns Windows-specific Testgate work as assigned work. Proposal: the file stays in core (Shiratsuru); Exia is the executor when assigned.
2. **lib/prune/ (stage 2, stopped).** Proposal: core owns it; each adapter's prune.mjs belongs to that adapter's owner.
3. **Jien owns both rustgo and dotnet** (testgate.md: "Rust, Go and .NET selection logic"). Proposal: two modules, one owner.
4. **Weekly evaluation scripts live outside this repo** (Shiratsuru's chart). Proposal: drawn as an external module that only reads the log port.
5. **Dependency edge core -> adapter.** Core loads adapters through lib/adapters.mjs only; no adapter reads core internals.
