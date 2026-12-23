import assert from 'node:assert/strict'
import test from 'node:test'

import { probeRenderer } from '../lib/renderer-status.js'

// 探测**不许真的起 uvx**：这一层要能在没有 uv 的 CI 上稳定跑，所以 runProbe 全用替身。
// 「装没装」的分支是这里的主体 —— 换台电脑最常见的失败就是根本没有 uv。

/** 一个说「有 uv，版本是 X」的替身。 */
const okProbe = version => async launch => ({ ok: true, version, launch })

test('有 uvx 时报告可用，并把版本号带回来', async () => {
  const seen = []
  const status = await probeRenderer({
    platform: 'win32',
    runProbe: async launch => {
      seen.push(launch)
      return { ok: true, version: 'uvx 0.11.28 (ebf0f43d7 2026-07-07 x86_64-pc-windows-msvc)' }
    },
  })
  assert.equal(status.available, true)
  assert.equal(status.reason, '')
  assert.match(status.version, /uvx 0\.11\.28/)
  assert.equal(status.launcherIsUvx, true)
  assert.equal(seen.length, 1, '只探一次')
  assert.deepEqual(seen[0].command, 'uvx')
  // 探测子进程也走白名单环境，不继承整个宿主环境。
  assert.equal(seen[0].env.MINERU_API_TOKEN, undefined)
  assert.equal(typeof seen[0].env.PATH, 'string')
})

test('没装（ENOENT）：报告不可用、给出 winget 命令、并说明要重开桌面端', async () => {
  const status = await probeRenderer({
    platform: 'win32',
    runProbe: async () => ({ ok: false, missing: true, detail: 'spawn uvx ENOENT' }),
  })
  assert.equal(status.available, false)
  assert.match(status.reason, /找不到 uvx/)
  assert.equal(status.launcherIsUvx, true)
  // 安装命令必须是能直接粘贴执行的整条命令，不是占位符。
  const uv = status.hints.find(hint => hint.id === 'uv')
  assert.equal(uv.command, 'winget install --id=astral-sh.uv -e')
  assert.match(uv.note, /重开 DSH Desktop/)
  assert.match(status.fix, /装一次 uv/)
  // 没有 winget 的机器还有第二条路。
  assert.ok(status.hints.some(hint => hint.command.includes('pip install uv')))
})

test('装了但跑不起来：与「没装」分开报，并指向 mineruCommand 覆盖', async () => {
  const status = await probeRenderer({
    platform: 'win32',
    runProbe: async () => ({ ok: false, missing: false, detail: '创建进程失败: 拒绝访问' }),
  })
  assert.equal(status.available, false)
  assert.match(status.reason, /跑不起来/)
  assert.match(status.reason, /拒绝访问/)
  assert.match(status.fix, /mineruCommand/)
  // 这一档不能再劝人去装 —— 他已经装了。
  assert.doesNotMatch(status.fix, /装一次 uv/)
})

test('非 uvx 启动器：不探测，直接说明为什么不成立', async () => {
  let probed = 0
  const status = await probeRenderer({
    platform: 'win32',
    command: 'C:\\Windows\\python.exe',
    runProbe: async () => { probed += 1; return { ok: true, version: 'Python 3.12' } },
  })
  assert.equal(probed, 0, '不成立的启动器不必起子进程')
  assert.equal(status.available, false)
  assert.equal(status.launcherIsUvx, false)
  assert.match(status.reason, /不是 uvx/)
  assert.match(status.fix, /mineruCommand/)
})

test('macOS / Linux 给出各自平台的安装命令，不串台', async () => {
  const mac = await probeRenderer({ platform: 'darwin', runProbe: async () => ({ ok: false, missing: true }) })
  assert.ok(mac.hints.some(hint => hint.command.includes('brew install uv')))
  const linux = await probeRenderer({ platform: 'linux', runProbe: async () => ({ ok: false, missing: true }) })
  assert.ok(linux.hints.some(hint => hint.command.includes('astral.sh/uv')))
  // Windows 的 winget 命令不该出现在别的平台上。
  assert.equal(mac.hints.some(hint => hint.command.includes('winget')), false)
  assert.equal(linux.hints.some(hint => hint.command.includes('winget')), false)
})

test('探测本身抛错也降级成「不可用」，不让自检把设置卡打挂', async () => {
  // 🔴 自检是设置卡上的一块面板：它抛异常 = 整张卡渲染不出来。
  // 所以这里钉住「不抛、且如实报不可用」，而不是让它冒到调用方。
  const status = await probeRenderer({
    platform: 'win32',
    runProbe: async () => { throw new Error('boom') },
  })
  assert.equal(status.available, false)
  assert.match(status.reason, /探测失败/)
  assert.match(status.reason, /boom/)
  // 依然是完整的形状：卡片照着渲染，不必再判空。
  assert.deepEqual(Object.keys(status).sort(), ['available', 'command', 'fix', 'hints', 'launcherIsUvx', 'reason', 'version'])
})
