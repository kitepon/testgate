import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync, readFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmp } from './tmp.mjs'

const bin = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))
const adapters = fileURLToPath(new URL('./fixtures/mock-adapter', import.meta.url))

function repo() {
  const dir = tmp('tg-repo-')
  writeFileSync(join(dir, 'mocktest.mjs'), `const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only')+1] : null\nconsole.log('running', only ?? 'all')\nconsole.log(only ? '1 ok, 0 ng' : '3 ok, 0 ng')\n`)
  writeFileSync(join(dir, 'a.txt'), 'a'); writeFileSync(join(dir, 'b.txt'), 'b')
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
  g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  return dir
}
function run(dir, env, ...cmd) {
  return spawnSync('node', [bin, 'run', '--cwd', dir, '--', ...cmd], { encoding: 'utf8', env: { ...process.env, TESTGATE_ADAPTERS: adapters, TESTGATE_LOG: join(dir, 'log.jsonl'), XDG_STATE_HOME: join(dir, 'state'), ...env } })
}
const rows = dir => readFileSync(join(dir, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)

test('変更なし・基準なし → 一度全部流して基準を作り、次は流さない', () => {
  const dir = repo()
  // 記録と状態はリポジトリの外に置く（中に置くと未追跡ファイルとして「変更」に数えられる）
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const rows = () => readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const r = run(dir, env, 'node', 'mocktest.mjs')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /running all/)
  assert.match(r.stdout, /基準を作る/)
  assert.equal(Object.keys(JSON.parse(readFileSync(join(out, 'state.json'), 'utf8')).lastFullPass).length, 1)
  const r2 = run(dir, env, 'node', 'mocktest.mjs')
  assert.match(r2.stdout, /流さない/)
  assert.equal(rows().at(-1).event, 'none')
})
test('基準作りの全部流しには時間上限を掛けない', () => {
  const dir = repo()
  writeFileSync(join(dir, 'mocktest.mjs'), `setTimeout(() => console.log('3 ok, 0 ng'), 1500)`)
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'slow'], { cwd: dir })
  const r = run(dir, { TESTGATE_FULL_LIMIT_SEC: '1' }, 'node', 'mocktest.mjs')
  assert.equal(r.status, 0)
  assert.doesNotMatch(r.stdout, /秒を超えた/)
})
test('a.txt を変更 → subset で実行、合計行は落ち、件数は記録に残る', () => {
  const dir = repo()
  writeFileSync(join(dir, 'a.txt'), 'changed')
  const r = run(dir, {}, 'node', 'mocktest.mjs')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /running a/)
  assert.doesNotMatch(r.stdout, /\d+ ok, \d+ ng/)
  assert.match(r.stdout, /変更に関わる分だけ流した/)
  const last = rows(dir).at(-1)
  assert.equal(last.mode, 'subset'); assert.equal(last.passed, 1); assert.equal(last.failed, 0)
})
test('TESTGATE_FULL=1 → 全部流し、通れば最後の全部通過を記録し、次は base との差分になる', () => {
  const dir = repo()
  writeFileSync(join(dir, 'b.txt'), 'changed')
  const r = run(dir, { TESTGATE_FULL: '1' }, 'node', 'mocktest.mjs')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /running all/)
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(Object.keys(state.lastFullPass).length, 1)
  // commit して base を進めると、未変更なら none
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'x'], { cwd: dir })
  const r2 = run(dir, {}, 'node', 'mocktest.mjs')
  assert.match(r2.stdout, /running all|流さない/) // base は前の HEAD なので b.txt は変更扱い → full
  assert.equal(rows(dir).at(-1).base !== null || rows(dir).at(-1).event === 'none', true)
})
test('全部流しの時間上限', () => {
  const dir = repo()
  writeFileSync(join(dir, 'mocktest.mjs'), `setTimeout(() => console.log('3 ok, 0 ng'), 5000)`)
  const r = run(dir, { TESTGATE_FULL: '1', TESTGATE_FULL_LIMIT_SEC: '1' }, 'node', 'mocktest.mjs')
  assert.equal(r.status, 124)
  assert.match(r.stdout, /秒を超えたので止めた/)
})
test('テストコマンドでなければ実行せず終わる', () => {
  const dir = repo()
  const r = run(dir, {}, 'node', '-e', 'console.log(1)')
  assert.match(r.stdout, /テストコマンドではない/)
})
test('基準なし・未追跡の資料だけ → none ではなく一度全部流して基準を作る。基準が出来たら次は流さない', () => {
  const dir = repo()
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  writeFileSync(join(dir, 'notes.md'), 'untracked')
  const r = run(dir, env, 'node', 'mocktest.mjs')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /running all/)
  assert.match(r.stdout, /変更に関わるテストも無いので一度全部流して基準を作る/)
  assert.equal(Object.keys(JSON.parse(readFileSync(join(out, 'state.json'), 'utf8')).lastFullPass).length, 1)
  const r2 = run(dir, env, 'node', 'mocktest.mjs')
  assert.match(r2.stdout, /流さない/)
})
test('基準作りの全部流しが失敗 → 基準は作らず、次も全部流す', () => {
  const dir = repo()
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  writeFileSync(join(dir, 'mocktest.mjs'), `console.log('2 ok, 1 ng'); process.exit(1)`)
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'red'], { cwd: dir })
  const r = run(dir, env, 'node', 'mocktest.mjs')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /基準は作らない/)
  assert.equal(existsSync(join(out, 'state.json')), false)
  const r2 = run(dir, env, 'node', 'mocktest.mjs')
  assert.equal(r2.status, 1)
  assert.match(r2.stdout, /基準を作る/)
})
test('基準なし・変更なしでも、アダプタが passthrough（名指し）なら基準作りにせず、成功しても基準を記録しない', () => {
  const dir = repo()
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const r = run(dir, env, 'node', 'mocktest.mjs', '--named')
  assert.equal(r.status, 0)
  assert.doesNotMatch(r.stdout, /基準を作る/)
  const last = readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1)
  assert.equal(last.mode, 'passthrough')
  assert.notEqual(last.establish, true)
  assert.equal(existsSync(join(out, 'state.json')), false)
  // 同じく、基準なし・未追跡の資料だけでも名指しは基準にしない。
  writeFileSync(join(dir, 'notes.md'), 'untracked')
  run(dir, env, 'node', 'mocktest.mjs', '--named')
  assert.equal(existsSync(join(out, 'state.json')), false)
})
test('run 行に試験した状態を残す: testedCommit・treeHash・treeId・treeStable・root・version・establish・baselineRecorded', () => {
  const dir = repo()
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const rowsOf = () => readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event === 'run')
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim()
  // 基準作りの全部流し（成功）→ 基準を記録した run
  run(dir, env, 'node', 'mocktest.mjs')
  const est = rowsOf().at(-1)
  assert.equal(est.testedCommit, head); assert.match(est.treeHash, /^[0-9a-f]{64}$/); assert.match(est.treeId, /^[0-9a-f]{40}$/)
  assert.equal(resolve(est.root), realpathSync(dir)); // root は git の表記（Windows は / 区切り、state.json の鍵と同じ） assert.match(est.version, /^\d+\.\d+\.\d+/)
  assert.equal(est.treeStable, true); assert.equal(est.establish, true); assert.equal(est.baselineRecorded, true)
  // 同じ状態でもう一度（TESTGATE_FULL）→ 同じ treeHash・treeId、establish ではない
  run(dir, { ...env, TESTGATE_FULL: '1' }, 'node', 'mocktest.mjs')
  const again = rowsOf().at(-1)
  assert.equal(again.treeHash, est.treeHash); assert.equal(again.treeId, est.treeId); assert.equal(again.establish, false); assert.equal(again.baselineRecorded, true)
  // 未commitの変更 → subset。treeHash・treeId が変わり、基準は記録しない
  writeFileSync(join(dir, 'a.txt'), 'changed')
  run(dir, env, 'node', 'mocktest.mjs')
  const sub = rowsOf().at(-1)
  assert.equal(sub.mode, 'subset'); assert.notEqual(sub.treeHash, est.treeHash); assert.notEqual(sub.treeId, est.treeId)
  assert.equal(sub.testedCommit, head); assert.equal(sub.baselineRecorded, false); assert.equal(sub.establish, false)
})
test('実行中に作業木が変わった run（treeStable=false）は基準を記録せず、treeStable=null（未追跡上限超え）は従来どおり記録する', () => {
  const dir = repo()
  const out = tmp('tg-out-')
  const env = { TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const last = () => readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event === 'run').at(-1)
  writeFileSync(join(dir, 'mocktest.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('b.txt', 'edited during the run'); console.log('3 ok, 0 ng')`)
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'edits'], { cwd: dir })
  run(dir, env, 'node', 'mocktest.mjs')
  assert.equal(last().treeStable, false)
  assert.equal(last().baselineRecorded, false)
  assert.equal(existsSync(join(out, 'state.json')), false)
  // 未追跡2000件超で treeHash・treeStable が null でも、establish の全部流しが永遠に繰り返されないよう基準を記録する
  const dirNull = repo()
  const outNull = tmp('tg-out-')
  const envNull = { TESTGATE_LOG: join(outNull, 'log.jsonl'), XDG_STATE_HOME: join(outNull, 'state') }
  for (let i = 0; i < 2001; i++) writeFileSync(join(dirNull, `u${i}.md`), '')
  const rNull = run(dirNull, envNull, 'node', 'mocktest.mjs')
  assert.equal(rNull.status, 0)
  const rowNull = readFileSync(join(outNull, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event === 'run').at(-1)
  assert.equal(rowNull.treeStable, null)
  assert.equal(rowNull.baselineRecorded, true)
  assert.equal(existsSync(join(outNull, 'state.json')), true)
  assert.match(run(dirNull, envNull, 'node', 'mocktest.mjs').stdout, /流さない/)
  // 名指しの passthrough は基準を記録しない
  const dir2 = repo()
  const out2 = tmp('tg-out-')
  const env2 = { TESTGATE_LOG: join(out2, 'log.jsonl'), XDG_STATE_HOME: join(out2, 'state') }
  run(dir2, env2, 'node', 'mocktest.mjs', '--named')
  const named = readFileSync(join(out2, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.event === 'run').at(-1)
  assert.equal(named.mode, 'passthrough'); assert.equal(named.establish, false); assert.equal(named.baselineRecorded, false)
  assert.equal(existsSync(join(out2, 'state.json')), false)
})
test('--cwd が相対パスでも、実アダプタが変更に関わるテストを選ぶ（相対 cwd で none になって試験を飛ばさない）', () => {
  const dir = tmp('tg-rel-')
  const out = tmp('tg-out-')
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
  mkdirSync(join(dir, 'test'))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  for (const name of ['a', 'b']) writeFileSync(join(dir, 'test', `${name}.test.mjs`), `import {test} from 'node:test'; test('${name}', () => {})\n`)
  g('init', '-q'); g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  const env = { ...process.env, TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  delete env.TESTGATE_ADAPTERS
  const go = () => spawnSync('node', [bin, 'run', '--cwd', '.', '--', 'node', '--test', 'test/*.test.mjs'], { cwd: dir, encoding: 'utf8', env })
  go() // 基準作り
  writeFileSync(join(dir, 'test', 'a.test.mjs'), `import {test} from 'node:test'; test('a', () => {})\n// edited\n`)
  assert.match(go().stdout, /変更に関わる分だけ流した/)
})
test('CI 用 --base / TESTGATE_BASE: state.json 無しでも establish に落とさず merge-base 差分で none / subset を返す', () => {
  const dir = repo()
  const out = tmp('tg-ci-base-')
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
  const baseBranch = g('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim()
  // PR ブランチを作成し、文書のみ変更して commit
  g('checkout', '-q', '-b', 'pr-docs')
  writeFileSync(join(dir, 'README.md'), 'docs only\n')
  g('add', 'README.md'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'docs only')
  // base ブランチ側が進んでも merge-base で PR 差分だけを見る
  g('checkout', '-q', baseBranch)
  writeFileSync(join(dir, 'b.txt'), 'main moved\n')
  g('add', 'b.txt'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'main move')
  g('checkout', '-q', 'pr-docs')

  const env = { ...process.env, TESTGATE_ADAPTERS: adapters, TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  // 1) 文書のみ変更 + --base <baseBranch> → establish に落ちず none（exit 0）
  const rNone = spawnSync('node', [bin, 'run', '--cwd', dir, '--base', baseBranch, '--', 'node', 'mocktest.mjs'], { encoding: 'utf8', env })
  assert.equal(rNone.status, 0)
  assert.match(rNone.stdout, /流さない/)
  assert.equal(existsSync(join(out, 'state.json')), false)

  // 2) a.txt を変更して commit + TESTGATE_BASE → subset で a のみ実行（main 側の b.txt 変更は拾わない）
  writeFileSync(join(dir, 'a.txt'), 'pr code\n')
  g('add', 'a.txt'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'code change')
  const rSub = spawnSync('node', [bin, 'run', '--cwd', dir, '--', 'node', 'mocktest.mjs'], { encoding: 'utf8', env: { ...env, TESTGATE_BASE: baseBranch } })
  assert.equal(rSub.status, 0)
  assert.match(rSub.stdout, /running a/)
  assert.match(rSub.stdout, /変更に関わる分だけ流した/)

  // 3) 解決できない --base は安全側として passthrough（元のテストを実行）
  const rBad = spawnSync('node', [bin, 'run', '--cwd', dir, '--base', 'refs/heads/nonexistent-base', '--', 'node', 'mocktest.mjs'], { encoding: 'utf8', env })
  assert.equal(rBad.status, 0)
  assert.match(rBad.stdout, /running all/)
  const last = readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1)
  assert.equal(last.mode, 'passthrough')
  assert.match(last.reason, /解決できない/)
})
