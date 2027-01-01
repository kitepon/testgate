import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmp } from './tmp.mjs'
import { shouldSkipTimeoutWrap, wrapAntigravityTimeout } from '../lib/exec-timeout.mjs'

const BIN = fileURLToPath(new URL('../bin/testgate.mjs', import.meta.url))

test('wrapAntigravityTimeout is a no-op when BELLTEAM_BOT_ID is unset (Owner terminal safety)', () => {
  assert.equal(wrapAntigravityTimeout('git status', { env: {} }), null)
  assert.equal(wrapAntigravityTimeout('ssh macbook uptime', { env: { BELLTEAM_BOT_ID: '' } }), null)
})

test('wrapAntigravityTimeout wraps non-test commands on BELLTEAM_BOT_ID seats and respects TESTGATE_CMD_TIMEOUT_SEC', () => {
  const def = wrapAntigravityTimeout('ssh macbook uptime', { env: { BELLTEAM_BOT_ID: 'bot-1' }, binPath: '/tg/bin/testgate.mjs', platform: 'linux' })
  assert.equal(def, "node '/tg/bin/testgate.mjs' exec-timeout 180 -- 'ssh macbook uptime'")

  const customEnv = wrapAntigravityTimeout('make all', { env: { BELLTEAM_BOT_ID: 'bot-1', TESTGATE_CMD_TIMEOUT_SEC: '900' }, binPath: '/tg/bin/testgate.mjs', platform: 'linux' })
  assert.equal(customEnv, "node '/tg/bin/testgate.mjs' exec-timeout 900 -- 'make all'")

  const inline = wrapAntigravityTimeout('TESTGATE_CMD_TIMEOUT_SEC=600 make all', { env: { BELLTEAM_BOT_ID: 'bot-1' }, binPath: '/tg/bin/testgate.mjs', platform: 'linux' })
  assert.equal(inline, "node '/tg/bin/testgate.mjs' exec-timeout 600 -- 'TESTGATE_CMD_TIMEOUT_SEC=600 make all'")

  const win = wrapAntigravityTimeout('Get-ChildItem | Select-Object -First 1', { env: { BELLTEAM_BOT_ID: 'bot-1' }, binPath: 'C:\\tg\\bin\\testgate.mjs', platform: 'win32' })
  const expectedB64 = Buffer.from('Get-ChildItem | Select-Object -First 1', 'utf8').toString('base64')
  assert.equal(win, `node "C:\\tg\\bin\\testgate.mjs" exec-timeout 180 --b64 ${expectedB64}`)
})

test('shouldSkipTimeoutWrap excludes testgate, aiterm-wait, and leading timeout commands', () => {
  assert.equal(shouldSkipTimeoutWrap('node /srv/testgate/bin/testgate.mjs run -- npm test'), true)
  assert.equal(shouldSkipTimeoutWrap('testgate prune --cwd .'), true)
  assert.equal(shouldSkipTimeoutWrap('node /tg/bin/testgate.mjs exec-timeout 180 -- echo hi'), true)
  assert.equal(shouldSkipTimeoutWrap('aiterm-wait --session abc'), true)
  assert.equal(shouldSkipTimeoutWrap('timeout 30 ssh macbook uptime'), true)
  assert.equal(shouldSkipTimeoutWrap('FOO=1 /usr/bin/timeout 60 curl example.com'), true)
  assert.equal(shouldSkipTimeoutWrap('ssh macbook uptime'), false)
})

test('TESTGATE_FULL_LIMIT_SEC を指定した実行は、その手前で切らない', () => {
  const sec = (cmd, env = {}) => wrapAntigravityTimeout(cmd, { env: { BELLTEAM_BOT_ID: 'b', ...env }, binPath: '/tg', platform: 'linux' }).match(/exec-timeout (\d+)/)[1]
  assert.equal(sec('TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test'), '1530')
  assert.equal(sec('npm test', { TESTGATE_FULL_LIMIT_SEC: '600' }), '630')
  assert.equal(sec('npm test', { TESTGATE_FULL_LIMIT_SEC: '60' }), '180')
  assert.equal(sec('TESTGATE_FULL_LIMIT_SEC=1500 npm test', { TESTGATE_CMD_TIMEOUT_SEC: '900' }), '900')
})

test('hook antigravity wraps only when BELLTEAM_BOT_ID is set and preserves non-bot passthrough', () => {
  const input = JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'echo hello-agy' } } })

  // Unset BELLTEAM_BOT_ID (Owner terminal): no rewrite when RTK is absent
  const ownerRes = spawnSync(process.execPath, [BIN, 'hook', 'antigravity'], {
    input,
    encoding: 'utf8',
    env: { ...process.env, BELLTEAM_BOT_ID: '', RTK_BIN: '/nonexistent-rtk' },
  })
  assert.equal(ownerRes.status, 0)
  assert.equal(ownerRes.stdout.trim(), '')

  // Set BELLTEAM_BOT_ID (Bot seat): wraps with exec-timeout 180
  const botRes = spawnSync(process.execPath, [BIN, 'hook', 'antigravity'], {
    input,
    encoding: 'utf8',
    env: { ...process.env, BELLTEAM_BOT_ID: 'bot-test', RTK_BIN: '/nonexistent-rtk', TESTGATE_CMD_TIMEOUT_SEC: '' },
  })
  assert.equal(botRes.status, 0)
  const out = JSON.parse(botRes.stdout)
  assert.equal(out.decision, 'allow')
  assert.match(out.overwrite.CommandLine, /exec-timeout 180 (-- 'echo hello-agy'|--b64 )/)
})

test('exec-timeout passes fast commands through and kills hanging process group with exit 124', { skip: process.platform === 'win32' }, () => {
  const ok = spawnSync(process.execPath, [BIN, 'exec-timeout', '10', '--', '[[ 1 -eq 1 ]] && echo fast-ok'], { encoding: 'utf8' })
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout.trim(), 'fast-ok')

  const b64 = Buffer.from('echo b64-ok', 'utf8').toString('base64')
  const okB64 = spawnSync(process.execPath, [BIN, 'exec-timeout', '10', '--b64', b64], { encoding: 'utf8' })
  assert.equal(okB64.status, 0)
  assert.equal(okB64.stdout.trim(), 'b64-ok')

  const pidFile = join(tmp('tg-timeout-'), 'grandchild.pid')
  const hangCmd = `sleep 30 & echo $! > ${pidFile}; wait`
  const hung = spawnSync(process.execPath, [BIN, 'exec-timeout', '1', '--', hangCmd], { encoding: 'utf8', timeout: 10000 })
  assert.equal(hung.status, 124)
  assert.match(hung.stderr, /testgate: command timed out after 1s \(set TESTGATE_CMD_TIMEOUT_SEC=900 for long builds\)/)

  // Verify grandchild process was killed (not orphaned)
  const gcPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(gcPid) && gcPid > 0)
  let alive = true
  try { process.kill(gcPid, 0) } catch { alive = false }
  assert.equal(alive, false, `expected grandchild sleep pid ${gcPid} to be dead`)
})
