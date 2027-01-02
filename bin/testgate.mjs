#!/usr/bin/env node
// testgate hook <harness>: stdin の hook 入力を読む。
// 段階1（既定、TESTGATE_PHASE=0 で段階0へ戻る）: アダプタが扱えるテストコマンドなら `testgate run -- <元のコマンド>` に包み直して返す。
// POSIXの単純コマンド列はテスト部分だけを包み、連結子と出力先を残す。
// それ以外（テストでない、解釈対象外の複合、包めない形）は段階0と同じ道へ中継する。
import { relayAntigravity, relayGrok, relayToRtk } from '../lib/rtk-hook.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { extractCommand, HARNESSES } from '../lib/harness.mjs'
import { appendLog, readRecent } from '../lib/log.mjs'
import { genericCounts } from '../lib/counts.mjs'
import { loadAdapters, findAdapter } from '../lib/adapters.mjs'
import { decide } from '../lib/gate.mjs'
import { execCapture, trimForModel } from '../lib/run.mjs'
import { entryKey, nextBaselineState, recordFullPass, repoRoot, testedState } from '../lib/git.mjs'
import { buildRunCommand, hookOutput } from '../lib/rewrite.mjs'
import { rewriteCompound, singleCommand } from '../lib/compound.mjs'
import { analyze } from '../lib/analyze.mjs'
import { fallbackArgv, shellPlan } from '../lib/shell.mjs'
import { verifyTreeEvidence } from '../lib/pr-evidence.mjs'
import { execTimeout } from '../lib/exec-timeout.mjs'
import { CI_FIRST_MESSAGE, ciFirstStops } from '../lib/ci-first.mjs'
import { checkMacScope, formatRejection, parseCheckMacScopeArgs } from '../lib/mac-scope.mjs'

const [, , sub, harness, ...rest] = process.argv
const tail = process.argv.slice(3)

