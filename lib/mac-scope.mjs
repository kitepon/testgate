// CI intake gate for self-hosted macos-native runners:
// validates .testgate-mac.json, workflow binding/gating, anti-full-suite cap,
// and static depth-<=2 OS-surface reachability before Linux/Mac tests start.
// Zero external dependencies; never imports adapters/ internals.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, posix, relative, resolve } from 'node:path'

const MAX_WALK_ENTRIES = 50_000
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_VISITED_PER_TEST = 500
const MAX_REACH_DEPTH = 2
const DEFAULT_BUDGET_MS = 3500
const VALID_MODES = new Set(['narrowed', 'ios-app', 'macos-build', 'none'])
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', 'target', 'vendor',
])
const IOS_EXCLUDED_DIRS = new Set([
  'test', 'tests', '__tests__', 'fixtures', 'examples', 'vendor',
])
const HELPER_EXCLUDE_RE = /(^|\/)(.*test-env.*|.*seat-env.*|helpers\/|fixtures\/|.*tmp\.(m?js|cjs|ts))$/u
const TEST_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec|integration)\.(?:js|mjs|cjs|ts|tsx|mts|cts)|test_[^/]+\.py|[^/]+_test\.py|[^/]+\.test\.py|[^/]+_test\.go)$|^tests\/.+\.sh$/u
const CODE_OS_SIGNAL_RE = new RegExp([
  '\\bdarwin\\b',
  'process\\.platform\\b',
  'os\\.platform\\s*\\(',
  'os\\.type\\s*\\(',
  'sys\\.platform\\b',
  'runtime\\.GOOS\\b',
  'target_os\\s*=\\s*"macos"',
  '//go:build\\s+[^\\n]*darwin',
  '\\b(?:launchctl|launchd|LaunchAgents|LaunchDaemons|xcrun|xcodebuild|xcodegen|codesign|dseditgroup|sysctl|sw_vers|osascript|pbcopy|pbpaste|swiftc|keychain|write-ban)\\b',
  'DYLD_',
  '\\.swift\\b',
  '\\.mm\\b',
  'security\\s+(?:find|add|delete)-',
  'process\\.kill\\b',
  '\\b(?:SIGTERM|SIGINT|SIGKILL|SIGHUP)\\b',
  '\\btmux\\b',
  'node-pty',
  '\\.sock\\b',
  '\\b(?:symlink|symlinkSync|lstat|lstatSync|chmod|chmodSync|umask|flock)\\b',
  'fs\\.watch\\b',
].join('|'), 'u')
const SHELL_OS_SIGNAL_RE = /\b(?:uname|launchctl|chmod|umask|kill|trap|dseditgroup|sysctl|sw_vers|security|tmux)\b|ln\s+-s/u
const DOC_REF = 'https://github.com/kitepon/testgate/blob/main/docs/ci-template.md#os-split-macos-ci-contract'

export function parseCheckMacScopeArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    manifest: '.testgate-mac.json',
    overrideFull: false,
    workflowsOnly: false,
    ghaAnnotations: process.env.GITHUB_ACTIONS === 'true',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--cwd') {
      if (i + 1 >= argv.length) return { error: 'missing value for --cwd' }
      opts.cwd = resolve(argv[++i])
    } else if (a === '--manifest') {
      if (i + 1 >= argv.length) return { error: 'missing value for --manifest' }
      opts.manifest = argv[++i]
    } else if (a === '--override-full') {
      opts.overrideFull = true
    } else if (a === '--workflows-only') {
      opts.workflowsOnly = true
    } else if (a === '--gha-annotations') {
      opts.ghaAnnotations = true
    } else {
      return { error: `unknown argument: ${a}` }
    }
  }
  return opts
}

function toPosix(p) {
  return p.replace(/\\/gu, '/')
}

function isSafeRepoRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false
  if (p.startsWith('/') || /^[A-Za-z]:/u.test(p) || p.includes('\\')) return false
  if (/[*?[\]{}]/u.test(p)) return false
  const parts = p.split('/')
  if (parts.some(seg => seg === '' || seg === '.' || seg === '..')) return false
  return true
}

