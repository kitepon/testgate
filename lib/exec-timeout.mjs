import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DEFAULT_TIMEOUT_SEC = 180
const SELF_BIN = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))

function parsePositiveSec(v) {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

/**
 * Strip leading POSIX env assignments (FOO=bar) and inspect the first command token.
 * Also extracts inline `TESTGATE_CMD_TIMEOUT_SEC=<N>` / `TESTGATE_FULL_LIMIT_SEC=<N>` if specified at command start.
 */
function inspectLeading(cmd) {
  let rest = cmd.trimStart()
  let inlineSec = null
  let fullSec = null
  const envRe = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"[^"]*"|[^\s]+)\s+/
  while (true) {
    const m = envRe.exec(rest)
    if (!m) break
    const value = () => parsePositiveSec(m[0].slice(m[1].length + 1).trim().replace(/^['"]|['"]$/g, ''))
    if (m[1] === 'TESTGATE_CMD_TIMEOUT_SEC') inlineSec = value()
    if (m[1] === 'TESTGATE_FULL_LIMIT_SEC') fullSec = value()
    rest = rest.slice(m[0].length)
  }
  return { rest, inlineSec, fullSec }
}

/**
 * Exclude commands that already manage their own timeout to prevent double-wrapping:
 * - `testgate` (`run` / `prune` / `exec-timeout`)
 * - `aiterm-wait`
 * - leading `timeout ` (or `/usr/bin/timeout `)
 */
export function shouldSkipTimeoutWrap(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return true
  const { rest } = inspectLeading(cmd)
  if (!rest) return true
  if (/^(?:\/[\w./-]*\/)?timeout(?:\s|$)/.test(rest)) return true
  if (/(?:^|\s|\/)aiterm-wait(?:\s|$)/.test(rest)) return true
  if (/(?:^|\s|\/)testgate(?:\.mjs)?\s+(?:run|prune|exec-timeout)(?:\s|$)/.test(rest)) return true
  return false
}

export function shellQuotePosix(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

/**
 * Wrap a non-test Antigravity command with `node <bin> exec-timeout <sec> -- <cmd>`
 * ONLY when `env.BELLTEAM_BOT_ID` is set (zero side effects on Owner interactive terminals).
 */
export function wrapAntigravityTimeout(cmd, { env = process.env, binPath = SELF_BIN, platform = process.platform } = {}) {
  if (!env?.BELLTEAM_BOT_ID) return null
  if (shouldSkipTimeoutWrap(cmd)) return null
  const { inlineSec, fullSec } = inspectLeading(cmd)
  // 全部流しの上限を指定した実行は、その手前で切らない（関所が自分の上限で止める分の余裕を 30 秒足す）
  const full = fullSec ?? parsePositiveSec(env.TESTGATE_FULL_LIMIT_SEC)
  const sec = inlineSec ?? parsePositiveSec(env.TESTGATE_CMD_TIMEOUT_SEC) ?? Math.max(DEFAULT_TIMEOUT_SEC, full ? full + 30 : 0)
  if (platform === 'win32') {
    const b64 = Buffer.from(String(cmd), 'utf8').toString('base64')
    return `node "${binPath}" exec-timeout ${sec} --b64 ${b64}`
  }
  return `node ${shellQuotePosix(binPath)} exec-timeout ${sec} -- ${shellQuotePosix(cmd)}`
}

function killProcessTree(child, platform) {
  if (!child?.pid) return
  if (platform === 'win32') {
    try { spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
    return
  }
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
  const hard = setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
  }, 5000)
  hard.unref()
}

export function execTimeout(sec, command, { cwd = process.cwd(), env = process.env, platform = process.platform } = {}) {
  const timeoutSec = parsePositiveSec(sec) ?? DEFAULT_TIMEOUT_SEC
  const argv = platform === 'win32'
    ? ['powershell.exe', '-NoProfile', '-Command', command]
    : [existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh', '-c', command]
  return new Promise(resolve => {
    let timedOut = false
    let settled = false
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: 'inherit',
      detached: platform !== 'win32',
    })
    const onSignal = sig => {
      if (!child.pid) return
      if (platform === 'win32') killProcessTree(child, platform)
      else { try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch {} } }
    }
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child, platform)
    }, timeoutSec * 1000)

    const finish = code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.off('SIGTERM', onSignal)
      process.off('SIGINT', onSignal)
      if (timedOut) {
        process.stderr.write(`testgate: command timed out after ${timeoutSec}s (set TESTGATE_CMD_TIMEOUT_SEC=900 for long builds)\n`)
        resolve(124)
      } else {
        resolve(code ?? 1)
      }
    }

    child.on('error', err => {
      process.stderr.write(`testgate: exec-timeout failed to start: ${err.message}\n`)
      finish(127)
    })
    child.on('close', (code, signal) => {
      finish(signal ? 128 : code)
    })
  })
}
