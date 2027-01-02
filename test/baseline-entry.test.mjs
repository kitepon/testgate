// 基準は root×入口（実行場所・前置きの環境変数・argv）ごと。ある入口の全部通過で別の入口を「確かめ済み」にしない。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmp } from './tmp.mjs'
import { baselineState, nextBaselineState } from '../lib/git.mjs'

const bin = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))
const adapters = fileURLToPath(new URL('./fixtures/mock-adapter', import.meta.url))

function setup() {
  const dir = tmp('tg-entry-')
  const out = tmp('tg-entry-out-')
  // SUITE=db の時と、流す対象の .txt が broken の時に落ちる
  const script = `import { readFileSync } from 'node:fs'
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null
const broken = (only ? [only] : ['a', 'b']).some(n => { try { return readFileSync(n + '.txt', 'utf8') === 'broken' } catch { return false } })
console.log('running', only ?? 'all'); process.exit(broken || process.env.SUITE === 'db' ? 1 : 0)
`
  writeFileSync(join(dir, 'mocktest.mjs'), script)
  writeFileSync(join(dir, 'a.txt'), 'a'); writeFileSync(join(dir, 'b.txt'), 'b')
  for (const p of ['p1', 'p2']) { mkdirSync(join(dir, p)); writeFileSync(join(dir, p, 'mocktest.mjs'), script) }
  const git = (...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8' }).stdout.trim()
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init')
  const env = { ...process.env, TESTGATE_ADAPTERS: adapters, TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const run = ({ cwd = dir, names, extra = {}, args = [] } = {}) => {
    const r = spawnSync('node', [bin, 'run', '--cwd', cwd, ...(names ? ['--env-names', names] : []), '--', 'node', 'mocktest.mjs', ...args], { encoding: 'utf8', env: { ...env, ...extra } })
    const row = readFileSync(join(out, 'log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1)
    return { ...r, row }
  }
  const statePath = join(out, 'state.json')
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'))
  return { dir, out, env, git, run, state, statePath }
}

test('同じ root の別の入口は none にせず全部流し、自分の二回目は流さない', () => {
  const { run } = setup()
  assert.equal(run().row.establish, true)
  const other = { args: ['--db'] }
  assert.equal(run(other).row.establish, true)
  assert.equal(run(other).row.event, 'none')
  assert.equal(run().row.event, 'none')
})

test('同じ argv でも実行する package の場所が違えば別の入口', () => {
  const { dir, run } = setup()
  assert.equal(run({ cwd: join(dir, 'p1') }).row.establish, true)
  assert.equal(run({ cwd: join(dir, 'p2') }).row.establish, true)
  assert.equal(run({ cwd: join(dir, 'p2') }).row.event, 'none')
})

test('前置きの環境変数の値が違えば別の入口。値は state と log に残らない', () => {
  const { out, run } = setup()
  assert.equal(run().status, 0)
  const db = run({ names: 'SUITE', extra: { SUITE: 'db' } })
  assert.equal(db.row.event, 'run'); assert.equal(db.status, 1)
  const unit = { names: 'SUITE', extra: { SUITE: 'unit-secret' } }
  assert.equal(run(unit).row.establish, true)
  assert.equal(run(unit).row.event, 'none')
  assert.doesNotMatch(readFileSync(join(out, 'state.json'), 'utf8') + readFileSync(join(out, 'log.jsonl'), 'utf8'), /unit-secret/)
})

test('基準の無い入口は root の最後の通過との差分で選ぶ（commit 済みの壊れた変更を落とさず、verify-tree も通さない）', () => {
  const { dir, env, git, run } = setup()
  run()
  const passed = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'a.txt'), 'broken'); git('commit', '-qam', 'break a')
  writeFileSync(join(dir, 'b.txt'), 'edited')
  const r = run({ args: ['--db'] })
  assert.equal(r.status, 1); assert.equal(r.row.base, passed); assert.equal(r.row.mode, 'subset')
  git('commit', '-qam', 'edit b')
  assert.equal(spawnSync('node', [bin, 'verify-tree', '--cwd', dir], { env }).status, 1)
})

test('旧版の state（root だけの記録）は通った証拠にしない。旧版が後から書いても同じ', () => {
  const { dir, git, run, state, statePath } = setup()
  const head = git('rev-parse', 'HEAD')
  const root = git('rev-parse', '--show-toplevel')
  writeFileSync(statePath, JSON.stringify({ lastFullPass: { [root]: head } }))
  assert.equal(run().row.establish, true)
  writeFileSync(join(dir, 'a.txt'), 'a2'); git('commit', '-qam', 'a2')
  const old = state(); old.lastFullPass[root] = git('rev-parse', 'HEAD')
  writeFileSync(statePath, JSON.stringify(old))
  const r = run()
  assert.equal(r.row.mode, 'subset'); assert.equal(r.row.base, head)
})

test('基準の commit が消えていたら全部流して記録し直す', () => {
  const { run, state, statePath } = setup()
  run()
  const gone = '0'.repeat(40)
  const s = state()
  for (const entries of Object.values(s.lastFullPassByEntry)) for (const k of Object.keys(entries)) entries[k] = gone
  for (const k of Object.keys(s.lastFullPass)) s.lastFullPass[k] = gone
  writeFileSync(statePath, JSON.stringify(s))
  const r = run()
  assert.equal(r.row.establish, true); assert.equal(r.row.baselineRecorded, true)
  assert.equal(run().row.event, 'none')
})

test('hook は前置きの環境変数の名前を --env-names で渡し、TESTGATE_* は渡さない', { skip: process.platform === 'win32' && 'POSIXの環境変数構文' }, () => {
  const { dir, env } = setup()
  const r = spawnSync('node', [bin, 'hook', 'claude'], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'SUITE=db TESTGATE_FULL=1 npm test' }, cwd: dir }), encoding: 'utf8',
    env: { ...env, TESTGATE_PHASE: '1', TESTGATE_ADAPTERS: fileURLToPath(new URL('./fixtures/hook-adapter', import.meta.url)) } })
  const command = JSON.parse(r.stdout).hookSpecificOutput.updatedInput.command
  assert.match(command, /^SUITE=db TESTGATE_FULL=1 .* --env-names SUITE -- npm test$/)
})

test('baselineState と nextBaselineState が lib/baseline.machine.json の遷移と一致する', () => {
  const machine = JSON.parse(readFileSync(new URL('../lib/baseline.machine.json', import.meta.url), 'utf8'))
  assert.equal(baselineState(null, null), machine.initial)
  assert.equal(baselineState('abc', null), 'unestablished')
  assert.equal(baselineState(null, 'abc'), 'unestablished')
  assert.equal(baselineState('abc', 'abc'), 'established')
  for (const [state, spec] of Object.entries(machine.states)) {
    for (const [event, tr] of Object.entries(spec.on)) {
      assert.equal(nextBaselineState(state, event), tr.target, `${state} + ${event}`)
    }
    assert.equal(nextBaselineState(state, 'UNKNOWN_EVENT'), state)
  }
})
