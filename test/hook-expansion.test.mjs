// hook はシェルが展開する語を引用で潰さない。試験に届く値は利用者が打った通り（展開後）になる。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { singleCommand } from '../lib/compound.mjs'
import { tmp } from './tmp.mjs'

const bin = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))
const adapters = fileURLToPath(new URL('./fixtures/hook-adapter', import.meta.url))

test('展開される語を持つ単独コマンドは包まない（POSIX・pwsh）', () => {
  for (const c of ['CACHE=$HOME/x npm test', 'npx vitest run $DIR', 'timeout 60 env A=~/x npm test', 'npm test "$DIR"', 'pytest ~/t']) assert.equal(singleCommand(c, 'posix'), null, c)
  for (const c of ['npx vitest run $DIR', 'npm test "$env:DIR"']) assert.equal(singleCommand(c, 'pwsh'), null, c)
  assert.deepEqual(singleCommand("pytest -k '$x' \\$y", 'posix').argv, ['pytest', '-k', '$x', '$y'])
  assert.deepEqual(singleCommand("pytest -k '$x'", 'pwsh').argv, ['pytest', '-k', '$x'])
  assert.equal(singleCommand("pytest 'tests/*.py'", 'posix').originalShell, undefined)
  assert.deepEqual(singleCommand('npm test # note', 'posix').argv, ['npm', 'test'])
})

test('hook を通した glob は流す時に展開され、単引用の $ は文字のまま', { skip: process.platform === 'win32' && 'POSIXの構文' }, () => {
  const dir = tmp('tg-exp-')
  const out = tmp('tg-exp-out-')
  writeFileSync(join(dir, 'mocktest.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
  writeFileSync(join(dir, 'a.txt'), 'a'); writeFileSync(join(dir, 'b.txt'), 'b')
  writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node mocktest.mjs"}}')
  const git = (...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir })
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init')
  const env = { ...process.env, TESTGATE_PHASE: '1', TESTGATE_ADAPTERS: adapters, TESTGATE_LOG: join(out, 'log.jsonl'), XDG_STATE_HOME: join(out, 'state') }
  const r = spawnSync('node', [bin, 'hook', 'claude'], { encoding: 'utf8', env, input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: "npm test -- *.txt '$HOME'" }, cwd: dir }) })
  const command = JSON.parse(r.stdout).hookSpecificOutput.updatedInput.command
  assert.match(command, / --original-shell /)
  const x = spawnSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8', env })
  assert.equal(x.status, 0, x.stderr)
  assert.match(x.stdout, /\["a\.txt","b\.txt","\$HOME"\]/)
})

test('読み取り専用の版から ensurePruneTools を二回続けて呼べる', { skip: process.platform === 'win32' && 'POSIXの権限' }, async () => {
  const release = tmp('tg-ro-')
  cpSync(fileURLToPath(new URL('../lib/prune', import.meta.url)), release, { recursive: true })
  for (const f of readdirSync(release)) chmodSync(join(release, f), 0o444)
  const { ensurePruneTools, PRUNE_DEPS } = await import(pathToFileURL(join(release, 'tools.mjs')).href)
  const dir = tmp('tg-tools-')
  // 導入済みに見せて npm を呼ばせない
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: PRUNE_DEPS }))
  for (const name of Object.keys(PRUNE_DEPS)) { cpSync(join(release, 'tools.mjs'), join(dir, 'node_modules', name, 'package.json'), { recursive: true }) }
  const env = { TESTGATE_PRUNE_TOOLS: dir }
  ensurePruneTools({ env })
  assert.doesNotThrow(() => ensurePruneTools({ env }))
})
