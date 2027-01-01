# GitHub Actions 差分連動 CI 標準テンプレート（testgate `--base` 対応）

`BellTeam` PR #4227（第4章）準拠。文書や絵文字だけの変更で無駄なテストや `npm ci` を回さず、かつ本体コード変更時のテスト未配線穴を無くすための標準テンプレート。

## 必須ルール
1. **`on.pull_request.paths` でワークフロー自体を未起動にしない**（GitHub ブランチ保護の Required Status Checks と競合してデッドロックするため）。毎回ジョブを起動し、先頭ステップで変更ファイルを見て非コード変更のみなら `npm ci` すら飛ばして緑（exit 0）で終える。
2. **全ジョブに `timeout-minutes` を必ず設定する**（ハング放置防止）。
3. **ビルド／Lint と単体テストをステップ分離し、`testgate run --base ...` には単一テストランナーを直接渡す**。`package.json` の `"test"` が `&&` 複合コマンド（例：`npm run build && node --test`）のまま `npm test` を渡すと `unnarrowable-entry` で `passthrough`（毎回フル実行）に落ちるため禁止。
4. **`node --test` は引数なし（`node --test`）または Node 22+ でのシングルクォート付き glob（`node --test 'test/*.test.mjs'`）を使う**。
   - **ディレクトリ指定（`node --test test/`）は禁止**：`package.json` 変更等で `testgate` が `mode: "full"` にフォールバックした際、Node 22.x はディレクトリ引数をモジュールとして解決しようとして `Error: Cannot find module '.../test'` で落ちるため。
   - glob（`'test/*.test.mjs'` 等）を渡す場合は、①必ずシングルクォートする（未クォートだと bash が展開して「ファイルの名指し」扱いになり `passthrough` 落ちする）、②**Node 22 以上を必須**とする（Node 20.19 未満では `full`/`passthrough` 時にリテラル glob を展開できない）。Node 20 互換が必要なら引数なし `node --test` または単一ランナーの `npm test` を使う。
5. **フルテスト（`TESTGATE_FULL=1`）は出荷・リリース前のみ**。日常の PR では `--base origin/${{ github.base_ref }}` による `none` / `subset` 実行を使う。
6. **`actions/checkout` は `fetch-depth: 0`（または base ブランチの merge-base が取れる深さ）にする**。`--base` の ref が解決できない浅いクローンでは安全側として `passthrough` へ落ちる。
7. **重いビルド・Docker イメージ作成／公開・リリース成果物ビルドを `on.push`（`branches: [main]`）で自動起動しない**。高頻度の `main` 反映でランナー行列が詰まるため、これらは明示的な `workflow_dispatch`（またはタグ固定の公開ワークフロー）のみで実行する。下の `prune-absorbed-branches` のような軽量な事後掃除ジョブとは明確に分ける。

## 標準テンプレート（Node.js / JavaScript の例）

```yaml
name: PR Check

on:
  pull_request:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Check if code changed
        id: diff
        shell: bash
        run: |
          BASE="origin/${{ github.base_ref }}"
          CHANGED=$(git diff --name-only "$BASE"...HEAD)
          if [ -z "$CHANGED" ]; then
            echo "code=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi
          # 純粋な文書・画像・ライセンスのみの変更なら npm ci もテストも飛ばして即緑
          # （^docs/ 一括除外は docs/architecture/modules/*/module.json 等の契約破壊を見逃すため禁止）
          if echo "$CHANGED" | grep -qvE '\.(md|txt|png|jpe?g|gif|svg|webp)$|^LICENSE$'; then
            echo "code=true" >> "$GITHUB_OUTPUT"
          else
            echo "code=false" >> "$GITHUB_OUTPUT"
            echo "Docs/assets-only change; skipping install and tests."
          fi

      - uses: actions/setup-node@v4
        if: steps.diff.outputs.code == 'true'
        with:
          node-version: 22
          cache: npm

      - name: Install dependencies
        if: steps.diff.outputs.code == 'true'
        run: npm ci

      # build / lint がある場合はテストと別ステップに分離する
      # - name: Build / Typecheck
      #   if: steps.diff.outputs.code == 'true'
      #   run: npm run build

      - name: Run affected tests via testgate
        if: steps.diff.outputs.code == 'true'
        shell: bash
        run: |
          # ワークツリー外（runner.temp）へ取得する（リポ内に _testgate 等を置くと
          # changedFiles() が未追跡ファイルとして拾い汚染するため禁止）
          # 40桁 SHA 固定ゲートがあるリポでは下の SHA 固定スニペットを使う:
          #   rm -rf "${{ runner.temp }}/testgate"
          #   git init -q "${{ runner.temp }}/testgate"
          #   git -C "${{ runner.temp }}/testgate" fetch -q --depth 1 https://github.com/kitepon/testgate.git a847b74301bb1324c9c64739795113c3f3637a1d
          #   git -C "${{ runner.temp }}/testgate" checkout -q FETCH_HEAD
          git clone --depth 1 --branch v0.3.37 https://github.com/kitepon/testgate.git "${{ runner.temp }}/testgate"
          # 単一ランナーを直接渡す（&& 複合の npm test は渡さない）。
          # node --test は引数なし（node --test）または Node 22+ のクォート付き glob を使う（ディレクトリ test/ は full 時に Node 22 で失敗するため禁止）。
          node "${{ runner.temp }}/testgate/bin/testgate.mjs" run \
            --base "origin/${{ github.base_ref }}" \
            -- node --test
          # Actions ログ上で mode（subset / none / full / passthrough）と reason を即判別する
          tail -n 1 "${XDG_STATE_HOME:-$HOME/.local/state}/testgate/log.jsonl" || true
```