function readTextCapped(absPath) {
  const st = statSync(absPath, { throwIfNoEntry: false })
  if (!st || !st.isFile() || st.size > MAX_FILE_BYTES) return null
  return readFileSync(absPath, 'utf8')
}

function stripComments(text, ext) {
  if (ext === '.sh' || ext === '.py') {
    return text.replace(/(^|[ \t])#[^\n]*/gmu, '$1')
  }
  // JS/TS/Go/Rust: remove block comments and // line comments outside string literals
  return text.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu,
    (m, str) => (str ? str : ''),
  )
}

function walkRepo(cwd) {
  const files = []
  let walked = 0
  const stack = ['']
  while (stack.length > 0 && walked < MAX_WALK_ENTRIES) {
    const relDir = stack.pop()
    const absDir = relDir ? resolve(cwd, relDir) : cwd
    let entries
    try { entries = readdirSync(absDir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (++walked >= MAX_WALK_ENTRIES) break
      const name = ent.name
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(name) || name.startsWith('_work')) continue
        stack.push(relDir ? `${relDir}/${name}` : name)
      } else if (ent.isFile()) {
        files.push(relDir ? `${relDir}/${name}` : name)
      }
    }
  }
  return files
}

function parseWorkflowJobs(yamlText) {
  const lines = yamlText.replace(/\r\n/gu, '\n').split('\n')
  const jobs = []
  let inJobs = false
  let jobsIndent = -1
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const stripped = raw.replace(/\s+#.*$/u, '')
    if (!stripped.trim()) continue
    const indent = raw.search(/\S/u)
    if (!inJobs) {
      if (/^jobs\s*:/u.test(stripped)) { inJobs = true; jobsIndent = indent }
      continue
    }
    if (indent <= jobsIndent) { inJobs = false; cur = null; continue }
    const jobMatch = /^(\s+)([A-Za-z0-9_-]+)\s*:\s*$/u.exec(stripped)
    if (jobMatch && (!cur || indent === cur.indent)) {
      cur = { name: jobMatch[2], indent, lines: [stripped] }
      jobs.push(cur)
    } else if (cur && indent > cur.indent) {
      cur.lines.push(stripped)
    }
  }
  return jobs.map(j => ({ name: j.name, text: j.lines.join('\n') }))
}

