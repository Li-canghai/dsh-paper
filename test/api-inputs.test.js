import assert from 'node:assert/strict'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { tempRoot } from './helpers.mjs'

/** Host double that keeps the route table so malformed requests can be posted verbatim. */
function host(config) {
  const routes = new Map()
  const stackLogs = []
  apply({
    logger: { info() {}, warn() {}, error: m => stackLogs.push(String(m)) },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const post = (path, body, headers = { 'Content-Type': 'application/json' }) => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, { method: 'POST', headers, body }))
  return { post, stackLogs }
}

test('malformed request bodies are rejected as 4xx without a host-side stack trace', async t => {
  const root = tempRoot(t, 'dsh-paper-inputs-')
  const { post, stackLogs } = host({ runtimeDir: root, pickFolder: async () => '' })
  // JSON 数组 / 裸字符串 / null 过去会穿透到 body.sessionId 这类读取,抛 TypeError 变 500。
  for (const body of ['[]', 'null', '"a string"', '42', 'true']) {
    const response = await post('/scan', body)
    assert.equal(response.status, 400, body)
    assert.match((await response.json()).error, /JSON 对象/)
  }
  assert.deepEqual(stackLogs, [], '拒绝请求不能往宿主日志写错误栈')
  // 非法 JSON 与缺 content-type 各有明确语义。
  const broken = await post('/scan', '{sessionId')
  assert.equal(broken.status, 400)
  assert.match((await broken.json()).error, /JSON 请求体无效/)
  const noType = await post('/scan', '{}', {})
  assert.equal(noType.status, 415)
  const tooBig = await post('/add', JSON.stringify({ sessionId: 's', path: 'x'.repeat(2 * 1024 * 1024) }))
  assert.equal(tooBig.status, 413)
  assert.deepEqual(stackLogs, [])
})

test('the retired summary-cleanup setting is refused as an unknown key', async t => {
  const root = tempRoot(t, 'dsh-paper-cleanup-setting-')
  const { post, stackLogs } = host({ runtimeDir: root, pickFolder: async () => '' })
  // 论文总结清理策略已随功能整体退役:白名单里不再有它,写进来的请求一律按未知设置拒绝。
  for (const cleanup of [{ enabled: false, inactiveDays: 30 }, { enabled: true, inactiveDays: 1 }, null, 7, 'true']) {
    const response = await post('/settings', JSON.stringify({ summaryCleanup: cleanup }))
    assert.equal(response.status, 400, JSON.stringify(cleanup))
    assert.match((await response.json()).error, /包含未知设置/)
  }
  // 合法键照旧写进去;退役的键不会因为一次合法写入而回到状态里。
  const ok = await post('/settings', JSON.stringify({ outlineBudgetBytes: 8192 }))
  assert.equal(ok.status, 200)
  const settings = (await ok.json()).settings
  assert.equal(settings.outlineBudgetBytes, 8192)
  assert.equal('summaryCleanup' in settings, false)
  assert.deepEqual(stackLogs, [], '退役设置只是坏请求,不该往宿主日志写栈')
})