## ローカル `npm test` の標準契約（既定＝差分実行、`TESTGATE_FULL=1` 時のみ全件）

CI だけでなく、ローカルで AI 実装者・開発者が `npm test` を叩くたびに無条件フルスイートが走って時間を溶かすのを防ぐため、各リポの `package.json` `"test"` も次を標準契約とする：

1. **既定（`TESTGATE_FULL` 未指定）**：`origin/main` 比較の `testgate run --base origin/main -- <単一テストランナー>` で差分関係テストのみ数十秒で完了させる（`none` / `subset`）。
2. **`TESTGATE_FULL=1` 指定時（出荷・リリース前・明示的な全件確認）**：単一テストランナーをそのまま全件実行する。
3. **単独動作互換（第三者環境）**：`testgate` が入っていない外部環境では単一テストランナーへそのままフォールバックし、リポジトリ単体での `npm test` を壊さない。
4. **`&&` 複合禁止**：`build` / `lint` は別スクリプト（`npm run build`, `npm run lint`）へ分離し、`test` の中へ混ぜない。

### 最小ラッパー例（`scripts/test.mjs`、`package.json` は `"test": "node scripts/test.mjs"`）

```js
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const RUNNER = [process.execPath, '--test']
const TESTGATE = process.env.TESTGATE_BIN || '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs'
const BASE = process.env.TESTGATE_BASE || 'origin/main'

const useGate = process.env.TESTGATE_FULL !== '1' && existsSync(TESTGATE)
const cmd = useGate
  ? [process.execPath, TESTGATE, 'run', '--base', BASE, '--', ...RUNNER]
  : RUNNER

const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' })
process.exit(r.status ?? 1)
```

## 共有サーバーでは全体試験を CI で流す（任意）

`package.json` に `"testgate": { "ciFirst": ["<全体の入口の語>"] }` を置くと、目印のあるサーバーでは `testgate run` がその全体試験を流さず下書き PR を案内する。CI と端末は変わらない。条件は [ci-first.md](ci-first.md)。

## PR無し中間リモートブランチの自動回収（`push: main` 独立ジョブ）

中間工程を「作業ブランチ＋SHA」で合流役へ渡して `cherry-pick` / `squash merge` すると、PR が無いため `delete_branch_on_merge` でも `git branch -r --merged` でも消えず `origin` に残る。注意力頼みを排すため、PR ジョブの `contents: read` 最小権限を汚さない **独立ジョブ** として `push: branches: [main]` 時のみ次を走らせる：

- 保護ブランチ（`main` 等）と Open PR の `headRefName` を除外した全リモートブランチに対し、`git merge-tree --write-tree origin/main "origin/$branch"` が exit 0 かつ出力ツリー OID が `origin/main^{tree}` と一致（全変更が `main` に 100% 反映済みと数学的に証明）したブランチのみ自動削除する。

```yaml
  prune-absorbed-branches:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: write
      pull-requests: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: Delete remote branches fully absorbed into main
        env:
          GH_TOKEN: ${{ github.token }}
        shell: bash
        run: |
          set -euo pipefail
          git fetch --prune origin '+refs/heads/*:refs/remotes/origin/*'
          MAIN_TREE=$(git rev-parse 'origin/main^{tree}')
          PROTECTED=$(gh api "repos/${{ github.repository }}/branches?protected=true&per_page=100" --jq '.[].name' || true)
          OPEN_PRS=$(gh pr list --repo "${{ github.repository }}" --state open --limit 200 --json headRefName --jq '.[].headRefName' || true)
          SKIP=$(printf '%s\n%s\n%s\n' "main" "$PROTECTED" "$OPEN_PRS" | sed '/^$/d' | sort -u)
          git for-each-ref --format='%(refname:short)' refs/remotes/origin/ | sed 's|^origin/||' | while IFS= read -r branch; do
            [ -z "$branch" ] && continue
            [ "$branch" = "HEAD" ] && continue
            if printf '%s\n' "$SKIP" | grep -Fxq "$branch"; then
              continue
            fi
            if TREE=$(git merge-tree --write-tree origin/main "origin/$branch" 2>/dev/null) && [ "$TREE" = "$MAIN_TREE" ]; then
              echo "Pruning absorbed branch: $branch"
              gh api -X DELETE "repos/${{ github.repository }}/git/refs/heads/$branch" || true
            fi
          done
```