function scanWorkflows(cwd, manifestObj, manifestRel) {
  const violations = []
  const wfDir = resolve(cwd, '.github/workflows')
  if (!existsSync(wfDir)) return violations
  let wfNames
  try { wfNames = readdirSync(wfDir).filter(f => /\.ya?ml$/u.test(f)).sort() } catch { return violations }

  const allowedMap = new Map()
  if (Array.isArray(manifestObj?.allowedWorkflows)) {
    for (const entry of manifestObj.allowedWorkflows) {
      if (entry && typeof entry.file === 'string') allowedMap.set(toPosix(entry.file), entry)
    }
  }

  let hasMacosJob = false
  let hasGatedMacosJob = false
  let workflowRefsManifest = false

  for (const name of wfNames) {
    const rel = `.github/workflows/${name}`
    const text = readTextCapped(resolve(cwd, rel))
    if (!text) continue
    if (text.includes(manifestRel) || text.includes('.testgate-mac.json') || text.includes('PRODUCT_CI_MAC_SCOPE_JSON')) {
      workflowRefsManifest = true
    }

    // Check unconditional --override-full anywhere in workflow
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('--override-full')) {
        const windowText = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 3)).join('\n')
        const guarded = /workflow_dispatch/u.test(windowText) && /macos_full/u.test(windowText)
        if (!guarded) {
          violations.push({
            code: 'UNCONDITIONAL_OVERRIDE_FULL',
            file: rel,
            detail: `--override-full appears in ${rel} without gating on github.event_name == 'workflow_dispatch' and inputs.macos_full.`,
            fix: `Gate --override-full behind workflow_dispatch && inputs.macos_full == true in ${rel}.`,
          })
        }
      }
    }

    const jobs = parseWorkflowJobs(text)
    const classifyJob = jobs.find(j => j.name === 'classify')
    const classifyCallsCheck = Boolean(classifyJob && /check-mac-scope/u.test(classifyJob.text))

    for (const job of jobs) {
      if (!/macos-native/u.test(job.text)) continue
      const runsOnMac = /runs-on\s*:[^\n]*macos-native/u.test(job.text)
      if (!runsOnMac) continue
      hasMacosJob = true
      if (allowedMap.has(rel)) {
        hasGatedMacosJob = true
        continue
      }
      const needsLine = /needs\s*:\s*([^\n]+(?:\n\s+-\s+[^\n]+)*)/u.exec(job.text)?.[1] ?? ''
      const needsClassify = /\bclassify\b/u.test(needsLine)
      const needsLinux = /\blinux\b/u.test(needsLine)
      if (!needsClassify || !needsLinux || !classifyCallsCheck) {
        violations.push({
          code: 'UNGATED_MACOS_WORKFLOW',
          file: rel,
          detail: `Job "${job.name}" in ${rel} targets macos-native without being gated by classify (check-mac-scope) + linux, and ${rel} is not declared in allowedWorkflows.`,
          fix: `Wire job "${job.name}" with needs: [classify, linux] and invoke testgate check-mac-scope in classify, or declare ${rel} in .testgate-mac.json allowedWorkflows (macos-build / ios-app only).`,
        })
      } else {
        hasGatedMacosJob = true
      }
    }
  }

  // F1: Binding check for narrowed / macos-build repos when workflows exist
  if ((manifestObj?.mode === 'narrowed' || manifestObj?.mode === 'macos-build') && hasMacosJob && !workflowRefsManifest) {
    // Also allow repo runner scripts/Makefile to read .testgate-mac.json directly
    let scriptRefsManifest = false
    for (const candidate of ['Makefile', 'scripts']) {
      const abs = resolve(cwd, candidate)
      const st = statSync(abs, { throwIfNoEntry: false })
      if (!st) continue
      if (st.isFile()) {
        const t = readTextCapped(abs)
        if (t && (t.includes('.testgate-mac.json') || t.includes('PRODUCT_CI_MAC_SCOPE_JSON'))) scriptRefsManifest = true
      } else if (st.isDirectory()) {
        for (const f of readdirSync(abs)) {
          const t = readTextCapped(resolve(abs, f))
          if (t && (t.includes('.testgate-mac.json') || t.includes('PRODUCT_CI_MAC_SCOPE_JSON'))) {
            scriptRefsManifest = true
            break
          }
        }
      }
    }
    if (!scriptRefsManifest) {
      violations.push({
        code: 'MAC_WORKFLOW_UNBOUND',
        file: manifestRel,
        detail: `Neither .github/workflows/*.yml nor scripts/Makefile references ${manifestRel} or PRODUCT_CI_MAC_SCOPE_JSON (risk of split-brain drift).`,
        fix: `Read ${manifestRel} (or PRODUCT_CI_MAC_SCOPE_JSON) directly in your macOS CI runner script as the single source of truth.`,
      })
    }
  }

  void hasGatedMacosJob
  return violations
}

function checkIosAppMarkers(cwd, repoFiles) {
  for (const rel of repoFiles) {
    const firstSeg = rel.split('/')[0]
    if (IOS_EXCLUDED_DIRS.has(firstSeg)) continue
    const parts = rel.split('/')
    if (parts.some(p => IOS_EXCLUDED_DIRS.has(p))) continue
    if (/\.xcodeproj\/project\.pbxproj$/u.test(rel)) return true
    if (rel === 'Package.swift' || /^[^/]+\/Package\.swift$/u.test(rel)) return true
    if (rel === 'project.yml' || /^[^/]+\/project\.yml$/u.test(rel)) {
      const txt = readTextCapped(resolve(cwd, rel))
      if (txt && (/bundleIdPrefix\s*:/u.test(txt) || /platform\s*:\s*(?:iOS|macOS|tvOS|watchOS)\b/u.test(txt))) {
        return true
      }
    }
  }
  return false
}

