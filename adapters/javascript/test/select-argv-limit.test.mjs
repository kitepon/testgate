// 選んだファイルの argv 長の上限は OS ごと。Linux/macOS では 7000 字を超えても subset のまま流す。

import test from 'node:test'
import assert from 'node:assert/strict'
import { argvLimit } from '../adapter.mjs'
import { makeRepo, run } from './helpers.mjs'

const ALL = ['node', '--test', 'test/*.test.mjs']

// shared.mjs を読むテストを count 個、読まないテストを 5 個。名前を長くして argv を膨らませる。
const repo = count => {
  const files = { 'src/shared.mjs': 'export const x = 1\n' }
  const pad = 'p'.repeat(60)
  for (let i = 0; i < count; i++) files[`test/${pad}-${i}.test.mjs`] = "import '../src/shared.mjs'\n"
  for (let i = 0; i < 5; i++) files[`test/free-${i}.test.mjs`] = 'export {}\n'
  return files
}

test('argvLimit: Windows は 7000、それ以外は 100000', () => {
  assert.equal(argvLimit('win32'), 7000)
  for (const platform of ['linux', 'darwin']) assert.equal(argvLimit(platform), 100_000)
})

test('7000 字を超える argv でも、上限の内側なら subset（Windows 以外）', async t => {
  const result = await run(makeRepo(t, repo(150)), ALL, ['src/shared.mjs'])
  // Windows の上限は 7000 なので full（元の短い argv）。ここで先に返す。
  if (process.platform === 'win32') return assert.equal(result.mode, 'full')
  const joined = result.argv.join(' ').length
  assert.ok(joined > 7000, `argv ${joined}`)
  assert.equal(result.mode, 'subset')
  assert.equal(result.argv.length, 2 + 150)
})

test('上限を超えたら full（元の argv）', async t => {
  const result = await run(makeRepo(t, repo(argvLimit() / 60 + 200)), ALL, ['src/shared.mjs'])
  assert.equal(result.mode, 'full')
  assert.deepEqual(result.argv, ALL)
  assert.match(result.reason, /コマンド行に収まらない/)
})
