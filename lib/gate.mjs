// 段階1の判断: テストコマンド argv を受け、アダプタで選んだ argv と記録用の情報を返す。実行はしない。
import { baselineState, changedFiles, entryKey, lastEntryPass, lastFullPass, resolveBaseRef } from './git.mjs'
import { findAdapter, runSelect } from './adapters.mjs'

export async function decide({ argv, cwd, env, adapters, compound, selectTimeoutMs, baseRef, envNames }) {
  const adapter = findAdapter(adapters, argv, { cwd, env })
  if (!adapter) return null
  const full = env.TESTGATE_FULL === '1'
  if (compound) return { adapter: adapter.id, mode: 'passthrough', argv, reason: '複合コマンドなので書き換えない', full }
  const g = changedFiles(cwd, null)
  if (!g) return { adapter: adapter.id, mode: 'passthrough', argv, reason: 'git リポジトリではない', full }
  if (g.error) return { adapter: adapter.id, root: g.root, mode: 'passthrough', argv, reason: `git の問い合わせに失敗したので書き換えない（${g.error}）`, full }
  const explicitRef = (typeof baseRef === 'string' && baseRef.trim()) ? baseRef.trim() : (typeof env.TESTGATE_BASE === 'string' && env.TESTGATE_BASE.trim() ? env.TESTGATE_BASE.trim() : null)
  let base = null
  let entry = null
  let own = null
  if (explicitRef) {
    base = resolveBaseRef(cwd, explicitRef)
    if (!base) return { adapter: adapter.id, root: g.root, mode: 'passthrough', argv, reason: `指定された基準（${explicitRef}）を git で解決できないので書き換えない`, full }
  } else {
    entry = entryKey(cwd, argv, envNames, env)
    own = entry && lastEntryPass(g.root, entry, env)
    // この入口の基準が無ければ、root の最後の通過は差分の起点にだけ使う（通った証拠にはしない）
    base = own ?? lastFullPass(g.root, env)
  }
  const g2 = base ? changedFiles(cwd, base) : g
  if (!g2 || g2.error) return { adapter: adapter.id, root: g.root, mode: 'passthrough', argv, reason: `git の問い合わせに失敗したので書き換えない（${g2?.error ?? 'unknown'}）`, full }
  const r = await runSelect(adapter, { argv, cwd, env, changed: g2.changed, base: g2.base, full }, selectTimeoutMs ? { timeoutMs: selectTimeoutMs } : {})
  // アダプタが触らないと判断した物（名指し・絞り込み済みなど）は、基準作りに読み替えない。読み替えると、人が選んだ一部だけが
  // 通った実行を「全部通った」基準として記録し、以後の subset がその HEAD との差分になる（2026-11-10、11/9週の establish 55件中49件が名指し）。
  if (r.mode === 'passthrough') return { adapter: adapter.id, root: g2.root, base: g2.base, changedCount: g2.changed.length, full, ...r }
  // この入口の基準（か外部指定の基準）が無いのに流す物が無い時は、確かめ済みと言えないので一度全部流して基準を作る。
  const currentState = baselineState(own, g2.base)
  const unproven = !explicitRef && currentState === 'unestablished'
  // この全部流しは関所の都合なので時間上限を掛けない（establish）。アダプタが選ぶ full や TESTGATE_FULL=1 には上限が付く。
  if (!full && unproven && g2.changed.length === 0) return { adapter: adapter.id, root: g2.root, entry, base: null, changedCount: 0, full, argv, mode: 'full', establish: true, reason: 'この入口で全部通った記録が無く、変更も無いので一度全部流して基準を作る' }
  // 基準が無いのに「関わるテストが無い」なら、変更は未追跡の資料などコードでない物だけ。HEAD が通るかはまだ分からないので、流さないのではなく一度全部流して基準を作る
  // （fox の実機で出た: 未追跡の証跡が常にあり、基準が作られないまま none が続いた）。
  if (!full && unproven && r.mode === 'none') return { adapter: adapter.id, root: g2.root, entry, base: null, changedCount: g2.changed.length, full, argv, mode: 'full', establish: true, reason: 'この入口で全部通った記録が無く、変更に関わるテストも無いので一度全部流して基準を作る' }
  return { adapter: adapter.id, root: g2.root, entry, base: g2.base, changedCount: g2.changed.length, full, ...r }
}
