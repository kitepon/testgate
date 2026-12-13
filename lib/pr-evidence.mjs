import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { logPath } from './log.mjs'
import { splitWords } from './shell-words.mjs'

const NARROW_REASON_RE = /名指し|絞り込|specific|filter|narrowed/i
const FILTER_FLAGS = new Set([
  '--test-name-pattern', '-k', '-t', '--filter', '-run', '-only-testing',
  '--grep', '-g', '--testPathPattern', '--testNamePattern', '--exact',
])
const EXPLICIT_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+\.(?:test|spec)\.[a-z0-9]+|[^/]+_test\.[a-z0-9]+)(?:::.*)?$/i

/**
 * Standard-entry passthrough (e.g. `npm test`, `cargo test`, `vitest run`, `node --test`)
 * is valid PR evidence; explicit single-file or filter-narrowed passthrough is not.
 */
export function isStandardEntryPassthrough(row) {
  if (!row || typeof row !== 'object') return false
  if (typeof row.reason === 'string' && NARROW_REASON_RE.test(row.reason)) return false
  const cmd = typeof row.command === 'string' ? row.command.trim() : ''
  if (!cmd) return false
  const { words = [] } = splitWords(cmd) || {}
  if (!words.length) return false
  for (const w of words) {
    if (FILTER_FLAGS.has(w)) return false
    if (/^--(?:test-name-pattern|filter|grep|testPathPattern|testNamePattern)=/.test(w)) return false
    if (/^-only-testing:/.test(w)) return false
    if (w.includes('*')) continue
    if (w.includes('::')) return false
    if (EXPLICIT_TEST_FILE_RE.test(w)) return false
  }
  return true
}

export function isValidPrEvidenceRow(row, treeId) {
  if (!row || typeof row !== 'object' || !treeId) return false
  if (row.treeId !== treeId) return false
  if (row.treeStable === false) return false
  if (row.event === 'none') return true
  if (row.event !== 'run') return false
  if (row.status !== 0 || row.timedOut === true) return false
  if (row.mode === 'subset' || row.mode === 'full') return true
  if (row.mode === 'passthrough') return isStandardEntryPassthrough(row)
  return false
}

export function resolveHeadTreeId(cwd) {
  const r = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{tree}'], { cwd, encoding: 'utf8', timeout: 3000 })
  if (r.status !== 0) return null
  const oid = r.stdout.trim()
  return /^[0-9a-f]{40,64}$/.test(oid) ? oid : null
}

export function verifyTreeEvidence({ cwd = process.cwd(), treeId = null, env = process.env, maxLines = 2000 } = {}) {
  const target = treeId || resolveHeadTreeId(cwd)
  if (!target) return { ok: false, treeId: null, reason: 'tree_id_unresolvable' }
  const path = logPath(env)
  let raw
  try { raw = readFileSync(path, 'utf8') } catch { return { ok: false, treeId: target, reason: 'log_unreadable', logPath: path } }
  const lines = raw.trim().split('\n')
  const start = Math.max(0, lines.length - maxLines)
  for (let i = lines.length - 1; i >= start; i--) {
    if (!lines[i]) continue
    let row
    try { row = JSON.parse(lines[i]) } catch { continue }
    if (isValidPrEvidenceRow(row, target)) {
      return {
        ok: true,
        treeId: target,
        reason: 'matched',
        matched: { ts: row.ts ?? null, event: row.event, mode: row.mode ?? null, adapter: row.adapter ?? null, command: row.command ?? null },
      }
    }
  }
  return { ok: false, treeId: target, reason: 'no_matching_tree_evidence', logPath: path }
}