function loadPackageResolvers(cwd) {
  const pkgPath = resolve(cwd, 'package.json')
  const txt = readTextCapped(pkgPath)
  const subpaths = {}
  const workspaces = new Map()
  if (!txt) return { subpaths, workspaces }
  let pkg
  try { pkg = JSON.parse(txt) } catch { return { subpaths, workspaces } }
  if (pkg.imports && typeof pkg.imports === 'object') {
    for (const [k, v] of Object.entries(pkg.imports)) {
      if (typeof v === 'string') subpaths[k] = v
      else if (v && typeof v === 'object' && typeof (v.default ?? v.node ?? v.import) === 'string') {
        subpaths[k] = v.default ?? v.node ?? v.import
      }
    }
  }
  const wsGlobs = Array.isArray(pkg.workspaces) ? pkg.workspaces : (Array.isArray(pkg.workspaces?.packages) ? pkg.workspaces.packages : [])
  for (const g of wsGlobs) {
    const base = String(g).replace(/\/\*+$/u, '')
    const absBase = resolve(cwd, base)
    const st = statSync(absBase, { throwIfNoEntry: false })
    if (!st || !st.isDirectory()) continue
    for (const dir of readdirSync(absBase)) {
      const pTxt = readTextCapped(resolve(absBase, dir, 'package.json'))
      if (!pTxt) continue
      try {
        const sub = JSON.parse(pTxt)
        if (sub.name) workspaces.set(sub.name, toPosix(relative(cwd, resolve(absBase, dir))))
      } catch { /* ignore */ }
    }
  }
  return { subpaths, workspaces }
}

