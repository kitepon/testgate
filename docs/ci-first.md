# 手元の全体試験を止める条件（CI を先にする）

- 状態: 実装済み（v0.3.48）。目印を置くまで何も止まらない
- module: core（担当シラツル、実装はエーテル）
- 守る対象: main-server を同居の Bot と本番と共有している CPU・メモリ。データ・秘密・権限・宛先を守るものではない

## 実測（2026-12-27〜01-01 JST、コンテナの log.jsonl、root が BellTeam の run 行）

BellTeam の `npm test` は `scripts/test.mjs` が `testgate run --base origin/main -- node … --test … test/**/*.test.mjs` を呼ぶ。内側の subset は141回、中央値133秒、p90 588秒、合計557分で、実行行の長さは中央値209語・p90 444語（試験ファイルは796本）。「絞った実行」でも重い。

## 判定する場所

`testgate run`（`runGate`）の、`decide` の後・実行の前（`lib/ci-first.mjs`）。hook では判定しない。
`run` は hook の無い経路（process wait、gemini-web、手打ち）の `scripts/test.mjs` からも通り、ハーネスごとの拒否の出力形式も要らない。登録入口v1（hook は exit 2 を返さない）は変わらない。

## 条件（全部そろう時だけ止める）

1. 機械が参加している: 目印ファイル `/srv/bellteam/shared/tools/testgate/ci-first-host` がある（`TESTGATE_CI_FIRST_FILE` で差し替え、試験用）。版の置き場の外に置き、testgate の統括が置く・消す。
2. リポジトリと入口が参加している: cwd から上へ最初の `package.json` に `"testgate": { "ciFirst": ["test/**/*.test.mjs"] }` があり（git の最上位より上は見ない。空でない文字列の配列だけ有効）、利用者が渡した argv（adapter が絞った後の物ではない）がその語を全部そのまま含む。
3. `TESTGATE_FULL` が `1` でない。
4. `decide` の結果が `none` でない（流す物が無ければ従来どおり 0 で終わる）。

hostname や `/.dockerenv` は使わない。端末・CI の runner・第三者の環境には目印が無く、何も変わらない。目印・宣言が読めない時は止めない。

## 止めた時

- 何も実行せず、終了値 3。
- 記録は `{ phase: 1, event: "refused", invocationId, harness, session, cwd, root, command, adapter, mode, reason: "ci-first", changedCount }`。`verify-tree` は `run`/`none` しか数えないので合格の証跡にならず、基準も作らない。
- stderr の文（1通りだけ）:

> testgate: このサーバーでは、このリポジトリの全体試験を手元で流さない。ブランチを push して下書き PR（gh pr create --draft）を開くと CI が流す。CI が緑になったら gh pr ready、その後 merge。直している間は node --test <ファイル> で一本ずつ流せる。GitHub がジョブを起動しない時だけ TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test。

## 通り続けるもの

| 呼び方 | 理由 |
| --- | --- |
| `node --test test/x.test.mjs`、より狭い glob | 宣言した語を含まない |
| `npm test --prefix diagrams`、他の package | 宣言が無い |
| `TESTGATE_FULL=1 … npm test` | 条件3。BellTeam の `scripts/test.mjs` はこの時も `testgate run` を呼び、合格が `log.jsonl` に残る（BellTeam 側の直し） |
| CI の `npm test` | 目印が無い |
| `testgate run -- npm test` | 流さない（アダプタが無く「テストコマンドではない」で終了値0。記録も残らず合格の証跡にならない） |
| `gh pr create --draft` | Ratchet は下書きに手元の証跡を求めない |

Ratchet の「GitHub がジョブを起動しない時の手元 CI」は、PR head で `TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test` を通す。上限を付けないと、全体約9分が既定180秒で止まる。Antigravity の席の時間切れ包み（`exec-timeout`）は、指定した `TESTGATE_FULL_LIMIT_SEC`＋30秒（180秒未満なら180秒）まで待つ。`TESTGATE_CMD_TIMEOUT_SEC` があればそちらが優先。`verify-tree` の意味は変えない。

文言はギルティ（Ratchet）と合意済み。Ratchet の `[pr-merge-green-ci]` は全リポジトリ共通なので汎用の形（`testgate run -- <全テスト>`、拒否されたらその文が示す `TESTGATE_FULL` の形）に直す。この直しが入ってから、BellTeam の `ciFirst` 宣言を入れる。

## 状態と出口

フロー図は `diagrams show core_ci_first_flow`（正本: `docs/architecture/modules/core/module.c4`）。

- 条件が一つでも欠ける → そのまま実行して終了する。
- 4条件がそろう → 実行せず終了値3・`refused` 行を記録し、次の一手へ案内する:
  - ファイルを名指し、または `TESTGATE_FULL=1` で再実行する（判定へ戻る）。
  - push して下書き PR を開く（CI が緑なら ready → merge。ジョブが起動しない時は `TESTGATE_FULL=1` で手元実行へ戻る）。

状態は保存しないので、再起動で残るものは無い。全体の解除は目印ファイルを消す。

## 守備範囲の限界

- `mock.module` を使う試験を一本で流す時は `node --test --experimental-test-module-mocks <ファイル>`。
- `scripts/test.mjs` を通らず、展開済みのファイル一覧や引数なしの `node --test` を直接打つ形は止めない。セキュリティの柵ではなく案内なので追わない。
- BellTeam 側の変更は `package.json` の宣言1つ（持ち主の担当）。宣言が入るまで何も止まらない。

## 試験（実装時）

4条件を一つずつ欠いて実行されること、そろうと未実行・終了値3・`refused` 行・`verify-tree` 不合格になること。受入は実機で、全体1回が止まる・名指し1回が通る。
