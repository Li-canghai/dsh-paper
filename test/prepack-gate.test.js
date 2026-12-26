import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const prepackPath = fileURLToPath(new URL('../scripts/prepack.mjs', import.meta.url))

test('CR-14 shouldSkipAsSandboxError 纯函数：断言失败不跳过、真 EPERM 才跳过、allowSubprocessTests 恒不跳过', { timeout: 20000 }, async () => {
  const { shouldSkipAsSandboxError } = await import('../scripts/prepack.mjs')
  assert.equal(typeof shouldSkipAsSandboxError, 'function')
  assert.equal(shouldSkipAsSandboxError({
    status: 1,
    output: 'not ok 1 - fails\n  name: AssertionError\n# stderr: spawn uvx EPERM\n',
  }), false, '含 AssertionError 日志同时有 spawn EPERM 不得洗成环境跳过')
  assert.equal(shouldSkipAsSandboxError({ status: 1, output: 'ERR_ASSERTION: expected true\nspawnSync node EPERM' }), false)
  assert.equal(shouldSkipAsSandboxError({ status: 1, errorCode: 'EPERM', output: '' }), true, 'spawn 本身 EPERM 未拉起测试进程可跳过')
  assert.equal(shouldSkipAsSandboxError({ status: 1, output: 'Error: spawn uvx EPERM\n' }), true, '日志仅有 spawn EPERM 且无断言特征可跳过')
  assert.equal(shouldSkipAsSandboxError({ status: 1, output: 'Error: spawnSync python EPERM' }), true)
  assert.equal(shouldSkipAsSandboxError({ status: 1, errorCode: 'EPERM', allowSubprocessTests: true }), false)
  assert.equal(shouldSkipAsSandboxError({ status: 1, output: 'spawn uvx EPERM', allowSubprocessTests: true }), false)
  assert.equal(shouldSkipAsSandboxError({ status: 0, errorCode: 'EPERM', output: 'spawn EPERM' }), false)
})

test('CR-14 prepack.mjs main 守卫与闸门对齐：import 不执行打包/测试主流程，静态闸门与 pid 日志名齐全', { timeout: 20000 }, async () => {
  const rootUrl = new URL('../', import.meta.url)
  const rootPath = fileURLToPath(rootUrl)
  const beforeLogs = readdirSync(rootPath).filter(n => n.startsWith('.prepack-test'))
  await import('../scripts/prepack.mjs')
  const afterLogs = readdirSync(rootPath).filter(n => n.startsWith('.prepack-test'))
  assert.deepEqual(afterLogs, beforeLogs, 'import prepack.mjs 未创建任何测试日志（主流程未运行）')
  const src = readFileSync(prepackPath, 'utf8')
  assert.ok(src.includes("'scripts/sync-paper-sheets.mjs', '--check'"), '包含 paper-sheets --check 闸门')
  assert.ok(src.includes("'scripts/check-doc-refs.mjs'"), '包含 check-doc-refs 闸门')
  assert.ok(src.includes("'scripts/smoke.mjs'"), '包含 smoke.mjs 闸门')
  assert.ok(src.includes('.prepack-test.${process.pid}.log'), '日志名带 process.pid')
  assert.ok(src.includes('shouldSkipAsSandboxError'), '主流程使用纯函数判据')
})
