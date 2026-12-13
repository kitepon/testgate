# GitHub Actions 差分連動 CI 標準テンプレート（testgate `--base` 対応）

`BellTeam` PR #4227（第4章）準拠。文書や絵文字だけの変更で無駄なテストや `npm ci` を回さず、かつ本体コード変更時のテスト未配線穴を無くすための標準テンプレート。

## 必須ルール
1. **`on.pull_request.paths` でワークフロー自体を未起動にしない**（GitHub ブランチ保護の Required Status Checks と競合してデッドロックするため）。毎回ジョブを起動し、先頭ステップで変更ファイルを見て非コード変更のみなら `npm ci` すら飛ばして緑（exit 0）で終える。
2. **全ジョブに `timeout-minutes` を必ず設定する**（ハング放置防止）。
3. **ビルド／Lint と単体テストをステップ分離し、`testgate run --base ...` には単一テストランナーを直接渡す**。`package.json` の `"test"` が `&&` 複合コマンド（例：`npm run build && node --test`）のまま `npm test` を渡すと `unnarrowable-entry` で `passthrough`（毎回フル実行）に落ちるため禁止。
4. **`node --test` はディレクトリ指定（`node --test test/`）を基本とする**。
   - ディレクトリ指定なら bash の事前展開が起きず、Node 20〜24 のいずれでも `subset` / `none` / `full`（`testgate` がシェルを介さず `spawn` するフォールバック）が一貫して動く。
   - やむを得ず glob（`'test/*.test.mjs'` 等）を渡す場合は、①必ずシングルクォートする（未クォートだと bash が展開して「ファイルの名指し」扱いになり `passthrough` 落ちする）、②**Node 22 以上を必須**とする（Node 20.19 未満では `full`/`passthrough` 時にリテラル glob を展開できずファイル未検出で落ちる）。
5. **フルテスト（`TESTGATE_FULL=1`）は出荷・リリース前のみ**。日常の PR では `--base origin/${{ github.base_ref }}` による `none` / `subset` 実行を使う。
6. **`actions/checkout` は `fetch-depth: 0`（または base ブランチの merge-base が取れる深さ）にする**。`--base` の ref が解決できない浅いクローンでは安全側として `passthrough` へ落ちる。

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
          # node --test はディレクトリ指定（test/）が Node 20〜24 で最も安全。
          node "${{ runner.temp }}/testgate/bin/testgate.mjs" run \
            --base "origin/${{ github.base_ref }}" \
            -- node --test test/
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

const RUNNER = [process.execPath, '--test', 'test/']
const TESTGATE = process.env.TESTGATE_BIN || '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs'
const BASE = process.env.TESTGATE_BASE || 'origin/main'

const useGate = process.env.TESTGATE_FULL !== '1' && existsSync(TESTGATE)
const cmd = useGate
  ? [process.execPath, TESTGATE, 'run', '--base', BASE, '--', ...RUNNER]
  : RUNNER

const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' })
process.exit(r.status ?? 1)
```

