# 現行本体の機能図とデータフロー（v0.3.48）

現在は段階1を維持、段階2はOwner停止中。設計/版/受入の統括はシラツル、adapter内部は各言語担当、配布はドリリー、BellTeam登録はエピネル（統合・本番はトロニー）。

| 接点 | 入力→出力・所有 | 状態/失敗 |
| --- | --- | --- |
| bin/testgate.mjs hook | harness event→extract/analyze→shellPlan→rewrite/hookOutput→harness | analyze(lib/analyze.mjs)は複合を引用符・$(...)・here-docの外だけで分けて本物のテストだけ段階0に数える。shellPlan(lib/shell.mjs)がOS・harness・toolごとの包み方を決める: 非Windowsはposix複合とposix単一、WindowsはClaudeのBash(Git Bash、CLAUDE_CODE_GIT_BASH_PATH→標準の置き場、無ければ包まない)だけposix複合と単一、PowerShellとCodexはpwshの単一、他は通す。段階1の書換（複合・単一とも）はinvocationIdを発行してrewrite行に残し、`--invocation-id`・`--harness`・`--session`をrunへ渡す。対象外はRTKへ（cursorだけ、RTKの出力の`permission:"ask"`を外して返す。Cursorがaskを扱えずコマンドを拒むため。上流rtk-ai/rtk#5640が公式リリースに入ったら不要）、対応外は素通り。hookはexit2を返さない |
| 登録入口(registration entry v1。契約はregistration-contract.md) | 登録者（BellTeam=Epinel/rtk-hooks.mjs、端末=ドリリー）→harness設定のPreToolUse項目`node <R>/current/bin/testgate.mjs hook <H>`（`rtk hook <H>`の代わりの1項目のみ）→bin/testgate.mjs hook | `<R>/current/bin/testgate.mjs`が読めれば登録、無ければ`rtk hook <H>`。path・argv・hookのI/Oは固定、版の切替は`current`付替えだけで再登録・Codex再信頼は不要。hookはexit2を返さず内部失敗は素通り。変更はv2で登録者へ告知し併存期間を置く |
| lib/gate.mjs decide | argv/cwd/env＋Git差分＋(外部`--base`/`TESTGATE_BASE` または **同じ入口**の lastFullPassByEntry)→adapter選択結果 | Git失敗・外部base解決失敗はpassthrough。外部base指定時はmerge-base差分でnone/subsetを返しestablishに落とさない。adapter.selectを先に呼び、passthrough（名指し・絞り込み済み・複合）はそのまま返して基準作成に読み替えない。その後、この入口の基準（外部指定があればそれ）が無く、変更0件またはnoneの時だけfull（establish）で基準作成。select timeoutの元処理取消までは保証しない |
| lib/rewrite.mjs buildRunCommand / lib/compound.mjs | 元の語・本体argv→包んだコマンド行（`node <入口> run [--cwd DIR] [--original-shell CMD] [--invocation-id ID] [--harness H] [--session S] -- <本体>`）。前置きは環境変数・`env`・`time`・`timeout 数値`（単位s/m/h/d可）だけ許し、`time`/`timeout`は元の位置のまま本体だけを差し替える（外側のtimeoutの終了値124・シグナル・`time`の出力は関所の外側で効く）。timeoutのオプション（-k/-s/--foreground等）・nice・nohup・pwshの前置きは包まない。語頭の`~`と`=~`・`:~`だけが動的（展開される）で、語中の`~`（FullyQualifiedName~X）は固定。包む時、語頭・`=`/`:`直後の`~`は引用して展開を防ぐ | 単独コマンドも複合と同じく、前置き・引数にシェルが展開する語（POSIXは引用の外か二重引用の`$`、展開される位置の`~`。pwshは単引用の外の`$`）があれば包まない（`lib/compound.mjs singleCommand`。単引用した語は文字のまま包む）。引用されていないglobを持つ単独コマンドは`--original-shell`を付け、引数を変えずに流す時はシェルが展開する（adapterへは展開前の語）。POSIXの構文として読めない形も包まない | 包めない形はnull→段階0へ中継 |
| lib/adapters.mjs | detect/select公開契約→mode/argv/reason | adapter内部の選択と結果読取は各言語担当。契約はadapter-contract.md |
| lib/ci-first.mjs（run の中、decide が none でない時） | 利用者の argv＋cwd/root/env＋ホストの目印 `ci-first-host`＋最寄り `package.json` の `testgate.ciFirst`→流すか止めるか | 参加した共有サーバーの全体試験だけ、実行せず終了値3、stderr に案内1行、log に `event:"refused"`（reason `ci-first`。verify-tree と基準は数えない）。読めない時は流す。条件は [ci-first.md](ci-first.md) |
| lib/run.mjs execCapture | 選択argv＋cwd/env→status/output/duration/timedOut | 子プロセス出力はメモリのみ。意図したfullは時間制限、establish/passthroughは同制限なし。SIGTERM後5秒でSIGKILL。関所が受けたSIGTERM（外側の`timeout`が送る）は子へ渡し、子の終了を待って子の終了値で返る（TERMを無視する子を残さない） |
| bin runGateの結果 | testedState(実行前)→execCapture→testedState(実行後)→adapter.parseOutput/stripCounts→表示＋appendLog | parse失敗は元出力へ。full成功かつ`treeStable!==false`の時だけ、decideが読んだのと同じ入口keyでrecordFullPass（`treeStable===null`は従来どおり記録し、実行中に作業木が変わった`false`だけ抑止）。run行(phase1)およびnone行(phase1)にinvocationId・harness・session・root・testedCommit・treeHash(HEAD＋未commitの指紋、不明はnull)・treeId(content tree id; equals commit^{tree}; null when unknown)・treeStable(実行前後で同じか、noneはbefore===before、不明はnull)を残し、run行にはさらにestablish・baselineRecordedを残す。複合経路(originalShell)でsubset成功時はstdoutを汚さずstderrへ1行通知する。`--cwd`は絶対パスへ直してadapterへ渡す。元のシェル構文はfallbackArgv(非Windowsは/bin/sh、WindowsはGit Bash)で流す |
| lib/pr-evidence.mjs / bin verify-tree | cwd/treeId＋log.jsonl→`{ok, treeId, reason, matched?}` (exit 0/1) | PreToolUse PR作成ゲート向けの高速証跡判定。`HEAD^{tree}` と `log.jsonl` の `treeId` 一致かつ `treeStable !== false` を要求し、`event==='none'`・`subset`/`full`・絞り込み無し標準入口の `passthrough` を許可、1ファイル名指し `passthrough` や失敗行を拒否する |
| lib/mac-scope.mjs / bin check-mac-scope | cwd/manifest(`.testgate-mac.json`)+`.github/workflows/*.yml`→JSON＋`::error::`注釈(exit 0/1/2) | CI受付機構（`classify`/`ownership`）向けの無状態静的検査。MacホストhookやRunner Group許可リストを使わず、`.testgate-mac.json`単一正本・全workflowの`classify`+`linux`ゲート・反フルスイート上限・深さ2以下のOS接点到達性を検証し、違反時は修正手順付きで即却下する。3.5秒予算超過時は警告を出し許可（unknown-is-not-danger）。詳細契約は`docs/mac-ci-intake-gate.md` |
| lib/exec-timeout.mjs / bin exec-timeout | `hook antigravity`（`BELLTEAM_BOT_ID`設定時のみ・`rtk rewrite`後含む一般コマンド）→`exec-timeout <sec> -- <cmd>`→子プロセス木実行 | 既定180秒（`TESTGATE_CMD_TIMEOUT_SEC`で上書き可。無い時は、前置きか環境の`TESTGATE_FULL_LIMIT_SEC`＋30秒がより長ければそちら）。`testgate`（`run`/`prune`/`exec-timeout`）・`aiterm-wait`・先頭`timeout`は二重包み除外。時間切れ時はPOSIXはdetached PGIDへ`SIGTERM`→5秒後`SIGKILL`、Windowsは`taskkill /T /F /PID`で孫プロセスごと終了してexit `124`と案内をstderrへ出す。`BELLTEAM_BOT_ID`未設定（オーナー手元端末）では一切書き換えない |
| lib/log.mjs / lib/git.mjs | 記録行（全行にts/version/host/botを付与、POSIX前置きとPowerShellの`$env:KEY=VALUE`をマスク）→log.jsonl、root×入口key→state.jsonのlastFullPassByEntry、cwd→testedState(HEAD、`git diff HEAD --binary`と未追跡ファイルの内容hash、および実index複製→失敗時`read-tree HEAD`＋一時object dirでの`git add -A`/`write-tree`によるtreeId。未追跡2000件/64MBを超えるとtreeHash・treeIdともnull。.gitignoreされた物は含まない)。recordFullPassは一時file＋renameSyncで書けた時だけtrue | logは無制限append・失敗stderr。stateは最後の成功commitをrootごと一時file経由でatomic上書き（log.jsonlとの別file一体更新ではない） |
| 保存/試験 | 通常本体は依存/build生成なし。test/tmp.mjs→worker一時dir | worker exitで自己生成dir回収。SIGKILLの回収保証なし。pruneは停止中、起動しない |