function resolveFileCandidate(cwd, relNoLeading) {
  const clean = toPosix(relNoLeading).replace(/^\.\//u, '')
  const candidates = [clean]
  if (/\.m?js$/u.test(clean)) {
    const stem = clean.replace(/\.m?js$/u, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.mjs`, `${stem}.js`)
    if (clean.startsWith('dist/')) {
      const srcStem = stem.replace(/^dist\//u, 'src/')
      candidates.push(`${srcStem}.ts`, `${srcStem}.tsx`, `${srcStem}.mts`, `${srcStem}.mjs`, `${srcStem}.js`)
    }
  } else if (!extname(clean)) {
    for (const ext of ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '/index.ts', '/index.mjs', '/index.js']) {
      candidates.push(`${clean}${ext}`)
    }
  }
  for (const c of candidates) {
    if (!isSafeRepoRelativePath(c)) continue
    const st = statSync(resolve(cwd, c), { throwIfNoEntry: false })
    if (st && st.isFile()) return c
  }
  return null
}

function extractLocalRefs(text, relFile, cwd, resolvers) {
  const ext = extname(relFile)
  const refs = new Set()
  const dir = posix.dirname(relFile)
  const addRel = (spec) => {
    if (!spec || typeof spec !== 'string') return
    if (spec.startsWith('#')) {
      const mapped = resolvers.subpaths[spec]
      if (mapped) {
        const r = resolveFileCandidate(cwd, mapped)
        if (r) refs.add(r)
      }
      return
    }
    if (spec.startsWith('.')) {
      const joined = posix.normalize(dir === '.' ? spec : `${dir}/${spec}`)
      const r = resolveFileCandidate(cwd, joined)
      if (r) refs.add(r)
      return
    }
    for (const [wsName, wsDir] of resolvers.workspaces.entries()) {
      if (spec === wsName || spec.startsWith(`${wsName}/`)) {
        const tail = spec === wsName ? 'src/index' : spec.slice(wsName.length + 1)
        const r = resolveFileCandidate(cwd, `${wsDir}/${tail}`) ?? resolveFileCandidate(cwd, `${wsDir}/src/${tail}`)
        if (r) refs.add(r)
      }
    }
  }

  if (ext === '.sh') {
    for (const m of text.matchAll(/(?:^|[;\n])\s*(?:source|\.)\s+["']?([^\s"'#;]+)["']?/gu)) {
      const raw = m[1].replace(/^\$\{?(?:ROOT|REPO_ROOT|SCRIPT_DIR|DIR)\}?\//u, '')
      const r = resolveFileCandidate(cwd, raw) ?? resolveFileCandidate(cwd, posix.normalize(dir === '.' ? raw : `${dir}/${raw}`))
      if (r) refs.add(r)
    }
    return [...refs]
  }

  // Static ES imports / exports, CommonJS require, dynamic import('...'), and new URL('...', import.meta.url) (N1)
  const patterns = [
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/gu,
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) addRel(m[1])
  }
  return [...refs]
}

function hasOsSurfaceSignal(strippedText, relFile) {
  const ext = extname(relFile)
  if (ext === '.sh') return SHELL_OS_SIGNAL_RE.test(strippedText)
  return CODE_OS_SIGNAL_RE.test(strippedText)
}

function testHasOsSurface(cwd, testRel, resolvers, deadlineMs) {
  const visited = new Set([testRel])
  const queue = [{ file: testRel, depth: 0 }]
  while (queue.length > 0) {
    if (Date.now() > deadlineMs) return { ok: true, budgetExceeded: true, visitedCount: visited.size }
    const { file, depth } = queue.shift()
    const raw = readTextCapped(resolve(cwd, file))
    if (raw === null) continue
    const stripped = stripComments(raw, extname(file))
    if (hasOsSurfaceSignal(stripped, file)) return { ok: true, budgetExceeded: false, visitedCount: visited.size }
    if (depth >= MAX_REACH_DEPTH) continue
    const refs = extractLocalRefs(stripped, file, cwd, resolvers)
    for (const ref of refs) {
      if (visited.has(ref) || visited.size >= MAX_VISITED_PER_TEST) continue
      if (HELPER_EXCLUDE_RE.test(ref)) continue
      visited.add(ref)
      queue.push({ file: ref, depth: depth + 1 })
    }
  }
  return { ok: false, budgetExceeded: false, visitedCount: visited.size }
}

export function checkMacScope({
  cwd = process.cwd(),
  manifest = '.testgate-mac.json',
  overrideFull = false,
  workflowsOnly = false,
  budgetMs = DEFAULT_BUDGET_MS,
} = {}) {
  const manifestRel = toPosix(manifest)
  const manifestAbs = resolve(cwd, manifestRel)
  const violations = []
  const warnings = []

  // 1. Manifest presence & schema
  const rawManifest = readTextCapped(manifestAbs)
  if (rawManifest === null) {
    violations.push({
      code: 'MANIFEST_MISSING',
      file: manifestRel,
      detail: `Manifest ${manifestRel} not found.`,
      fix: `Create ${manifestRel} with {"version": 1, "mode": "narrowed"|"ios-app"|"macos-build"|"none", ...}.`,
    })
    return { ok: false, mode: null, tests: [], totalRepoTests: 0, reason: 'violations_found', violations, warnings }
  }

  let parsed
  try { parsed = JSON.parse(rawManifest) } catch (err) {
    violations.push({
      code: 'MANIFEST_INVALID',
      file: manifestRel,
      detail: `Invalid JSON in ${manifestRel}: ${err.message}`,
      fix: `Fix JSON syntax in ${manifestRel}.`,
    })
    return { ok: false, mode: null, tests: [], totalRepoTests: 0, reason: 'violations_found', violations, warnings }
  }

  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !VALID_MODES.has(parsed.mode)) {
    violations.push({
      code: 'MANIFEST_INVALID',
      file: manifestRel,
      detail: `${manifestRel} must have integer version: 1 and mode in [narrowed, ios-app, macos-build, none].`,
      fix: `Set "version": 1 and a valid "mode" in ${manifestRel}.`,
    })
    return { ok: false, mode: parsed?.mode ?? null, tests: [], totalRepoTests: 0, reason: 'violations_found', violations, warnings }
  }

  const mode = parsed.mode

  // 2. mode == "none" evaluated BEFORE --override-full (F7)
  if (mode === 'none') {
    violations.push({
      code: 'MACOS_NOT_APPLICABLE',
      file: manifestRel,
      detail: `Repository declares mode: "none" (no macOS runtime target) but macos-native CI was requested.`,
      fix: `Remove macos-native from .github/workflows/*.yml matrix so this repository runs on Linux/Windows only.`,
    })
    return { ok: false, mode, tests: [], totalRepoTests: 0, reason: 'violations_found', violations, warnings }
  }

  // 3. Workflow & binding scan (F1 + F2)
  violations.push(...scanWorkflows(cwd, parsed, manifestRel))
  if (workflowsOnly) {
    return {
      ok: violations.length === 0,
      mode,
      tests: Array.isArray(parsed.tests) ? parsed.tests : [],
      totalRepoTests: 0,
      reason: violations.length === 0 ? 'workflows_ok' : 'violations_found',
      violations,
      warnings,
    }
  }

  // 4. Explicit --override-full short-circuit (after manifest, none-guard, and workflow checks)
  if (overrideFull) {
    return {
      ok: violations.length === 0,
      mode: violations.length === 0 ? 'override-full' : mode,
      tests: [],
      totalRepoTests: 0,
      reason: violations.length === 0 ? 'explicit_workflow_dispatch_override' : 'violations_found',
      violations,
      warnings,
    }
  }

  const repoFiles = walkRepo(cwd)
  const totalRepoTests = repoFiles.filter(f => TEST_FILE_RE.test(f)).length

  // 5. ios-app marker proof (F6)
  if (mode === 'ios-app') {
    if (Array.isArray(parsed.tests) && parsed.tests.length > 0) {
      violations.push({
        code: 'MANIFEST_INVALID',
        file: manifestRel,
        detail: `mode "ios-app" must not declare a "tests" array.`,
        fix: `Remove "tests" from ${manifestRel} when mode is "ios-app".`,
      })
    }
    if (!checkIosAppMarkers(cwd, repoFiles)) {
      violations.push({
        code: 'IOS_APP_MARKER_MISSING',
        file: manifestRel,
        detail: `mode "ios-app" requires an Xcode/Swift project marker (*.xcodeproj/project.pbxproj, Package.swift, or XcodeGen project.yml outside test/fixtures/vendor).`,
        fix: `Use mode "narrowed" for non-iOS repositories, or add the missing Apple project marker.`,
      })
    }
    return {
      ok: violations.length === 0,
      mode,
      tests: [],
      totalRepoTests,
      reason: violations.length === 0 ? 'ios_app_verified' : 'violations_found',
      violations,
      warnings,
    }
  }

  // 6. Path hygiene for narrowed (tests) / macos-build (optional smokeTests)
  const listField = mode === 'narrowed' ? 'tests' : 'smokeTests'
  const rawList = parsed[listField]
  if (mode === 'narrowed') {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      violations.push({
        code: 'EMPTY_TEST_LIST',
        file: manifestRel,
        detail: `mode "narrowed" requires a non-empty "tests" array.`,
        fix: `Add concrete macOS-specific test file paths to "tests" in ${manifestRel}.`,
      })
      return { ok: false, mode, tests: [], totalRepoTests, reason: 'violations_found', violations, warnings }
    }
  } else if (rawList !== undefined && !Array.isArray(rawList)) {
    violations.push({
      code: 'MANIFEST_INVALID',
      file: manifestRel,
      detail: `"smokeTests" in ${manifestRel} must be an array when provided.`,
      fix: `Provide an array of <= 5 concrete test file paths or omit "smokeTests".`,
    })
    return { ok: false, mode, tests: [], totalRepoTests, reason: 'violations_found', violations, warnings }
  }

  const list = Array.isArray(rawList) ? rawList : []
  const seen = new Set()
  const validFiles = []
  for (const entry of list) {
    if (!isSafeRepoRelativePath(entry)) {
      violations.push({
        code: 'INVALID_TEST_PATH',
        file: String(entry),
        detail: `Invalid test path "${entry}" (must be concrete repo-relative POSIX path without globs or "..").`,
        fix: `Replace "${entry}" with a concrete repo-relative file path in ${manifestRel}.`,
      })
      continue
    }
    if (seen.has(entry)) {
      violations.push({
        code: 'DUPLICATE_TEST_ENTRY',
        file: entry,
        detail: `Duplicate entry "${entry}" in ${manifestRel}.`,
        fix: `Remove the duplicate entry for "${entry}" from ${manifestRel}.`,
      })
      continue
    }
    seen.add(entry)
    const st = statSync(resolve(cwd, entry), { throwIfNoEntry: false })
    if (!st || !st.isFile()) {
      violations.push({
        code: 'TEST_FILE_NOT_FOUND',
        file: entry,
        detail: `Listed test file "${entry}" does not exist.`,
        fix: `Fix the path or remove "${entry}" from ${manifestRel}.`,
      })
      continue
    }
    validFiles.push(entry)
  }

  // 7. Anti-full-suite scaled cap (F4 + N1)
  if (mode === 'macos-build') {
    if (list.length > 5) {
      violations.push({
        code: 'MAC_SCOPE_TOO_BROAD',
        file: manifestRel,
        detail: `mode "macos-build" lists ${list.length} smokeTests (max 5).`,
        fix: `Keep at most 5 smoke tests in "smokeTests" in ${manifestRel}.`,
      })
    }
  } else if (mode === 'narrowed' && totalRepoTests > 0) {
    if (totalRepoTests > 10) {
      const maxFiles = Math.min(45, Math.max(30, Math.ceil(totalRepoTests * 0.05)))
      const ratio = list.length / totalRepoTests
      if (list.length > maxFiles || ratio > 0.30) {
        violations.push({
          code: 'MAC_SCOPE_TOO_BROAD',
          file: manifestRel,
          detail: `${list.length} macOS tests (${(ratio * 100).toFixed(1)}% of ${totalRepoTests} repo tests) exceeds limit (<= ${maxFiles} files and <= 30%).`,
          fix: `Narrow ${manifestRel} "tests" to darwin/OS-specific tests only (<= ${maxFiles} files and <= 30%, target ~1-2 min).`,
        })
      }
    } else if (totalRepoTests >= 2 && list.length >= totalRepoTests) {
      violations.push({
        code: 'MAC_SCOPE_FULL_SUITE',
        file: manifestRel,
        detail: `${list.length}/${totalRepoTests} tests listed — macos-native must not repeat the entire repo test suite.`,
        fix: `Remove OS-independent tests from ${manifestRel} so Linux verifies them and macos-native runs darwin-specific tests only.`,
      })
    }
  }

  // 8. Scoped static reachability OS-surface proof (F4 + N1)
  const resolvers = loadPackageResolvers(cwd)
  const deadlineMs = Date.now() + budgetMs
  for (const file of validFiles) {
    const r = testHasOsSurface(cwd, file, resolvers, deadlineMs)
    if (r.budgetExceeded) {
      warnings.push({
        code: 'REACHABILITY_BUDGET_EXCEEDED',
        file,
        detail: `Reachability budget (${budgetMs} ms) expired before finishing ${file}; allowing file without blocking on unknown state.`,
      })
      continue
    }
    if (!r.ok) {
      violations.push({
        code: 'NO_OS_SURFACE',
        file,
        detail: `Zero OS/darwin-surface signals found across ${file} and ${Math.max(0, r.visitedCount - 1)} statically imported local modules (depth <= ${MAX_REACH_DEPTH}).`,
        fix: `Remove ${file} from ${manifestRel} (it is already verified on Linux), or split the darwin-specific assertion into a dedicated test.`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    mode,
    tests: validFiles,
    totalRepoTests,
    reason: violations.length === 0 ? 'mac_scope_verified' : 'violations_found',
    violations,
    warnings,
  }
}

export function formatRejection(result, { ghaAnnotations = false, manifest = '.testgate-mac.json' } = {}) {
  const lines = []
  if (ghaAnnotations) {
    for (const v of result.violations) {
      lines.push(`::error file=${v.file || manifest}::[testgate check-mac-scope] ${v.code}: ${v.detail}`)
    }
  }
  lines.push('')
  lines.push('[testgate check-mac-scope] REJECTED (macos-native intake gate)')
  lines.push('Why: MacBook Air (macos-native) is a single-slot shared runner. OS-independent tests run on Linux; macos-native must run only darwin/OS-specific tests.')
  lines.push('')
  lines.push('Violations:')
  result.violations.forEach((v, idx) => {
    lines.push(`  ${idx + 1}. ${v.code} — ${v.file}`)
    lines.push(`     Detail: ${v.detail}`)
    lines.push(`     Fix: ${v.fix}`)
  })
  lines.push('')
  lines.push('How to fix:')
  lines.push(`  1. Update ${manifest} (remove pure-logic tests, keep only darwin/OS-specific tests; or set mode to "ios-app" / "macos-build" / "none" if applicable).`)
  lines.push('  2. Push your commit — classify re-runs in <=5s before Linux or Mac starts.')
  lines.push('  3. Need a one-time full macOS run? Trigger workflow_dispatch with macos_full=true.')
  lines.push(`Reference: ${DOC_REF}`)
  return lines.join('\n') + '\n'
}