## OS-Split macOS CI Contract (Self-Hosted `macos-native`)

Owner directive (2026-12-29): the shared MacBook Air runner (`macos-native`) is a single-slot resource shared with iOS simulators and Xcode builds. Non-iOS-app repositories MUST NOT repeat their entire OS-independent test suite on `macos-native`.

### Standard Rules

1. **Linux runs the full suite**: `linux-workstation` (or `ubuntu-latest`) owns full unit/integration test coverage (diff-scoped on routine PRs via `testgate --base`, full on `main`/release or `TESTGATE_FULL=1`).
2. **`macos-native` runs macOS-specific tests only**: Restrict `macos-native` CI to tests that exercise darwin-specific behavior (smoke, process/signal/PTY/tmux, Unix socket/path/filesystem semantics, launchd/Keychain/platform setup, native macOS bindings, or macOS build/compile checks). Target runtime: ~1–2 minutes.
3. **Never fall back to the full OS-independent suite on shared-core changes**: Even when a PR touches shared core files or `package.json` (causing `testgate` to select `full`), `macos-native` MUST execute only the macOS-specific test list unless the explicit full override is enabled.
4. **Explicit full-suite override**: Provide an opt-in override (`PRODUCT_CI_MACOS_FULL=1`, e.g. wired to a `workflow_dispatch` boolean input `macos_full`) so maintainers can still run the full suite on macOS on demand.
5. **Keep the macOS test list verified**: Add a small unit test asserting that every path in the macOS-specific list exists and that narrowing applies only on `darwin` without reducing Linux or Windows coverage.
6. **Standalone compatibility**: Repositories that run outside BellTeam keep working with standard `npm test` / runner commands when no CI env var is set.

### Minimal Pattern (`workflow_dispatch` + runner script)

```yaml
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      macos_full:
        description: "Run full test suite on macos-native"
        type: boolean
        default: false
```

```js
// In scripts/run-product-ci-tests.mjs (or equivalent CI test entry)
const MACOS_TESTS = [
  'test/smoke.test.mjs',
  // ...darwin-specific test files owned by this repository
]

const isMacNarrow =
  process.platform === 'darwin' && process.env.PRODUCT_CI_MACOS_FULL !== '1'
const testArgs = isMacNarrow ? MACOS_TESTS : []
```

### Mechanical CI Intake Gate (`testgate check-mac-scope`)
- Full design and contract: [mac-ci-intake-gate.md](mac-ci-intake-gate.md).
- Declare `.testgate-mac.json` (`version: 1`, `mode: "narrowed" | "ios-app" | "macos-build" | "none"`, `tests` / `smokeTests` / `allowedWorkflows`) as the **single source of truth** read directly by the repository's macOS test runner (no duplicate hardcoded lists).
- Run `node "${{ runner.temp }}/testgate/bin/testgate.mjs" check-mac-scope --gha-annotations` in `classify` **before** `linux` / `windows` / `macos` start (step budget `<= 5s`). On violation, `classify` rejects immediately with self-service `::error::` fix instructions without wasting Linux or MacBook Air minutes.
- Wire `macos` with `needs: [classify, linux]` and `if: always() && ...` (exact condition in [mac-ci-intake-gate.md](mac-ci-intake-gate.md#33-exact-workflow-graph--macosif--gate-contract-f3--f5-fix)) so `linux` failures never touch MacBook Air while `windows` stays independent (`needs: [classify]`).

## Release, Docker, and Heavy Builds (`workflow_dispatch` Only)

Owner directive (2026-12-29): across all BellTeam-developed repositories, automatic heavy builds, Docker image builds/publishes, and release-artifact packaging MUST NOT trigger on `push: branches: [main]`.

1. **Explicit trigger only**: Use `workflow_dispatch` (or explicit release tags such as `tags: ['v*']` for OIDC package publishing) for Docker builds, multi-arch image publishes, desktop/mobile release packaging, and `bundled-swap` verification.
2. **Distinguish lightweight housekeeping from heavy builds**: `push: branches: [main]` in template snippets above (such as `prune-absorbed-branches`, `ubuntu-latest`, `<1m`) is strictly for lightweight post-merge housekeeping or diff-scoped validation — never attach Docker/release-artifact builds to `push: branches: [main]`.
3. **Security boundary**: Keep `linux/arm64` native builds and GitHub OIDC attestation / Trusted Publishing (`id-token: write`) on GitHub-hosted runners (`ubuntu-24.04` / `ubuntu-24.04-arm`).