### 基準（全部通った記録）の状態遷移

基準はリポジトリのrootと**入口key**の組ごとに一つ。入口key = `git rev-parse --show-prefix`・コマンド前に書かれた環境変数・利用者が書いたargvのhash（`lib/git.mjs entryKey`）。環境変数はhookの書換がコマンド前の代入の名前だけを`--env-names`で渡し（`TESTGATE_*`を除く）、runが自分の環境から値を読む。keyは sha256(JSON([prefix, 名前順の[名前,値], argv]))で、値はコマンド行への追加・log・stateに残さない。argvはadapterが絞った後の物（d.argv）ではなく元の物で、decideの読取とrunGateの記録が同じ関数で求める。生のargvはstateに残さない。ある入口の全部通過は、別の入口（`npm run test`と`npm run test:db`、別packageの`npm test`）の確認済みを意味しない。

| 状態 ＼ 出来事 | 変更0件またはadapterがnone | 変更ありでsubset/full | full成功・treeStable!==false | 失敗・時間切れ・treeStable===false | passthrough |
| --- | --- | --- | --- | --- | --- |
| この入口の基準なし | full（establish）を流す | rootの最後の通過commit（無ければHEAD）との差分で選んだ分を流す | 基準あり(HEAD) | 基準なしのまま（次もestablish） | 変えない |
| この入口の基準あり(commit) | none（流さない） | 基準commitとの差分で選んだ分を流す | 基準あり(HEAD) | 前の基準のまま | 変えない |

