import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { logPath } from './log.mjs'

// git の問い合わせ。失敗（git が無い、timeout、出力が上限超え、終了コード非0）は null。
// 上限は 64MB（既定の 1MB では未追跡の多い置き場で切れ、「変更なし」と誤る。トロニーの実機で出た）。
function git(args, cwd, env = process.env) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024 })
  if (r.error || r.status !== 0) return null
  return r.stdout
}

// 同じ問い合わせの生のバイト列版（diff --binary をそのまま hash する）。失敗は null。
function gitBytes(args, cwd, env = process.env) {
  const r = spawnSync('git', args, { cwd, env, timeout: 5000, maxBuffer: 64 * 1024 * 1024 })
  return r.error || r.status !== 0 ? null : r.stdout
}

const MAX_UNTRACKED_FILES = 2000
const MAX_UNTRACKED_BYTES = 64 * 1024 * 1024

// 作業木の内容から Git tree object の SHA-1（commit^{tree} と同じ値）を求める。
// 実 index を一時 index へ複製して stat キャッシュを活かし（複製できない時だけ read-tree HEAD）、一時 object directory へ write-tree する。
// 本物の index や通常のオブジェクト置き場は更新しない（git-lfs 等の clean フィルタが自身のキャッシュを書く場合はある）。
function computeTreeId(root, isClean) {
  if (isClean) {
    const headTree = git(['rev-parse', '--verify', '-q', 'HEAD^{tree}'], root)?.trim()
    return headTree && /^[0-9a-f]{40}$/.test(headTree) ? headTree : null
  }
  const objRel = git(['rev-parse', '--git-path', 'objects'], root)?.trim()
  const idxRel = git(['rev-parse', '--git-path', 'index'], root)?.trim()
  if (!objRel) return null
  const altObjects = resolve(root, objRel)
  const dir = mkdtempSync(join(tmpdir(), 'tg-tree-'))
  try {
    const objDir = join(dir, 'objects')
    const tempIndex = join(dir, 'index')
    mkdirSync(objDir)
    const env = {
      ...process.env,
      GIT_INDEX_FILE: tempIndex,
      GIT_OBJECT_DIRECTORY: objDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: altObjects,
    }
    const writeWithSeed = (copyIndex) => {
      if (copyIndex) {
        if (!idxRel) return null
        try { copyFileSync(resolve(root, idxRel), tempIndex) } catch { return null }
      } else {
        rmSync(tempIndex, { force: true })
        if (git(['read-tree', 'HEAD'], root, env) === null) return null
      }
      if (git(['add', '-A', '--'], root, env) === null) return null
      const tree = git(['write-tree'], root, env)?.trim()
      return tree && /^[0-9a-f]{40}$/.test(tree) ? tree : null
    }
    return writeWithSeed(true) ?? writeWithSeed(false)
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// 試験が走る時点の状態: HEAD と、未commit（追跡の差分と未追跡ファイル）の指紋。
// treeHash は「testedCommit と未commitの中身が同じなら同じ値」の識別子。
// treeId は内容ベースの Git tree SHA-1（commit 前後や CI の commit^{tree} と一致する）。
// 不明（git 無し・初回commit前・上限超え・問い合わせ失敗）は null。
// 限界: .gitignore された物（生成物・node_modules）は指紋に入らない。
export function testedState(cwd) {
  const root = repoRoot(cwd)
  const head = root ? git(['rev-parse', '--verify', '-q', 'HEAD'], root)?.trim() : null
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return { testedCommit: null, treeHash: null, treeId: null }
  const diff = gitBytes(['diff', 'HEAD', '--binary'], root)
  const listed = gitBytes(['ls-files', '--others', '--exclude-standard', '-z'], root)
  if (diff === null || listed === null) return { testedCommit: head, treeHash: null, treeId: null }
  const names = listed.toString('utf8').split('\0').filter(Boolean).sort()
  if (names.length > MAX_UNTRACKED_FILES) return { testedCommit: head, treeHash: null, treeId: null }
  const hash = createHash('sha256').update(head).update('\n').update(diff)
  let total = 0
  for (const name of names) {
    try {
      const info = lstatSync(`${root}/${name}`)
      if (!info.isFile()) { hash.update(`${name}\0${info.isSymbolicLink() ? 'link' : 'other'}\0`); continue }
      total += info.size
      if (total > MAX_UNTRACKED_BYTES) return { testedCommit: head, treeHash: null, treeId: null }
      hash.update(`${name}\0`).update(createHash('sha256').update(readFileSync(`${root}/${name}`)).digest())
    } catch { return { testedCommit: head, treeHash: null, treeId: null } }
  }
  const treeId = computeTreeId(root, diff.length === 0 && names.length === 0)
  return { testedCommit: head, treeHash: hash.digest('hex'), treeId }
}

export function repoRoot(cwd) {
  const out = git(['rev-parse', '--show-toplevel'], cwd)
  return out ? out.trim() : null
}

// 外部指定の基準 ref（CI の origin/main など）を解決する。merge-base が取れればその commit、無ければ ref^{commit}。解決できなければ null。
export function resolveBaseRef(cwd, baseRef) {
  if (typeof baseRef !== 'string' || !baseRef.trim()) return null
  const root = repoRoot(cwd)
  if (!root) return null
  const ref = baseRef.trim()
  const mb = git(['merge-base', ref, 'HEAD'], root)?.trim()
  if (mb && /^[0-9a-f]{40}$/.test(mb)) return mb
  const rev = git(['rev-parse', '--verify', '-q', `${ref}^{commit}`], root)?.trim()
  return rev && /^[0-9a-f]{40}$/.test(rev) ? rev : null
}

// 変更ファイル（リポジトリ相対）。base があれば base との差分、無ければ HEAD との差分。どちらも未追跡を含む。
export function changedFiles(cwd, base) {
  const root = repoRoot(cwd)
  if (!root) return null
  const ref = base && git(['cat-file', '-e', `${base}^{commit}`], root) !== null ? base : 'HEAD'
  const others = untracked(root)
  if (others === null) return { root, error: 'git ls-files --others が失敗' }
  const hasHead = git(['rev-parse', '--verify', '-q', 'HEAD'], root) !== null
  if (!hasHead) {
    // HEAD が無い（初回commit前）: 全追跡ファイルを変更扱い
    const all = git(['ls-files'], root)
    if (all === null) return { root, error: 'git ls-files が失敗' }
    return { root, base: null, changed: uniq(all.split('\n').concat(others)) }
  }
  const diff = git(['diff', '--name-only', ref, '--'], root)
  if (diff === null) return { root, error: `git diff ${ref} が失敗` }
  return { root, base: ref === base ? base : null, changed: uniq(diff.split('\n').concat(others)) }
}

// 失敗は null（空配列ではない）。呼ぶ側は「変更なし」と区別する
function untracked(root) { const out = git(['ls-files', '--others', '--exclude-standard'], root); return out === null ? null : out.split('\n') }
function uniq(list) { return [...new Set(list.map(s => s.trim()).filter(Boolean))].sort() }

const BASELINE_MACHINE = JSON.parse(readFileSync(new URL('./baseline.machine.json', import.meta.url), 'utf8'))

export function baselineState(own, resolvedBase) {
  return own && resolvedBase ? 'established' : BASELINE_MACHINE.initial
}

export function nextBaselineState(state, event) {
  return BASELINE_MACHINE.states[state]?.on?.[event]?.target ?? state
}

// 「最後に全部通った commit」の記録。確認済みの根拠は root×入口key ごと（lastFullPassByEntry）。
// root だけの記録（lastFullPass）は、入口の基準が無い時の差分の起点と、版を戻した時の旧版が使う。
export function statePath(env = process.env) { return join(dirname(logPath(env)), 'state.json') }
export function readState(env = process.env) {
  try { return JSON.parse(readFileSync(statePath(env), 'utf8')) } catch { return { lastFullPass: {} } }
}
export function lastFullPass(root, env = process.env) { return readState(env).lastFullPass?.[root] ?? null }
export function lastEntryPass(root, key, env = process.env) { return readState(env).lastFullPassByEntry?.[root]?.[key] ?? null }
// 入口key: 実行場所（repo内の相対dir）、コマンド前に書かれた環境変数、利用者が書いた argv。生の値は state に残さない。
// 実行場所が分からなければ null（基準なしとして扱い、記録もしない）。
export function entryKey(cwd, argv, envNames = [], env = process.env) {
  const prefix = git(['rev-parse', '--show-prefix'], cwd)
  if (prefix === null) return null
  const vars = [...new Set(envNames)].sort().map(name => [name, env[name] ?? null])
  return createHash('sha256').update(JSON.stringify([prefix.trim(), vars, argv])).digest('hex')
}
export function recordFullPass(root, key, env = process.env) {
  const head = git(['rev-parse', 'HEAD'], root)
  if (!head || !key) return false
  const target = statePath(env)
  const state = readState(env)
  state.lastFullPass = { ...(state.lastFullPass ?? {}), [root]: head.trim() }
  state.lastFullPassByEntry = { ...(state.lastFullPassByEntry ?? {}), [root]: { ...(state.lastFullPassByEntry?.[root] ?? {}), [key]: head.trim() } }
  mkdirSync(dirname(target), { recursive: true })
  const tmpFile = `${target}.tmp.${process.pid}.${randomUUID()}`
  writeFileSync(tmpFile, JSON.stringify(state, null, 2))
  renameSync(tmpFile, target)
  return true
}
