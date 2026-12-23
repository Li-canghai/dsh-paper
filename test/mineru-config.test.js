import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { MAX_MINERU_KEY_LENGTH, maskMineruKey, mineruKeyPath, readMineruKey, writeMineruKey } from '../lib/mineru-config.js'
import { tempRoot } from './helpers.mjs'

// 够长、可辨认的假 Key:任何一处把它原样吐出来,断言都能一眼看出是哪个字段。
const FULL_KEY = 'mineru-fake-key-0123456789abcdef'

/** Host double that keeps the route table, plus the runtime dir the plugin was given. */
function host(config) {
  const routes = new Map()
  const logs = []
  apply({
    logger: { info: m => logs.push(String(m)), warn: m => logs.push(String(m)), error: m => logs.push(String(m)) },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const call = (method, path, body) => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }))
  return { call, logs }
}

test('maskMineruKey keeps only the ends of a long key and nothing of a short one', () => {
  assert.equal(maskMineruKey(''), '', '空 Key 的打码值就是空串,页面据此显示"未配置"')
  // 12 是分界:再短一位就只给固定 8 个星号,不给前后缀。
  assert.equal(maskMineruKey('a'.repeat(11)), '********')
  assert.equal(maskMineruKey('a'.repeat(12)), 'aaaa********aaaa')
  assert.equal(maskMineruKey(FULL_KEY), 'mine********cdef')
  // 打码值长度固定,不随 Key 长度变化——否则星号个数本身就是长度信息。
  for (const key of ['a'.repeat(12), 'b'.repeat(64), 'c'.repeat(512)]) {
    assert.equal(maskMineruKey(key).length, 16, key.length)
    assert.ok(!maskMineruKey(key).includes(key), '打码值不得包含完整 Key')
  }
})

test('writeMineruKey lands a parseable schemaVersion 1 file, and an empty key clears it', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-file-')
  const file = mineruKeyPath(root)
  assert.equal(file, join(root, 'mineru.json'))
  assert.equal(await readMineruKey(file), '', '还没写过时读回空串')

  await writeMineruKey(file, FULL_KEY)
  const written = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(written, { schemaVersion: 1, key: FULL_KEY })
  assert.equal(await readMineruKey(file), FULL_KEY)

  await writeMineruKey(file, '')
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, key: '' })
  assert.equal(await readMineruKey(file), '')
})

test('two saves in the same millisecond do not collide on one temporary file', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-concurrent-')
  const file = mineruKeyPath(root)
  const results = await Promise.allSettled([writeMineruKey(file, 'a'.repeat(24)), writeMineruKey(file, 'b'.repeat(24))])
  assert.deepEqual(results.map(entry => entry.status), ['fulfilled', 'fulfilled'], '连点两下保存不该有一次因为临时文件撞名而失败')
  assert.equal(JSON.parse(await readFile(file, 'utf8')).key.length, 24)
})

test('readMineruKey treats a missing, broken, or non-object file as unconfigured', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-broken-')
  const file = mineruKeyPath(root)
  assert.equal(await readMineruKey(join(root, 'nested', 'missing.json')), '')
  // 用户手工编辑 / 同步工具写坏 / 被改成数组,都只是"未配置",不是异常。
  for (const body of ['{ not json', 'null', '[]', '"a string"', '{"key":42}']) {
    await writeFile(file, body)
    assert.equal(await readMineruKey(file), '', body)
  }
  await rm(file)
  assert.equal(await readMineruKey(file), '')
})

test('the mineru-key routes round-trip a key and only ever answer with the masked value', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-api-')
  const { call, logs } = host({ runtimeDir: root, pickFolder: async () => '' })
  const file = mineruKeyPath(root)

  // 没配过:未配置,不是 5xx。
  const empty = await call('GET', '/mineru-key')
  assert.equal(empty.status, 200)
  assert.deepEqual(await empty.json(), { configured: false, maskedKey: '' })

  const saved = await call('POST', '/mineru-key', { key: FULL_KEY })
  assert.equal(saved.status, 200)
  const savedBody = await saved.text()
  assert.ok(!savedBody.includes(FULL_KEY), 'POST 响应不得回显完整 Key')
  assert.deepEqual(JSON.parse(savedBody), { configured: true, maskedKey: 'mine********cdef' })

  // 明文只落在插件自己的文件里,并且能被独立读出来。
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, key: FULL_KEY })

  const read = await call('GET', '/mineru-key')
  const readBody = await read.text()
  assert.ok(!readBody.includes(FULL_KEY), 'GET 响应不得回显完整 Key')
  assert.deepEqual(JSON.parse(readBody), { configured: true, maskedKey: 'mine********cdef' })

  // 空串是清除。
  const cleared = await call('POST', '/mineru-key', { key: '' })
  assert.deepEqual(await cleared.json(), { configured: false, maskedKey: '' })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, key: '' })

  assert.deepEqual(logs.filter(line => line.includes(FULL_KEY)), [], '宿主日志不得出现完整 Key')
})

