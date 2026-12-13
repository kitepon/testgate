# GitHub Actions 差分連動 CI 標準テンプレート（testgate `--base` 対応）

`BellTeam` PR #4227（第4章）準拠。文書や絵文字だけの変更で無駄なテストや `npm ci` を回さず、かつ本体コード変更時のテスト未配線穴を無くすための標準テンプレート。

## 必須ルール
1. **`on.pull_request.paths` でワークフロー自体を未起動にしない**（GitHub ブランチ保護の Required Status Checks と競合してデッドロックするため）。毎回ジョブを起動し、先頭ステップで変更ファイルを見て非コード変更のみなら `npm ci` すら飛ばして緑（exit 0）で終える。
2. **全ジョブに `timeout-minutes` を必ず設定する**（ハング放置防止）。
3. **ビルド／Lint と単体テストをステップ分離し、`testgate run --base ...` には単一テストランナーを直接渡す**。`package.json` の `"test"` が `&&` 複合コマンド（例：`npm run build && node --test`）のまま `npm test` を渡すと `unnarrowable-entry` で `passthrough`（毎回フル実行）に落ちるため禁止。
4. **フルテスト（`TESTGATE_FULL=1`）は出荷・リリース前のみ**。日常の PR では `--base origin/${{ github.base_ref }}` による `none` / `subset` 実行を使う。
5. **`actions/checkout` は `fetch-depth: 0`（または base ブランチの merge-base が取れる深さ）にする**。`--base` の ref が解決できない浅いクローンでは安全側として `passthrough`（元のテストコマンドをそのまま実行）へ落ちる。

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
          # 文書・画像・ライセンスのみの変更なら npm ci もテストも飛ばして即緑
          if echo "$CHANGED" | grep -qvE '\.(md|txt|png|jpe?g|gif|svg|webp)$|^LICENSE$|^docs/'; then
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
        run: |
          # 単一ランナーを直接渡す（&& 複合の npm test は渡さない）
          node /srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs run \
            --base "origin/${{ github.base_ref }}" \
            -- node --test test/*.test.mjs
```

> GitHub-hosted ランナー（`ubuntu-latest` 等）で `/srv/bellteam/shared/tools/testgate/current` が存在しない場合は、`actions/checkout` で `kitepon/testgate`（固定タグ例 `v0.3.37`）を `_testgate` へチェックアウトし、`node _testgate/bin/testgate.mjs run --base "origin/${{ github.base_ref }}" -- <single-runner>` を実行する。
