import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmp } from './tmp.mjs'
import { isStandardEntryPassthrough, isValidPrEvidenceRow, verifyTreeEvidence } from '../lib/pr-evidence.mjs'

const BIN = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function makeRepo() {
  const dir = tmp('testgate-pr-ev-')
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test test/*.test.mjs' } }))
  mkdirSync(join(dir, 'test'))
  writeFileSync(join(dir, 'test', 'a.test.mjs'), "import test from 'node:test'\ntest('ok', () => {})\n")
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

test('isValidPrEvidenceRow accepts none, subset, full, and standard-entry passthrough', () => {
  const tree = 'a'.repeat(40)
  assert.equal(isValidPrEvidenceRow({ event: 'none', treeId: tree, treeStable: true }, tree), true)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'subset', status: 0, timedOut: false, treeId: tree, treeStable: true }, tree), true)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'full', status: 0, timedOut: false, treeId: tree, treeStable: null }, tree), true)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'passthrough', status: 0, timedOut: false, treeId: tree, treeStable: true, command: 'npm test', reason: 'compound' }, tree), true)
  assert.equal(isStandardEntryPassthrough({ command: 'cargo test', reason: 'unnarrowable' }), true)
  assert.equal(isStandardEntryPassthrough({ command: "node --test 'test/*.test.mjs'", reason: 'unnarrowable' }), true)
})

test('isValidPrEvidenceRow rejects single-file passthrough, filter flags, unstable tree, and failures', () => {
  const tree = 'b'.repeat(40)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'passthrough', status: 0, timedOut: false, treeId: tree, treeStable: true, command: 'node --test test/a.test.mjs', reason: 'node --test: ファイルの名指し（test/a.test.mjs）なので触らない' }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'passthrough', status: 0, timedOut: false, treeId: tree, treeStable: true, command: 'pytest tests/test_a.py', reason: 'explicit' }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'passthrough', status: 0, timedOut: false, treeId: tree, treeStable: true, command: 'pytest -k foo', reason: 'explicit' }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'passthrough', status: 0, timedOut: false, treeId: tree, treeStable: true, command: 'vitest run src/foo.spec.ts', reason: 'explicit' }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'subset', status: 0, timedOut: false, treeId: tree, treeStable: false }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'subset', status: 1, timedOut: false, treeId: tree, treeStable: true }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'run', mode: 'full', status: 0, timedOut: true, treeId: tree, treeStable: true }, tree), false)
  assert.equal(isValidPrEvidenceRow({ event: 'none', treeId: 'c'.repeat(40), treeStable: true }, tree), false)
})

test('event: none records treeId matching HEAD^{tree} and passes verify-tree CLI', () => {
  const dir = makeRepo()
  const log = join(tmp('testgate-pr-log-'), 'log.jsonl')
  const env = { ...process.env, TESTGATE_LOG: log }

  // Modify only README.md and commit; --base HEAD~1 yields mode: 'none'
  writeFileSync(join(dir, 'README.md'), 'updated\n')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'docs only')
  const headTree = git(dir, 'rev-parse', 'HEAD^{tree}')

  // Before running testgate, verify-tree must fail
  assert.equal(verifyTreeEvidence({ cwd: dir, env }).ok, false)

  const run = spawnSync(process.execPath, [BIN, 'run', '--cwd', dir, '--base', 'HEAD~1', '--', 'npm', 'test'], { env, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)

  const rows = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const noneRow = rows.find(r => r.event === 'none')
  assert.ok(noneRow, 'expected event: none row')
  assert.equal(noneRow.treeId, headTree)
  assert.equal(noneRow.treeStable, true)

  // verify-tree CLI succeeds with exit 0 and matching treeId
  const cli = spawnSync(process.execPath, [BIN, 'verify-tree', '--cwd', dir], { env, encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  const parsed = JSON.parse(cli.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.treeId, headTree)
  assert.equal(parsed.matched.event, 'none')
})
