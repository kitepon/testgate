// package.json とロックファイルの「全体に効く」判定は、ルート・実行場所の祖先・workspace のときだけ。入れ子の別 package は依存の選択に任せる。

import test from 'node:test'
import assert from 'node:assert/strict'
import { chosen, makeRepo, run } from './helpers.mjs'

const ALL = ['node', '--test', 'test/*.test.mjs']
const MANIFESTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb']

const base = {
  'package.json': JSON.stringify({ type: 'module' }),
  'src/a.mjs': 'export const a = 1\n',
  'test/a.test.mjs': "import { a } from '../src/a.mjs'\nimport { readFileSync } from 'node:fs'\nreadFileSync(new URL('../tools/ref/package.json', import.meta.url))\nvoid a\n",
  'test/b.test.mjs': 'export {}\n',
  'tools/ref/package.json': '{}\n',
  'tools/free/package.json': '{}\n',
}

test('ルート・実行場所の祖先の package*.json とロックファイルは full', async t => {
  const cwd = makeRepo(t, base)
  for (const name of MANIFESTS) {
    const result = await run(cwd, ALL, [name])
    assert.equal(result.mode, 'full', name)
    assert.deepEqual(result.argv, ALL, name)
  }
  // サブディレクトリから走らせる時、そのディレクトリ自身と上の階層は全体に効く。
  const sub = makeRepo(t, { ...base, 'sub/package.json': '{}\n', 'sub/test/c.test.mjs': 'export {}\n' })
  const inSub = (changed) => run(sub + '/sub', ALL, changed)
  assert.equal((await inSub(['sub/package.json'])).mode, 'full')
  assert.equal((await inSub(['package-lock.json'])).mode, 'full')
})

test('workspace 構成なら、入れ子の package*.json も full', async t => {
  const byField = makeRepo(t, { ...base, 'package.json': JSON.stringify({ type: 'module', workspaces: ['tools/*'] }) })
  const byPnpm = makeRepo(t, { ...base, 'pnpm-workspace.yaml': "packages:\n  - 'tools/*'\n" })
  for (const cwd of [byField, byPnpm]) {
    for (const changed of ['tools/free/package.json', 'tools/free/package-lock.json', 'tools/ref/pnpm-lock.yaml']) {
      assert.equal((await run(cwd, ALL, [changed])).mode, 'full', changed)
    }
  }
})

test('workspace でない入れ子の package*.json は、参照されていれば subset、無ければ none', async t => {
  const cwd = makeRepo(t, base)
  const referenced = await run(cwd, ALL, ['tools/ref/package.json'])
  assert.equal(referenced.mode, 'subset')
  assert.deepEqual(chosen(referenced), ['test/a.test.mjs'])
  for (const name of MANIFESTS) assert.equal((await run(cwd, ALL, [`tools/free/${name}`])).mode, 'none', name)
})

test('Jest・Vitest も、入れ子の別 package の package.json は全体に効かせない（ルートは full）', async t => {
  const cwd = makeRepo(t, { ...base, 'package.json': JSON.stringify({ name: 'root' }), 'jest.config.js': 'export default {}\n' })
  assert.equal((await run(cwd, ['npx', 'jest'], ['tools/free/package.json'])).mode, 'subset')
  assert.equal((await run(cwd, ['npx', 'jest'], ['package.json'])).mode, 'full')
  // ランナーの設定は入れ子でも従来どおり全体に効く。
  assert.equal((await run(cwd, ['npx', 'jest'], ['tools/free/jest.config.js'])).mode, 'full')
  assert.equal((await run(cwd, ['npx', 'vitest', 'run'], ['tools/free/tsconfig.json'])).mode, 'full')
})

test('node_modules とランナーの設定は入れ子でも full のまま', async t => {
  const cwd = makeRepo(t, base)
  for (const changed of ['tools/free/node_modules/x/index.js', 'tools/free/.npmrc', 'tools/free/tsconfig.json', 'pnpm-workspace.yaml']) {
    assert.equal((await run(cwd, ALL, [changed])).mode, 'full', changed)
  }
})
