import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkMacScope, formatRejection } from '../lib/mac-scope.mjs'

const BIN = resolve(import.meta.dirname, '..', 'bin', 'testgate.mjs')

function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'testgate-mac-scope-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return dir
}

const GOOD_WORKFLOW = `
name: CI
on: [pull_request, push, workflow_dispatch]
jobs:
  classify:
    runs-on: ubuntu-latest
    steps:
      - run: node testgate/bin/testgate.mjs check-mac-scope --gha-annotations
  linux:
    needs: [classify]
    runs-on: [self-hosted, factory, linux-workstation]
    steps:
      - run: npm test
  macos:
    needs: [classify, linux]
    runs-on: [self-hosted, factory, macos-native]
    steps:
      - run: node scripts/run-ci.mjs
`

const GOOD_RUNNER = `import { readFileSync } from 'node:fs'; const m = JSON.parse(readFileSync('.testgate-mac.json', 'utf8')); console.log(m.tests);`

test('passes valid narrowed repo with darwin signal and rejects pure-logic test', () => {
  const repo = makeRepo({
    '.github/workflows/ci.yml': GOOD_WORKFLOW,
    'scripts/run-ci.mjs': GOOD_RUNNER,
    '.testgate-mac.json': JSON.stringify({ version: 1, mode: 'narrowed', tests: ['test/mac-pty.test.mjs'] }),
    'src/pty.ts': 'export const isMac = process.platform === "darwin";\n',
    'test/mac-pty.test.mjs': 'import { isMac } from "../dist/pty.js";\nconsole.log(isMac);\n',
    'test/pure-1.test.mjs': 'export const x = 1;\n',
    'test/pure-2.test.mjs': 'export const x = 2;\n',
    'test/pure-3.test.mjs': 'export const x = 3;\n',
    'test/pure-4.test.mjs': 'export const x = 4;\n',
  })
  try {
    const ok = checkMacScope({ cwd: repo })
    assert.equal(ok.ok, true, JSON.stringify(ok.violations))
    assert.equal(ok.mode, 'narrowed')
    assert.deepEqual(ok.tests, ['test/mac-pty.test.mjs'])

    // Pure test with comment mentioning macOS/tmux + shared test-env helper must still fail NO_OS_SURFACE
    writeFileSync(join(repo, 'test/test-env.mjs'), 'export const plat = process.platform;\n')
    writeFileSync(join(repo, 'test/pure-1.test.mjs'), `
      // mentions darwin and tmux in a comment only
      import { plat } from './test-env.mjs';
      import { execFileSync } from 'node:child_process';
      const re = /foo/.exec('foo');
      console.log(plat, execFileSync, re);
    `)
    writeFileSync(join(repo, '.testgate-mac.json'), JSON.stringify({
      version: 1,
      mode: 'narrowed',
      tests: ['test/mac-pty.test.mjs', 'test/pure-1.test.mjs'],
    }))
    const fail = checkMacScope({ cwd: repo })
    assert.equal(fail.ok, false)
    assert.ok(fail.violations.some(v => v.code === 'NO_OS_SURFACE' && v.file === 'test/pure-1.test.mjs'))
    const msg = formatRejection(fail, { ghaAnnotations: true })
    assert.match(msg, /::error file=test\/pure-1\.test\.mjs::/)
    assert.match(msg, /How to fix:/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('follows new URL(..., import.meta.url) (N1) and detects *.test.py in totalRepoTests', () => {
  const repo = makeRepo({
    '.github/workflows/ci.yml': GOOD_WORKFLOW,
    'scripts/run-ci.mjs': GOOD_RUNNER,
    '.testgate-mac.json': JSON.stringify({ version: 1, mode: 'narrowed', tests: ['scripts/hash-proof.test.mjs'] }),
    'scripts/hash-proof.mjs': 'import { lstatSync } from "node:fs"; export const f = lstatSync;\n',
    'scripts/hash-proof.test.mjs': 'const target = new URL("./hash-proof.mjs", import.meta.url); console.log(target);\n',
    'tests/install/onepassword.test.py': 'def test_ok(): assert True\n',
  })
  try {
    const r = checkMacScope({ cwd: repo })
    assert.equal(r.ok, true, JSON.stringify(r.violations))
    assert.equal(r.totalRepoTests, 2)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('rejects mode=none BEFORE --override-full (F7) and rejects ungated/unbound workflows (F1/F2)', () => {
  const repo = makeRepo({
    '.github/workflows/ci.yml': `
name: CI
on: [pull_request]
jobs:
  mac:
    runs-on: [self-hosted, factory, macos-native]
    steps:
      - run: npm test
`,
    '.testgate-mac.json': JSON.stringify({ version: 1, mode: 'none' }),
  })
  try {
    const noneRes = checkMacScope({ cwd: repo, overrideFull: true })
    assert.equal(noneRes.ok, false)
    assert.ok(noneRes.violations.some(v => v.code === 'MACOS_NOT_APPLICABLE'))

    mkdirSync(join(repo, 'test'), { recursive: true })
    writeFileSync(join(repo, '.testgate-mac.json'), JSON.stringify({
      version: 1, mode: 'narrowed', tests: ['test/a.test.mjs'],
    }))
    writeFileSync(join(repo, 'test/a.test.mjs'), 'export const p = process.platform;\n')
    writeFileSync(join(repo, 'test/b.test.mjs'), 'export const b = 1;\n')
    const ungated = checkMacScope({ cwd: repo })
    assert.equal(ungated.ok, false)
    assert.ok(ungated.violations.some(v => v.code === 'UNGATED_MACOS_WORKFLOW'))
    assert.ok(ungated.violations.some(v => v.code === 'MAC_WORKFLOW_UNBOUND'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('ios-app ignores fixtures/Package.swift (F6) and passes real XcodeGen project.yml', () => {
  const repo = makeRepo({
    'fixtures/swift/Package.swift': '// fixture only\n',
    '.testgate-mac.json': JSON.stringify({ version: 1, mode: 'ios-app' }),
  })
  try {
    const fail = checkMacScope({ cwd: repo })
    assert.equal(fail.ok, false)
    assert.ok(fail.violations.some(v => v.code === 'IOS_APP_MARKER_MISSING'))

    writeFileSync(join(repo, 'project.yml'), 'name: App\noptions:\n  bundleIdPrefix: dev.kitepon\n')
    const ok = checkMacScope({ cwd: repo })
    assert.equal(ok.ok, true, JSON.stringify(ok.violations))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('scaled cap allows 33/820 (Lattice) and rejects >30% or >cap; budget expiry fails open with warning', () => {
  const files = {
    '.github/workflows/ci.yml': GOOD_WORKFLOW,
    'scripts/run-ci.mjs': GOOD_RUNNER,
  }
  const macTests = []
  for (let i = 0; i < 40; i++) {
    const f = `test/t${i}.test.mjs`
    files[f] = i < 15 ? 'export const p = process.platform;\n' : 'export const x = 1;\n'
    if (i < 13) macTests.push(f) // 13/40 = 32.5% > 30%
  }
  files['.testgate-mac.json'] = JSON.stringify({ version: 1, mode: 'narrowed', tests: macTests })
  const repo = makeRepo(files)
  try {
    const tooBroad = checkMacScope({ cwd: repo })
    assert.equal(tooBroad.ok, false)
    assert.ok(tooBroad.violations.some(v => v.code === 'MAC_SCOPE_TOO_BROAD'))

    // Budget = -1 ms triggers fail-open warning instead of hard failure
    writeFileSync(join(repo, '.testgate-mac.json'), JSON.stringify({
      version: 1, mode: 'narrowed', tests: ['test/t39.test.mjs'],
    }))
    const budget = checkMacScope({ cwd: repo, budgetMs: -1 })
    assert.equal(budget.ok, true)
    assert.ok(budget.warnings.some(w => w.code === 'REACHABILITY_BUDGET_EXCEEDED'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('CLI check-mac-scope returns exit 0 on pass and exit 1 with annotations on reject', () => {
  const repo = makeRepo({
    '.github/workflows/ci.yml': GOOD_WORKFLOW,
    'scripts/run-ci.mjs': GOOD_RUNNER,
    '.testgate-mac.json': JSON.stringify({ version: 1, mode: 'narrowed', tests: ['test/pure.test.mjs'] }),
    'test/pure.test.mjs': 'export const a = 1;\n',
    'test/other.test.mjs': 'export const b = 2;\n',
  })
  try {
    const r = spawnSync(process.execPath, [BIN, 'check-mac-scope', '--cwd', repo, '--gha-annotations'], { encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.equal(JSON.parse(r.stdout).ok, false)
    assert.match(r.stderr, /::error file=test\/pure\.test\.mjs::/)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