test('a deleted or corrupted mineru.json degrades to unconfigured instead of failing the route', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-degrade-')
  const { call } = host({ runtimeDir: root, pickFolder: async () => '' })
  const file = mineruKeyPath(root)
  await writeMineruKey(file, FULL_KEY)

  await rm(file)
  const missing = await call('GET', '/mineru-key')
  assert.equal(missing.status, 200, '文件被删掉不该变成 5xx')
  assert.deepEqual(await missing.json(), { configured: false, maskedKey: '' })

  await writeFile(file, '{ this is not json')
  const broken = await call('GET', '/mineru-key')
  assert.equal(broken.status, 200, '文件被写坏不该变成 5xx')
  assert.deepEqual(await broken.json(), { configured: false, maskedKey: '' })
})

test('/state reports MinerU as unconfigured when mineru.json is deleted or corrupted, and configured once a key is stored', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-state-')
  const { call } = host({ runtimeDir: root, pickFolder: async () => '' })
  const file = mineruKeyPath(root)
  const mineruOf = async () => {
    // host() 的路由表按精确路径索引,查询串要单独拼在 URL 上。
    const response = await call('GET', '/state')
    assert.equal(response.status, 200, 'mineru.json 的状态不该让 /state 变成 5xx')
    return (await response.json()).mineru
  }

  // 还没配过。
  assert.deepEqual(await mineruOf(), { configured: false, status: 'missing' })

  await writeMineruKey(file, FULL_KEY)
  assert.deepEqual(await mineruOf(), { configured: true, status: 'configured' })

  // 被删掉:回落未配置,仍不 5xx。
  await rm(file)
  assert.deepEqual(await mineruOf(), { configured: false, status: 'missing' })

  // 被写坏:同上。
  await writeFile(file, '{ this is not json')
  assert.deepEqual(await mineruOf(), { configured: false, status: 'missing' })

  // 顶层不是对象:同上。
  await writeFile(file, '[]')
  assert.deepEqual(await mineruOf(), { configured: false, status: 'missing' })
})

test('POST /mineru-key rejects a non-string or oversized key with 400 and writes nothing', async t => {
  const root = tempRoot(t, 'dsh-paper-mineru-inputs-')
  const { call, logs } = host({ runtimeDir: root, pickFolder: async () => '' })
  const file = mineruKeyPath(root)
  await writeMineruKey(file, FULL_KEY)

  for (const key of [null, 42, true, ['a'], { key: 'a' }]) {
    const response = await call('POST', '/mineru-key', { key })
    assert.equal(response.status, 400, JSON.stringify(key))
    assert.match((await response.json()).error, /key 必须是字符串/)
  }
  const missing = await call('POST', '/mineru-key', {})
  assert.equal(missing.status, 400)
  const tooLong = await call('POST', '/mineru-key', { key: 'k'.repeat(MAX_MINERU_KEY_LENGTH + 1) })
  assert.equal(tooLong.status, 400)
  assert.match((await tooLong.json()).error, new RegExp(String(MAX_MINERU_KEY_LENGTH)))
  // 全被拒之后盘上那份必须原封不动:坏请求一个字节都不该写。
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, key: FULL_KEY })
  // 边界本身要收得下:恰好 512 位是合法输入。
  const exact = await call('POST', '/mineru-key', { key: 'k'.repeat(MAX_MINERU_KEY_LENGTH) })
  assert.equal(exact.status, 200)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, key: 'k'.repeat(MAX_MINERU_KEY_LENGTH) })
  assert.deepEqual(logs.filter(line => line.includes('kkkk')), [], 'Key 不该进日志')
})