if (sub === 'hook' && HARNESSES.includes(harness)) {
  const raw = readFileSync(0, 'utf8')
  if (isCompatCaller(harness, raw)) process.exit(0)
  const rewritten = await gatePhase1(harness, raw)
  if (rewritten) { process.stdout.write(rewritten); process.exit(0) }
  await observe(harness, raw)
  if (harness === 'grok') relayGrok(raw)
  else if (harness === 'antigravity') relayAntigravity(raw)
  else relayToRtk(harness, raw, rest)
} else if (sub === 'post' && HARNESSES.includes(harness)) {
  // 実行後の hook: 同じ tool_use_id の事前記録と突き合わせて所要時間と結果を足す（段階0の補助。出力は変えない）
  const raw = readFileSync(0, 'utf8')
  await observeAfter(harness, raw)
  process.exit(0)
} else if (sub === 'run') {
  // 段階1: testgate run [--cwd DIR] -- <cmd...>
  process.exitCode = await runGate(tail) // パイプへ転送中のstdout/stderrを最後まで書いてから終了する。
} else if (sub === 'prune') {
  // 段階2: testgate prune [--cwd DIR] [--sample N] … → 消してよい試験の候補を出す（消すのは担当）
  // testgate prune --merge-only NAME [--cwd DIR] → Stryker を流さず、state/prune/NAME の記録を合算し直す
  const { runPrune, runMergeOnly, parsePruneArgs, PRUNE_USAGE } = await import('../lib/prune/index.mjs')
  const o = parsePruneArgs(tail)
  if (o.error) { console.error(`${o.error}\n${PRUNE_USAGE}`); process.exit(2) }
  process.exit(o.mergeOnly ? runMergeOnly({ name: o.mergeOnly, cwd: o.cwd }) : await runPrune(o))
} else if (sub === 'exec-timeout') {
  // Antigravity 自律 Bot 席向けのプロセス木単位タイムアウト実行: testgate exec-timeout <sec> (-- <cmd> | --b64 <base64>)
  const b64Idx = tail.indexOf('--b64')
  const sep = tail.indexOf('--')
  const sec = tail[0]
  const cmd = b64Idx >= 0 && tail[b64Idx + 1]
    ? Buffer.from(tail[b64Idx + 1], 'base64').toString('utf8')
    : (sep >= 0 ? tail.slice(sep + 1).join(' ') : tail.slice(1).join(' '))
  if (!cmd) { console.error('usage: testgate exec-timeout <sec> -- <command>'); process.exit(2) }
  process.exitCode = await execTimeout(sec, cmd)
} else if (sub === 'verify-tree') {
  // PreToolUse PR作成ゲート用: testgate verify-tree [--cwd DIR] [--tree OID]
  let cwd = process.cwd()
  let treeId = null
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] === '--cwd') cwd = resolve(tail[++i])
    else if (tail[i] === '--tree') treeId = tail[++i]
  }
  const result = verifyTreeEvidence({ cwd, treeId, env: process.env })
  console.log(JSON.stringify(result))
  process.exit(result.ok ? 0 : 1)
} else if (sub === 'check-mac-scope') {
  // CI 受付機構用: testgate check-mac-scope [--cwd DIR] [--manifest PATH] [--override-full] [--workflows-only] [--gha-annotations]
  const opts = parseCheckMacScopeArgs(tail)
  if (opts.error) {
    console.error(`testgate check-mac-scope: ${opts.error}`)
    process.exit(2)
  }
  const result = checkMacScope(opts)
  console.log(JSON.stringify(result))
  if (!result.ok) {
    process.stderr.write(formatRejection(result, { ghaAnnotations: opts.ghaAnnotations, manifest: opts.manifest }))
    process.exit(1)
  }
  process.exit(0)
} else if (sub === 'decide') {
  // 開発用: testgate decide [--base REF] "<command>" → アダプタの判断を表示（実行しない）
  let baseRef
  const cmdParts = []
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] === '--base') { baseRef = tail[++i] }
    else cmdParts.push(tail[i])
  }
  const r = analyze(cmdParts.join(' '))
  const adapters = await loadAdapters()
  console.log(JSON.stringify(r?.runner ? await decide({ argv: r.argv, cwd: process.cwd(), env: process.env, adapters, compound: r.compound, baseRef }) : null, null, 2))
} else if (sub === 'inspect') {
  // 開発用: testgate inspect "<command>" → 判定結果を表示
  const r = analyze(tail.join(' '))
  console.log(JSON.stringify(r, null, 2))
} else if (sub === 'hook' || sub === 'post') {
  // hook として呼ばれた時は、何があっても 2 を返さない（Claude・Codex では 2 がそのコマンドを止める）
  process.stderr.write(`testgate: unknown harness "${harness}"; passing command through\n`)
  process.exit(1)
} else {
  console.error('usage: testgate hook <claude|codex|cursor|grok|antigravity> | testgate run [--cwd DIR] [--base REF] -- <command...> | testgate check-mac-scope [--cwd DIR] [--manifest PATH] [--override-full] [--workflows-only] [--gha-annotations] | testgate verify-tree [--cwd DIR] [--tree OID] | testgate exec-timeout <sec> -- <command> | testgate prune [--cwd DIR] [--sample N] | testgate inspect <command>')
  process.exit(2)
}

// Grok と Cursor は ~/.claude/settings.json の hook も既定で読むので、同じ一回の実行が `hook claude` にも届く
// （実物 2026-10-13、トロニーの確認。Grok は tool_name=run_terminal_command、Cursor は tool_name=Shell で来る）。
// Claude Code 自身の shell 道具は Bash と、Windows の PowerShell（v0.1.4、fox の実物でドリリーが確認。RTK も PowerShell を書き換える）。
// それ以外の道具名で `hook claude` が呼ばれたら他ハーネスの相乗りと見なし、記録も RTK も呼ばずに通す。
// 書き換えはそのハーネス自身の hook（hook grok / hook cursor）が一度だけ行う。
export function isCompatCaller(harness, raw) {
  if (harness !== 'claude') return false
  const CLAUDE_SHELL_TOOLS = new Set(['Bash', 'PowerShell'])
  let event
  try { event = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return false }
  const tool = event?.tool_name
  return typeof tool === 'string' && !CLAUDE_SHELL_TOOLS.has(tool)
}

