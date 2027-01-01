import { readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createTapFailureCollector, formatTapFailureSummary } from './tap-failures.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const model = spawnSync(process.execPath, ['scripts/sync-library-model.mjs', '--check'], { cwd: root, stdio: 'inherit' })
if (model.status !== 0) process.exit(model.status ?? 1)
// 纸样表与 library model 同一套做法：模块是纯表 + 纯函数，正文嵌进 client.js 由脚本生成。
const sheets = spawnSync(process.execPath, ['scripts/sync-paper-sheets.mjs', '--check'], { cwd: root, stdio: 'inherit' })
if (sheets.status !== 0) process.exit(sheets.status ?? 1)
const parts = spawnSync(process.execPath, ['scripts/sync-client-parts.mjs', '--check'], { cwd: root, stdio: 'inherit' })
if (parts.status !== 0) process.exit(parts.status ?? 1)
const mirrored = spawnSync(process.execPath, ['scripts/check-mirrored-helpers.mjs', '--check'], { cwd: root, stdio: 'inherit' })
if (mirrored.status !== 0) process.exit(mirrored.status ?? 1)
// 代码注释里的 D<n> 必须指向 docs/DECISIONS.md 里现存的条目：四件套重建丢掉了一整代编号，
// 顺着注释查过去是空白的这类腐烂不会让任何测试变红（见脚本头注释）。
const docRefs = spawnSync(process.execPath, ['scripts/check-doc-refs.mjs'], { cwd: root, stdio: 'inherit' })
if (docRefs.status !== 0) process.exit(docRefs.status ?? 1)
const lib = join(root, 'lib')
for (const entry of readdirSync(lib).filter(name => name.endsWith('.js')).sort()) {
  const result = spawnSync(process.execPath, ['--check', join(lib, entry)], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
// 注册面冒烟不进 `node --test` 的用例集（CI 里是独立的一步），本地闸门不带上它就会
// 出现「本地全绿、CI 红在用例集之外」—— dsh-paper 设置页改三分区那次就是这么漏的：
// 用例集里的 settings-card 断言都改了，scripts/smoke.mjs 里的旧断言与坏掉的 React 替身
// 却没人跑到。它只读 lib、几秒钟，放在全量测试之前先失败。
const smoke = spawnSync(process.execPath, ['scripts/smoke.mjs'], { cwd: root, stdio: 'inherit' })
if (smoke.status !== 0) process.exit(smoke.status ?? 1)
const testFiles = readdirSync(join(root, 'test')).filter(name => name.endsWith('.test.js')).sort().map(name => join('test', name))
// 🔴 并发钉成 4，与 CI 的 runner 同档。默认并发是**本机核数**：这台 24 核机器会同时跑 24 个
// 测试进程，于是「解析在 10 秒内完成」这类带时间预算的用例在排队里饿死（实测 mirror-route
// 与 publication-metadata 偶发红），而 CI 只有 4 核、从来复现不了。钉住它，本地闸门与 CI
// 就是同一档负载；用例里的时间预算不用为此放宽。
if (process.env.DSH_PAPER_TEST_SUMMARY !== '1') {
  const tests = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...testFiles], { cwd: root, stdio: 'inherit' })
  process.exit(tests.status ?? 1)
}
// CI collects every not-ok test number so it can be repeated at the very end.
// Keep the live TAP on inherited stdout: relaying it through another Node process
// can stall on Windows CI. A second built-in reporter writes the same TAP to a
// private file; only that file is parsed after the run exits. The per-test limit
// makes an unresponsive test fail by name instead of holding the job open.
const tapFile = join(tmpdir(), `dsh-paper-tap-${process.pid}-${randomUUID()}.tap`)
const tests = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-reporter-destination=stdout',
  '--test-reporter=tap', `--test-reporter-destination=${tapFile}`, '--test-timeout=300000', '--test-concurrency=4', ...testFiles],
  { cwd: root, stdio: 'inherit' })
if (tests.error) console.error('测试运行器无法启动：' + (tests.error.message ?? String(tests.error)))
let tap = null
try { tap = readFileSync(tapFile, 'utf8') } catch { /* The summary below reports the missing TAP. */ }
try { unlinkSync(tapFile) } catch { /* A missing private report needs no cleanup. */ }
const collector = createTapFailureCollector()
if (tap !== null) { collector.push(tap); collector.end() }
const failures = collector.failures()
if (failures.length > 0) process.stdout.write(formatTapFailureSummary(failures))
else if (tests.status !== 0) process.stdout.write('测试未通过，但日志中没有可汇总的 TAP not-ok 条目。\n')
process.exitCode = tests.status ?? 1
