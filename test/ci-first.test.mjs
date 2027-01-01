// 全体試験を止める条件（docs/ci-first.md）。4条件を一つずつ欠くと流れ、そろうと流さず終了値3。
import './clean-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmp } from './tmp.mjs'
import { CI_FIRST_MESSAGE, ciFirstStops } from '../lib/ci-first.mjs'

const BIN = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))
const ENTRY = 'test/*.test.mjs'

function repo(testgate = { ciFirst: [ENTRY] }) {
  const dir = tmp('tg-ci-first-')
  mkdirSync(join(dir, 'test'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', testgate }))
  writeFileSync(join(dir, 'test/a.test.mjs'), "import { test } from 'node:test'\ntest('a', () => {})\n")
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0)
  const marker = join(tmp('tg-ci-first-host-'), 'ci-first-host')
  writeFileSync(marker, '')
  return { dir, marker }
}

test('止める条件: 目印・宣言した入口・TESTGATE_FULL', () => {
  const { dir, marker } = repo()
  const env = { TESTGATE_CI_FIRST_FILE: marker }
  const stops = (over = {}) => ciFirstStops({ argv: ['node', '--test', ENTRY], cwd: join(dir, 'test'), root: dir, env, ...over })
  assert.equal(stops(), true)
  assert.equal(stops({ env: { TESTGATE_CI_FIRST_FILE: marker + '-none' } }), false)
  assert.equal(stops({ env: { ...env, TESTGATE_FULL: '1' } }), false)
  assert.equal(stops({ argv: ['node', '--test', 'test/a.test.mjs'] }), false)
  // 下の階層の package.json が優先し、root より上は見ない
  writeFileSync(join(dir, 'test/package.json'), '{}')
  assert.equal(stops(), false)
  assert.equal(stops({ cwd: dir, root: join(dir, 'test') }), true)
  assert.equal(ciFirstStops({ argv: [ENTRY], cwd: join(dir, '.git'), root: join(dir, '.git'), env }), false)
  for (const bad of [{ ciFirst: [] }, { ciFirst: ENTRY }, { ciFirst: [''] }, undefined]) {
    const other = repo(bad ?? null)
    assert.equal(ciFirstStops({ argv: [ENTRY], cwd: other.dir, root: other.dir, env: { TESTGATE_CI_FIRST_FILE: other.marker } }), false)
  }
})

test('run: 止めると未実行・終了値3・refused 行・verify-tree 不合格、名指しは流れる', () => {
  const { dir, marker } = repo()
  for (const args of [['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i']]) assert.equal(spawnSync('git', args, { cwd: dir }).status, 0)
  const log = join(tmp('tg-ci-first-log-'), 'log.jsonl')
  const env = { ...process.env, TESTGATE_LOG: log, TESTGATE_CI_FIRST_FILE: marker }
  delete env.NODE_TEST_CONTEXT
  const gate = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env, encoding: 'utf8' })
  const refused = gate('run', '--', 'node', '--test', ENTRY)
  assert.equal(refused.status, 3, refused.stderr)
  assert.equal(refused.stdout, '')
  assert.equal(refused.stderr, CI_FIRST_MESSAGE + '\n')
  const row = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1))
  assert.deepEqual([row.event, row.reason, row.command], ['refused', 'ci-first', `node --test ${ENTRY}`])
  assert.equal(gate('verify-tree').status, 1)
  assert.equal(gate('run', '--', 'node', '--test', 'test/a.test.mjs').status, 0)
})