- 外部base（`--base`/`TESTGATE_BASE`）指定時は基準を読まない（従来どおり）。
- 再起動後もstate.jsonから同じ状態で続く。読めない・key無しは「基準なし」で、一度全部流せば自力で「基準あり」へ進む。同時書込みで記録が一つ失われても、結果は全部流しが一回増えるだけ。
- 形は `lastFullPassByEntry[root][key] = commit`。rootだけのkeyの`lastFullPass`はどの入口が通ったか分からないので、通った証拠にはしない。この入口の基準が無い時の差分の起点にだけ使い（HEADとの差分だけでは、commit済みの壊れた変更を選ばなくなる）、全部通過のたびに従来どおり更新する（版を戻した時に旧版が読む）。移行直後は、変更が無いか関わるテストが無い入口で一回establishが走る。
- `git rev-parse --show-prefix`が失敗した時は基準なしとして扱い、記録しない。
- 限界: コマンド前に書かず先に`export`・`$env:`した環境変数と、手で`testgate run`を打つ時の前置きはkeyに入らない。消えたcloneや一度きりのコマンドの入口はstate.jsonから消さない。
- 綴りの違う同じ入口（`npm test`と`npm run test`）は別keyで、全部流しが一回増える。

データフロー: ドリリーがRTKのharness-entries.json（共通置き場/rtk）へ登録入口v1のcommandを公開→BellTeam（コンテナ）が読んでharness設定へ書く。端末はharness-entries.jsonを読まず、ドリリーのintegrations/rtk/register.mjsが同じcommandを端末のharness設定へ直接書く。いずれも登録者がcommandをharnessのhook設定へ書く→harnessがそのcommandを呼ぶ。testgateは自前の公開ファイルを持たない。新しいhook command/event（PostToolUse等）はドリリーへ渡してRTKのファイルを変える（以降はhook入力）。harness入力→hook判定→invocationId発行＋`--invocation-id`/`--harness`/`--session`付きrun包み→元shellの実行時cwd→runGate→decide（Git＋state→adapter.select→passthroughならそのまま、基準無しの変更0件/noneだけestablish full）→execCapture→adapter結果読取→表示＋log（複合経路のsubset成功時はstderrへ通知）。full成功かつ`treeStable!==false`→state（root×入口key。passthroughの成功と`treeStable===false`はstateを更新しない。baselineRecordedで、どのrunがstateを書いたか分かる）。生log.jsonlの行（行自体にschemaVersion印は無い。全行にversion、rewrite行にinvocationId、run/none行にinvocationId・harness・session・root、run行にtestedCommit・treeHash・treeId（content tree id; equals commit^{tree}; null when unknown）・treeStable・establish・baselineRecorded）→端末ではドリリーのcollector(collect.py/sanitize.mjs)が端末の生logを読み匿名化exportを作り（schemaVersion 3はこのexportの印）、コンテナでは集計が生logを直接読む→集計側のpairing（同host・同repo・同adapter・同版・同treeId/treeHash・両方treeStable=true・S=subset成功→後のF=full の組。n<30は「未評価」とn件を出す）。phase0はRTK中継＋影の判断/log、post補助はreadRecentからidを照合。生log→（端末はcollector、コンテナは直接）→評価報告。state.jsonは集計もcollectorも読まない。通常実行は作業コピー/backupを作らない。