// 段階1: アダプタが扱えるテストコマンドを関所の run に包み直す。包めない時は null（段階0の道へ）。
// 包み方（POSIX 複合・posix・pwsh・包まない）は lib/shell.mjs の shellPlan。Windows は Claude の PowerShell と Bash（Git Bash）、Codex（PowerShell 構文）を包み、他は通す。
async function gatePhase1(harness, raw) {
  if (process.env.TESTGATE_PHASE === '0') return null
  let event
  try { event = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return null }
  const { command, cwd, tool, id, session, transcript, inheritCwd = false } = extractCommand(harness, event)
  const r = analyze(command)
  if (typeof command !== 'string') return null
  const plan = shellPlan({ harness, tool })
  if (r?.compound && plan.compound) {
    const invocationId = randomUUID()
    const rewritten = rewriteCompound(command, part => buildRunCommand({
      words: part.words.map(w => w.value), argv: part.argv, cwd: null,
      originalShell: part.originalShell, invocationId, harness, session,
    }))
    if (!rewritten) return null
    const out = hookOutput(harness, event, rewritten.command)
    if (!out) return null
    await appendLog({ harness, tool, id, session, transcript, cwd: cwd ?? process.cwd(),
      command, phase: 1, event: 'rewrite', compound: true, inheritCwd: true,
      invocationId, wrappedCommands: rewritten.count, ran: rewritten.command })
    return out
  }
  if (!r?.runner || r.compound) return null
  const shell = plan.single
  if (!shell) return null
  const single = singleCommand(command, shell)
  if (!single) return null
  const { words, argv, originalShell } = single
  try {
    const adapters = await loadAdapters()
    const adapter = findAdapter(adapters, argv, { cwd: cwd ?? process.cwd(), env: process.env })
    if (!adapter) return null
    const invocationId = randomUUID()
    // codex の unified exec は workdir を hook に渡さないので --cwd を付けない（run は実行時の cwd = workdir で動く）
    const ran = buildRunCommand({ words, argv, cwd: inheritCwd ? null : cwd, shell, originalShell, invocationId, harness, session })
    if (!ran) return null
    const out = hookOutput(harness, event, ran)
    if (!out) return null
    await appendLog({ harness, tool, id, session, transcript, cwd: cwd ?? process.cwd(), runner: r.runner, lang: r.lang, compound: false, command, phase: 1, event: 'rewrite', adapter: adapter.id, invocationId, ran, ...(inheritCwd ? { inheritCwd: true } : {}) })
    return out
  } catch (error) {
    process.stderr.write(`testgate: phase1 rewrite failed: ${error.message}; passing command through\n`)
    return null
  }
}

async function observe(harness, raw) {
  let event
  try { event = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return }
  const { command, cwd, tool } = extractCommand(harness, event)
  const r = analyze(command)
  if (!r?.runner) return
  const { id, session, transcript } = extractCommand(harness, event)
  const row = { harness, tool, id, session, transcript, cwd: cwd ?? process.cwd(), runner: r.runner, lang: r.lang, compound: r.compound, command, phase: 0 }
  // 影の判断: アダプタがあれば「段階1ならどう選んだか」を記録する。コマンドは変えない。
  try {
    const adapters = await loadAdapters()
    if (adapters.length) {
      const d = await decide({ argv: r.argv, cwd: row.cwd, env: process.env, adapters, compound: r.compound })
      if (d) Object.assign(row, { shadow: { adapter: d.adapter, mode: d.mode, reason: d.reason, argv: d.argv, changedCount: d.changedCount, base: d.base } })
    }
  } catch (error) { row.shadowError = error.message }
  await appendLog(row)
}

async function observeAfter(harness, raw) {
  let event
  try { event = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return }
  const { command, id } = extractCommand(harness, event)
  const r = analyze(command)
  if (!r?.runner) return
  const pre = id ? readRecent(200).reverse().find(row => row.id === id && row.phase === 0) : null
  const text = outputText(event)
  const counts = genericCounts(text)
  await appendLog({ harness, id: id ?? null, runner: r.runner, lang: r.lang, command, phase: 0, event: 'after', durationMs: pre ? Date.now() - Date.parse(pre.ts) : null, ...counts })
}

