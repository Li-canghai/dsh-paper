import assert from 'node:assert/strict'
import test from 'node:test'

import { installDependency, installerIdsOf } from '../lib/install-dependency.js'

/**
 * 一键装依赖（D191）。这是插件里**唯一会替用户执行安装**的地方，所以风险集中在输入面：
 * 谁能决定跑什么命令。用例全部围绕这一条，而不是「失败时返回什么字段」。
 */

test('只认白名单里的预置命令：客户端传来一个别的 id，就什么都不跑', async () => {
  const ran = []
  const outcome = await installDependency({ id: '../../evil', platform: 'win32', runInstall: options => { ran.push(options); return { ok: true } } })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /没有这个依赖的安装方式/)
  assert.deepEqual(ran, [], '未命中的 id 不得触发任何进程')
})

test('命令由服务端决定，调用方只能选 id', async () => {
  for (const [platform, id, command] of [['win32', 'uv', 'winget'], ['darwin', 'uv', 'brew'], ['linux', 'uv', 'sh']]) {
    const ran = []
    await installDependency({ id, platform, runInstall: options => { ran.push(options); return { ok: true } } })
    assert.equal(ran.length, 1, platform + ' 应当跑一次')
    assert.equal(ran[0].command, command, platform + ' 的命令必须来自白名单')
    assert.ok(Array.isArray(ran[0].args) && ran[0].args.length > 0)
  }
})

test('win32 的第二个方案走 python -m pip，与 winget 是两条不同的命令', async () => {
  const ran = []
  await installDependency({ id: 'uv-pip', platform: 'win32', runInstall: options => { ran.push(options); return { ok: true } } })
  assert.equal(ran[0].command, 'python')
  assert.deepEqual(ran[0].args, ['-m', 'pip', 'install', 'uv'])
})

test('安装成功时 ok 为真，且不编一个 reason', async () => {
  const outcome = await installDependency({ id: 'uv', platform: 'win32', runInstall: () => ({ ok: true, output: 'Done' }) })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.reason, '')
  assert.equal(outcome.output, 'Done')
  // 命令回显带上参数，用户才看得出刚才装的是什么。
  assert.match(outcome.command, /winget install/)
})

test('安装失败必须带回命令的真实输出：只回一句「失败」等于让他再点一次', async () => {
  const outcome = await installDependency({
    id: 'uv',
    platform: 'win32',
    runInstall: () => ({ ok: false, output: 'winget: 找不到源', reason: 'winget: 找不到源' }),
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.output, 'winget: 找不到源')
  assert.equal(outcome.reason, 'winget: 找不到源')
})

test('启动命令本身失败（比如这台机器没有 winget）也要如实回', async () => {
  const outcome = await installDependency({ id: 'uv', platform: 'win32', runInstall: () => { throw new Error('spawn winget ENOENT') } })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /没能启动/)
})

test('每个平台至少给得出一个安装方式，界面才有按钮可画', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const ids = installerIdsOf(platform)
    assert.ok(ids.length > 0, platform + ' 至少要有一个方案')
    assert.ok(ids.every(entry => typeof entry.id === 'string' && entry.available === true))
  }
  // win32 有两个：winget 与 pip —— 企业机上 winget 常常被策略挡住。
  assert.deepEqual(installerIdsOf('win32').map(entry => entry.id), ['uv', 'uv-pip'])
})

test('CR-13 POST /install-dependency 走统一 bodyOf 与 adminWriteRoutes：415/413/400 拒绝，合法 body.id 原样传给 installDependency', { timeout: 20000 }, async t => {
  const { apply, API_BASE } = await import('../lib/index.js')
  const routes = new Map()
  const disposers = []
  const seenIds = []
  const { tempRoot } = await import('./helpers.mjs')
  const dir = tempRoot(t, 'dsh-paper-cr13-')
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined, on: () => () => {},
    effect: setup => disposers.push(setup()),
    inject(names, cb) {
      if (names.includes('connection')) cb({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) cb({ tools: { register() { return () => {} } } })
    },
  }, {
    runtimeDir: dir,
    installDependency: async ({ id }) => { seenIds.push(id); return { ok: true, id, command: 'winget install', output: '', reason: '' } },
    probeRenderer: async () => ({ available: true }),
  })
  t.after(async () => { for (const stop of disposers.reverse()) { try { await stop?.() } catch {} } })
  const postRaw = async (body, headers = {}) => {
    const res = await routes.get(API_BASE + '/install-dependency').fetch(new Request('http://127.0.0.1' + API_BASE + '/install-dependency', { method: 'POST', headers, body }))
    return { status: res.status, body: await res.json() }
  }
  assert.equal((await postRaw('{"id":"uv"}', {})).status, 415, '无 Content-Type 回 415')
  assert.equal((await postRaw('x'.repeat(2 * 1024 * 1024), { 'Content-Type': 'application/json' })).status, 413, '2MiB 回 413')
  assert.equal((await postRaw('{bad', { 'Content-Type': 'application/json' })).status, 400, '坏 JSON 回 400')
  assert.equal((await postRaw('[1]', { 'Content-Type': 'application/json' })).status, 400, '非对象 JSON 回 400')
  const ok = await postRaw('{"id":"uv"}', { 'Content-Type': 'application/json' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.status.available, true)
  assert.deepEqual(seenIds, ['uv'], 'installDependency 收到 body.id="uv" 而非空串')
})
