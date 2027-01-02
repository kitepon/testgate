# testgate JavaScript adapter module

- Owner: エーテル (`bot-2a505f98`)
- Manifest: [module.json](./module.json)
- Adapter doc (supported commands, mode table): [../../../../adapters/javascript/README.md](../../../../adapters/javascript/README.md)
- Contract: [../../../adapter-contract.md](../../../adapter-contract.md)

## Port
`select({ argv, cwd, env, changed, base, full })` -> `{ argv, mode, reason }` with mode in `subset | full | none | passthrough`. `detect`, `parseOutput`, `stripCounts` are the other contract entries. No other module is reached (`uses: []`).

## Selection flow (`adapters/javascript/adapter.mjs`)
See the `adapter_javascript_select_flow` view in [module.c4](./module.c4) (`diagrams show adapter_javascript_select_flow`).

1. `select` runs `parseCommand` / `inspect` and checks passthrough guards (nested, narrowing, watch, etc.).
2. `selectNative` (Jest/Vitest): empty `changed` -> `none`; `globalFile?` -> `full`; coverage -> `full`; docs only -> `none`; otherwise `subset` (`--changed` / `--onlyChanged`).
3. `selectNode` (`node --test`): empty `changed` -> `none`; `globalFile?` -> `full`; coverage -> `full`; otherwise `discoverTests` -> `Graph` (import reverse index) -> `dependents(changed)` -> `subset | none | full`.

`globalFile(changed, runner, scope)` is a pure decision on the changed paths. State: none (reads `package.json` / `pnpm-workspace.yaml` of the repo root only for the workspace check).
- Runner/compiler configs, `.npmrc`, `tsconfig*`, `node_modules/`: global by file name, anywhere.
- `package.json` and lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock[b]`): global when at repo root, in an ancestor of the run directory (`execCwd`), or when the repo is a workspace (root `package.json` `workspaces` or `pnpm-workspace.yaml`). A strictly nested non-workspace one goes through the normal selection (Jest/Vitest: `subset`; node: `subset` if a test reaches it, else `none`). `--prefix`/`-w` runs keep the by-name rule.
- Argv length (`node --test` subset): the chosen files joined must fit `argvLimit()` = 7000 chars on win32 (cmd.exe 8191 for `.cmd` shims) and 100000 elsewhere (below the 128 KiB single-arg limit of `sh -c`); over it -> `full` with the original argv. No chunking.
- Failure: any thrown error or exhausted budget -> `passthrough` (original argv).