function outputText(event) {
  const resp = event?.tool_response ?? event?.toolResponse ?? event?.output ?? ''
  if (typeof resp === 'string') return resp
  if (resp && typeof resp === 'object') return [resp.stdout, resp.stderr, resp.output, resp.content].filter(x => typeof x === 'string').join('\n')
  return ''
}

// run 行に残す「試験した状態」。実行前の状態を記録し、実行後と違えば（実行中に作業木が変わった）treeStable=false。不明は null。
function testedFields(before, after) {
  const known = before.treeHash !== null && after.treeHash !== null
  return { testedCommit: before.testedCommit, treeHash: before.treeHash, treeId: before.treeId, treeStable: known ? before.treeHash === after.treeHash : null }
}

async function runGate(args) {
  let cwd = process.cwd()
  let baseRef
  let originalShell
  let invocationId
  let harness = null
  let session = null
  let envNames = []
  let i = 0
  while (i < args.length && args[i] !== '--') {
    if (args[i] === '--cwd') { cwd = resolve(args[i + 1]); i += 2 }  // アダプタは絶対パスの cwd を前提にする（相対だと依存の解決が空振りして none になった）
    else if (args[i] === '--base') { baseRef = args[i + 1]; i += 2 }
    else if (args[i] === '--original-shell') { originalShell = args[i + 1]; i += 2 }
    else if (args[i] === '--invocation-id') { invocationId = args[i + 1]; i += 2 }
    else if (args[i] === '--harness') { harness = args[i + 1] ?? null; i += 2 }
    else if (args[i] === '--session') { session = args[i + 1] ?? null; i += 2 }
    else if (args[i] === '--env-names') { envNames = args[i + 1]?.split(',') ?? []; i += 2 }
    else i++
  }
  const argv = args.slice(i + 1)
  if (!argv.length) { console.error('usage: testgate run [--cwd DIR] [--base REF] -- <command...>'); return 2 }
  const adapters = await loadAdapters()
  const d = await decide({ argv, cwd, env: process.env, adapters, compound: false, selectTimeoutMs: Number(process.env.TESTGATE_SELECT_TIMEOUT_MS || 30000), baseRef, envNames })
  if (!d && originalShell !== undefined) {
    // cd等が実行された後のcwdでアダプタが無ければ、元の単純コマンドを実行する。
    // globも元のシェルに展開させる。対応外のテストを成功扱いして飛ばさない。
    const before = testedState(cwd)
    const res = await execCapture(fallbackArgv(originalShell), { cwd, env: process.env, timeoutMs: 0, forwardOutput: true })
    await appendLog({ phase: 1, event: 'run', invocationId, harness, session, cwd, root: repoRoot(cwd), command: originalShell,
      adapter: null, mode: 'passthrough', reason: '実行場所で対応アダプタが無いので元のコマンドを実行',
      status: res.status, timedOut: res.timedOut, durationMs: res.durationMs,
      ...testedFields(before, testedState(cwd)), establish: false, baselineRecorded: false })
    return res.status
  }
  const adapter = d ? adapters.find(a => a.id === d.adapter) : null
  if (!d || d.mode === 'none') {
    if (d) {
      const before = testedState(cwd)
      await appendLog({ phase: 1, event: 'none', invocationId, harness, session, cwd, root: d.root ?? repoRoot(cwd), command: argv.join(' '), adapter: d.adapter, reason: d.reason, changedCount: d.changedCount, ...testedFields(before, before) })
    }
    const message = d ? `testgate: 変更に関わるテストが無いので流さない（${d.reason}）` : 'testgate: テストコマンドではない'
    if (originalShell !== undefined) process.stderr.write(message + '\n')
    else console.log(message)
    return 0
  }
  const root = d.root ?? repoRoot(cwd)
  if (ciFirstStops({ argv, cwd, root, env: process.env })) {
    await appendLog({ phase: 1, event: 'refused', invocationId, harness, session, cwd, root, command: argv.join(' '), adapter: d.adapter, mode: d.mode, reason: 'ci-first', changedCount: d.changedCount })
    process.stderr.write(CI_FIRST_MESSAGE + '\n')
    return 3
  }
  // 時間上限は、意図した全部流し（TESTGATE_FULL=1、アダプタが選んだ full）だけ。基準作りの full と、アダプタが判断できなかった passthrough には掛けない
  const limitMs = (d.mode === 'full' && !d.establish) ? (Number(process.env.TESTGATE_FULL_LIMIT_SEC || 180) * 1000) : 0
  // そのまま流す時のglob等は、元と同じくシェルに展開させる。
  const unchanged = d.argv.length === argv.length && d.argv.every((word, index) => word === argv[index])
  const runArgv = originalShell !== undefined && unchanged ? fallbackArgv(originalShell) : d.argv
  const before = testedState(cwd)
  const res = await execCapture(runArgv, { cwd, env: process.env, timeoutMs: limitMs, forwardOutput: originalShell !== undefined })
  const parsed = safe(() => adapter?.parseOutput?.(res.output)) ?? {}
  const shown = safe(() => adapter?.stripCounts?.(res.output)) ?? res.output
  const ok = res.status === 0 && !res.timedOut
  const after = testedState(cwd)
  const tested = testedFields(before, after)
  // treeStable が null（未追跡2000件/64MB超や git 失敗）の置き場で基準が永遠に作られないのを防ぐため、実行中に変わった false だけ止める。
  const baselineEvent = d.mode === 'passthrough' ? 'PASSTHROUGH'
    : (ok && d.mode === 'full' && tested.treeStable !== false) ? 'FULL_PASS_STABLE'
      : 'RUN_FAILED_OR_UNSTABLE'
  const shouldRecord = baselineEvent === 'FULL_PASS_STABLE' && nextBaselineState('unestablished', baselineEvent) === 'established' && Boolean(d.root)
  const baselineRecorded = shouldRecord ? recordFullPass(d.root, d.entry ?? entryKey(cwd, argv, envNames), process.env) : false
  await appendLog({ phase: 1, event: 'run', invocationId, harness, session, cwd, root: d.root ?? repoRoot(cwd), command: argv.join(' '), ran: d.argv.join(' '), adapter: d.adapter, mode: d.mode, reason: d.reason, base: d.base, changedCount: d.changedCount, status: res.status, timedOut: res.timedOut, durationMs: res.durationMs, passed: parsed.passed, failed: parsed.failed, skipped: parsed.skipped, errors: parsed.errors, ...tested, establish: d.establish === true, baselineRecorded })
  if (originalShell !== undefined) {
    if (res.timedOut) process.stderr.write(`testgate: 全部流しが ${limitMs / 1000} 秒を超えたので止めた。\n`)
    else if (ok && d.mode === 'subset') process.stderr.write(`testgate: 変更に関わる分だけ流した（${d.reason}）。全部流すには TESTGATE_FULL=1。\n`)
    return res.timedOut ? 124 : res.status
  }
  process.stdout.write(trimForModel(shown, { ok }))
  if (!shown.endsWith('\n')) process.stdout.write('\n')
  if (res.timedOut) process.stdout.write(`testgate: 全部流しが ${limitMs / 1000} 秒を超えたので止めた。速くするか、分けるか、消すこと。\n`)
  else if (d.mode === 'subset') process.stdout.write(`testgate: 変更に関わる分だけ流した（${d.reason}）。全部流すには TESTGATE_FULL=1。\n`)
  else if (d.establish) process.stdout.write(`testgate: ${d.reason}。${baselineRecorded ? '通ったので、次からはこの commit との差分だけ流す。' : ok ? '通ったが実行中に作業木が変わったため基準は作らない。' : '失敗があるので基準は作らない。通るまでは、変更に関わるテストが無い時も全部流す。'}\n`)
  else if (d.mode === 'passthrough') process.stdout.write(`testgate: 絞れなかったのでそのまま流した（${d.reason}）。\n`)
  return res.timedOut ? 124 : res.status
}

function safe(fn) { try { return fn() } catch { return undefined } }