保存と一時検証のライフサイクル正本は統括席docs/testgate-storage-lifecycle-20261106.md。単純rotate/compactは週次の欠測と並行append喪失を起こし得るため、90日保持案は未実装。ここに図があることを新配備/刈り込み再開許可としない。

pathの優先順はTESTGATE_LOG→XDG_STATE_HOME/testgate/log.jsonl→(HOMEまたはhomedir)/.local/state/testgate/log.jsonl。state.jsonはlogPathの隣。同じHOMEやoverrideを使う複数Bot/processが同じwriter先へ接続し得るため各席専有と見なさない。readRecent(200)→postのid突合せもreaderであり、週次collectorだけの互換性で回収を決めない。不正日付/途中行/未収集/必要証拠は容量だけで捨てない。

## モジュールと担当（正本: docs/architecture/modules/*/module.json）

機械可読の担当表。`node /srv/bellteam/shared/tools/assign-owner/who-owns.mjs --repo <clone> --all --check`で引く。provides/usesの語は各module.jsonのportと同じ。

| module | 担当 | source | 公開port（provides） | 使うport（uses） |
| --- | --- | --- | --- | --- |
| core | シラツル | bin/ lib/(lib/prune含む) test/ docs/ package.json ほか | 登録入口v1（hook）、run（`--cwd`/`--base`/`--original-shell`/`--invocation-id`/`--harness`/`--session`対応、`TESTGATE_BASE`対応）、check-mac-scope（CI受付機構用macOS範囲・workflow静的検証）、生log.jsonl（schemaVersion印なし。version・invocationId・harness・session・root・treeId含む）、adapter読込(lib/adapters.mjs)、試験専用helper（test/tmp.mjs、lib/prune/{candidates,index,tmp-root}.mjs）。baseline state.jsonは内部状態で読者なし | rtk hook中継、各adapterのadapter契約v0.6、停止中のprune契約 |
| adapter-javascript | エーテル | adapters/javascript/ | adapter契約v0.6 | なし |
| adapter-pytest | マナ | adapters/pytest/ | adapter契約v0.6、prune契約 | なし |
| adapter-rustgo | ジエン | adapters/rustgo/ | adapter契約v0.6、prune契約 | 試験時のみcoreの試験専用helper |
| adapter-dotnet | ジエン | adapters/dotnet/ | adapter契約v0.6、prune契約 | 試験時のみcoreの試験専用helper |
| adapter-appleandroid | シュエン | adapters/appleandroid/ | adapter契約v0.6（gradleはモジュール依存でsubset/none/full、swift/xcodebuildはfull（変更0件・文書だけはnone）、絞り込み済み・サブプロジェクト内・テスト実行でない呼び方はpassthrough） | なし |
| rtk（外部） | ドリリー | なし | rtk hook / rtk rewrite、harness-entries.json | なし |
| container-registration（外部） | エピネル（統合はトロニー） | なし | なし | harness-entries.json、登録入口v1 |
| terminal-install（外部） | ドリリー | なし | 端末の匿名化export（collect.pyが端末の生logから作る。schemaはcollector所有） | 登録入口v1（integrations/rtk/register.mjsで端末設定へ直接登録。harness-entries.jsonは読まない）、生log.jsonl |
| weekly-evaluation（外部） | シラツル | なし | なし | コンテナの生log.jsonl（直接）、端末の匿名化export |

境界の決め事: 実行時、adapterはcoreの内部を読まず、coreはlib/adapters.mjsだけを通してadapterを呼ぶ。例外は試験時のみ: rustgoとdotnetのadapter試験がcoreの試験専用helper（上表）をimportする。log/stateの区別: 生log.jsonlはcoreが書く（schemaVersion印なし）。baseline state.json（lastFullPassByEntry）はcoreだけが読み書きする。週次の集計はコンテナでは生logを直接読み、端末ではドリリーのcollectorが端末の生logから作る匿名化exportを読む（schema付きはこのexport）。lib/shell.mjsのWindows分岐はcore（エクシアは割当時の実行者）。adapter内部と各prune.mjsは各adapter担当。coreのlib/pruneは停止中。
