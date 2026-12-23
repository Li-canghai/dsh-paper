import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
  USAGE_FILE_NAME,
  USAGE_SCHEMA_VERSION,
  emptyUsage,
  mergeUsage,
  readUsage,
  summarizeUsage,
  usagePathOf,
  writeUsage,
} from '../lib/usage.js'
import { tempRoot } from './helpers.mjs'

/** 一次调用的用量记录。usage 由各用例覆写，其余字段固定。 */
function recordOf(jobId, usage, extra = {}) {
  return { jobId, documentId: 'doc-a', provider: 'deepseek', model: 'deepseek-chat', usage, ...extra }
}

/** 写一份原始文件内容（可以是坏 JSON），返回它的路径。 */
async function seed(root, text) {
  const path = usagePathOf(root)
  await writeFile(path, text)
  return path
}

test('usagePathOf puts usage.json under the injected runtime root and reads no environment', () => {
  assert.equal(USAGE_FILE_NAME, 'usage.json')
  assert.equal(USAGE_SCHEMA_VERSION, 1)
  assert.equal(usagePathOf('C:/runtime'), join('C:/runtime', 'usage.json'))
  assert.equal(usagePathOf('/tmp/x'), join('/tmp/x', 'usage.json'))
  // 路径完全由入参决定：同一个 runtimeRoot 永远得到同一个文件，不随 DSH_HOME 变。
  assert.equal(usagePathOf('/tmp/x'), usagePathOf('/tmp/x'))
})

test('emptyUsage returns a fresh empty ledger', () => {
  const first = emptyUsage()
  assert.deepEqual(first, { version: USAGE_SCHEMA_VERSION, records: {} })
  // 每次都必须是新对象：调用方会把它当可变入参传下去。
  first.records.injected = {}
  assert.deepEqual(emptyUsage(), { version: USAGE_SCHEMA_VERSION, records: {} })
})

test('mergeUsage is pure and keeps one record per jobId', () => {
  const empty = emptyUsage()
  const once = mergeUsage(empty, recordOf('job-1', { inputTokens: 10, outputTokens: 5 }, { at: '2026-01-01T00:00:00.000Z' }))
  assert.equal(Object.keys(once.records).length, 1)
  assert.deepEqual(empty, { version: USAGE_SCHEMA_VERSION, records: {} }, '入参 store 不被改')
  assert.notEqual(once, empty)

  const twice = mergeUsage(once, recordOf('job-1', { inputTokens: 10, outputTokens: 5 }, { at: '2026-01-01T00:00:00.000Z' }))
  assert.equal(Object.keys(twice.records).length, 1, '同一个 jobId 重复并入只留一条')
  assert.deepEqual(twice.records['job-1'].usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  assert.notEqual(twice, once)

  // 不同 jobId 是不同调用，各自留一条。
  const three = mergeUsage(twice, recordOf('job-2', { inputTokens: 1, outputTokens: 1 }))
  assert.deepEqual(Object.keys(three.records).sort(), ['job-1', 'job-2'])
  // 第三次并入 job-2 仍然是两条。
  const four = mergeUsage(three, recordOf('job-2', { inputTokens: 1, outputTokens: 1 }))
  assert.deepEqual(Object.keys(four.records).sort(), ['job-1', 'job-2'])
})

test('mergeUsage keeps the last observation for a repeated jobId instead of adding it up', () => {
  let store = mergeUsage(emptyUsage(), recordOf('job-1', { inputTokens: 10, outputTokens: 5 }))
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 12, outputTokens: 6 }))
  assert.equal(Object.keys(store.records).length, 1)
  assert.equal(store.records['job-1'].usage.inputTokens, 12)
  assert.deepEqual(summarizeUsage(store), { inputTokens: 12, outputTokens: 6, totalTokens: 18, calls: 1 })
})

test('mergeUsage derives totalTokens from the disjoint counts, never input+output alone', () => {
  // 缓存输入是**另记**的：inputTokens 只是未命中缓存的那部分（宿主 TokenUsage 的不相交口径）。
  const cached = mergeUsage(emptyUsage(), recordOf('job-1', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50 }))
  assert.deepEqual(cached.records['job-1'].usage, {
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 1070,
    cacheReadTokens: 900,
    cacheWriteTokens: 50,
    reasoningTokens: 0,
  })

  // reasoningTokens 是输出侧的子集，不能再加一遍。
  const reasoning = mergeUsage(emptyUsage(), recordOf('job-2', { inputTokens: 10, outputTokens: 40, reasoningTokens: 30 }))
  assert.equal(reasoning.records['job-2'].usage.totalTokens, 50)

  // 显式给了 totalTokens 就以它为准，不重算。
  const declared = mergeUsage(emptyUsage(), recordOf('job-3', { inputTokens: 10, outputTokens: 5, totalTokens: 99 }))
  assert.equal(declared.records['job-3'].usage.totalTokens, 99)

  // 各项全缺时是 0，不是 NaN。
  const bare = mergeUsage(emptyUsage(), recordOf('job-4', {}))
  assert.deepEqual(bare.records['job-4'].usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
})

test('mergeUsage reads every unusable count as 0 and never throws', () => {
  const bad = mergeUsage(emptyUsage(), recordOf('job-1', {
    inputTokens: -5,
    outputTokens: Number.NaN,
    totalTokens: -1,
    cacheReadTokens: '900',
    cacheWriteTokens: Number.POSITIVE_INFINITY,
    reasoningTokens: null,
  }))
  assert.deepEqual(bad.records['job-1'].usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })

  // -0 也不该以 -0 的形式留在账本里（JSON 会把它写成 0，但内存里的 -0 会污染断言与比较）。
  const negativeZero = mergeUsage(emptyUsage(), recordOf('job-2', { inputTokens: -0 }))
  assert.equal(Object.is(negativeZero.records['job-2'].usage.inputTokens, -0), false)

  // 整个 record 坏掉：返回归一化后的账本，不抛。
  const store = mergeUsage(emptyUsage(), recordOf('job-3', { inputTokens: 7 }))
  for (const bad of [null, undefined, 'nope', 42, [], [], () => {}]) {
    assert.deepEqual(mergeUsage(store, bad), store, String(bad))
  }
  assert.deepEqual(mergeUsage(null, recordOf('job-4', { inputTokens: 1 })).records['job-4'].usage.inputTokens, 1, '非对象 store 当空账本')

  // usage 本身不是对象（宿主没发 usage chunk 时采集点可能传 undefined）也不抛。
  for (const usage of [undefined, null, 'x', 3, []]) {
    assert.equal(mergeUsage(emptyUsage(), { jobId: 'job-5', usage }).records['job-5'].usage.totalTokens, 0)
  }
})

test('mergeUsage falls back to a content fingerprint when the jobId is missing', () => {
  const anonymous = { documentId: 'doc-a', provider: 'deepseek', model: 'deepseek-chat', usage: { inputTokens: 3, outputTokens: 4 } }
  const once = mergeUsage(emptyUsage(), anonymous)
  assert.equal(Object.keys(once.records).length, 1)
  // 逐字段相同的第二条匿名记录 = 同一次调用的重放，合成一条。
  const twice = mergeUsage(once, { ...anonymous, usage: { inputTokens: 3, outputTokens: 4 } })
  assert.equal(Object.keys(twice.records).length, 1)
  // 不同内容 = 不同调用。
  const other = mergeUsage(twice, { ...anonymous, documentId: 'doc-b' })
  assert.equal(Object.keys(other.records).length, 2)
  // 缺 jobId 但带 jobId 的记录仍然按 jobId 归并。
  const named = mergeUsage(other, { jobId: 'job-1', usage: { inputTokens: 1 } })
  assert.equal(Object.keys(named.records).length, 3)
})

test('mergeUsage stamps the current time only when the record carries none', () => {
  const stamped = mergeUsage(emptyUsage(), recordOf('job-1', { inputTokens: 1 }))
  assert.match(stamped.records['job-1'].at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  const fixed = mergeUsage(emptyUsage(), recordOf('job-2', { inputTokens: 1 }, { at: '2026-01-02T03:04:05.000Z' }))
  assert.equal(fixed.records['job-2'].at, '2026-01-02T03:04:05.000Z')
  // 时间也归一化：数字与 Date 都落成 ISO 串。
  const numeric = mergeUsage(emptyUsage(), recordOf('job-3', { inputTokens: 1 }, { at: Date.UTC(2026, 0, 2) }))
  assert.equal(numeric.records['job-3'].at, '2026-01-02T00:00:00.000Z')
  const bad = mergeUsage(emptyUsage(), recordOf('job-4', { inputTokens: 1 }, { at: 'not a time' }))
  assert.match(bad.records['job-4'].at, /^\d{4}-/, '坏时间戳退回当前时间，而不是留空')
  const blank = mergeUsage(emptyUsage(), recordOf('job-5', { inputTokens: 1 }, { at: '' }))
  assert.match(blank.records['job-5'].at, /^\d{4}-/, '空时间戳同样补当前时间')
})

test('summarizeUsage adds the disjoint counts up across records', () => {
  let store = emptyUsage()
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 50 }, { at: '2026-01-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-2', { inputTokens: 10, outputTokens: 5 }, { documentId: 'doc-b', at: '2026-01-02T00:00:00.000Z' }))
  assert.deepEqual(summarizeUsage(store), { inputTokens: 110, outputTokens: 25, totalTokens: 1085, calls: 2 })
  // 空账本与坏入参都返回零值，不抛。
  assert.deepEqual(summarizeUsage(emptyUsage()), { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 })
  assert.deepEqual(summarizeUsage(null), { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 })
  assert.deepEqual(summarizeUsage(store, null), { inputTokens: 110, outputTokens: 25, totalTokens: 1085, calls: 2 })
  assert.deepEqual(summarizeUsage(store, 'doc-a'), { inputTokens: 110, outputTokens: 25, totalTokens: 1085, calls: 2 }, '非对象 filter 等于没给')
})

test('summarizeUsage filters by documentId', () => {
  let store = emptyUsage()
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 100, outputTokens: 20 }, { at: '2026-01-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-2', { inputTokens: 10, outputTokens: 5 }, { documentId: 'doc-b', at: '2026-01-02T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-3', { inputTokens: 1, outputTokens: 1 }, { documentId: '', at: '2026-01-03T00:00:00.000Z' }))

  assert.deepEqual(summarizeUsage(store, { documentId: 'doc-a' }), { inputTokens: 100, outputTokens: 20, totalTokens: 120, calls: 1 })
  assert.deepEqual(summarizeUsage(store, { documentId: 'doc-b' }), { inputTokens: 10, outputTokens: 5, totalTokens: 15, calls: 1 })
  assert.deepEqual(summarizeUsage(store, { documentId: 'doc-missing' }), { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 })
  // 空串 / 非字符串 documentId = 不过滤（不是"筛出没有文档的记录"）。
  assert.equal(summarizeUsage(store, { documentId: '' }).calls, 3)
  assert.equal(summarizeUsage(store, { documentId: 42 }).calls, 3)
})

test('summarizeUsage filters by since inclusively', async t => {
  let store = emptyUsage()
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 100 }, { at: '2026-01-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-2', { inputTokens: 10 }, { at: '2026-02-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-3', { inputTokens: 1 }, { at: '2026-03-01T00:00:00.000Z' }))

  assert.deepEqual(summarizeUsage(store, { since: '2026-02-01T00:00:00.000Z' }), { inputTokens: 11, outputTokens: 0, totalTokens: 11, calls: 2 })
  assert.equal(summarizeUsage(store, { since: '2026-03-01T00:00:00.000Z' }).calls, 1, '闭区间：正好等于 since 的记录算在内')
  assert.equal(summarizeUsage(store, { since: '2027-01-01T00:00:00.000Z' }).calls, 0)
  // 毫秒数与 Date 都接受。
  assert.equal(summarizeUsage(store, { since: Date.UTC(2026, 1, 1) }).calls, 2)
  assert.equal(summarizeUsage(store, { since: new Date(Date.UTC(2026, 1, 1)) }).calls, 2)
  // 解析不出来的 since 当作没给：宁可多报，也不要因为一个坏参数把记录全筛没。
  assert.equal(summarizeUsage(store, { since: 'yesterday-ish' }).calls, 3)
  assert.equal(summarizeUsage(store, { since: Number.NaN }).calls, 3)

  // 记录自己的 at 坏掉（手工编辑过的文件）时按"太早"处理：带 since 的汇总不把它冒充当期数据。
  // 这种记录只能从盘上读回来 —— mergeUsage 会给空 at 补当前时间（见下一条用例）。
  const path = await seed(tempRoot(t), JSON.stringify({ version: 1, records: { 'job-4': { jobId: 'job-4', usage: { inputTokens: 5 }, at: 'garbage' } } }))
  const broken = await readUsage(path)
  assert.equal(broken.records['job-4'].at, '', '读盘把不可解析的 at 归一成空串')
  assert.equal(summarizeUsage(broken, { since: '2026-01-01T00:00:00.000Z' }).calls, 0)
  assert.equal(summarizeUsage(broken).calls, 1, '不带 since 时照常计入')
})

test('summarizeUsage combines both filters', () => {
  let store = emptyUsage()
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 100 }, { at: '2026-01-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-2', { inputTokens: 10 }, { at: '2026-02-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-3', { inputTokens: 7 }, { documentId: 'doc-b', at: '2026-02-01T00:00:00.000Z' }))
  assert.deepEqual(summarizeUsage(store, { documentId: 'doc-a', since: '2026-02-01T00:00:00.000Z' }), { inputTokens: 10, outputTokens: 0, totalTokens: 10, calls: 1 })
})

test('readUsage returns an empty ledger for a missing file, a broken file, or junk', async t => {
  const root = tempRoot(t)
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '文件还不存在')

  await seed(root, '{ this is not json')
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '非法 JSON')

  await seed(root, 'null')
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '字面量 null')

  await seed(root, '[1,2,3]')
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '顶层是数组')

  await seed(root, '"a string"')
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '顶层是字符串')

  await seed(root, '{}')
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '空对象')

  // 目录当文件读（EISDIR）同样降级。
  await rm(usagePathOf(root), { force: true })
  await mkdir(usagePathOf(root))
  assert.deepEqual(await readUsage(usagePathOf(root)), emptyUsage(), '路径是目录')
})

test('readUsage drops junk records and normalises the rest instead of failing', async t => {
  const root = tempRoot(t)
  const path = await seed(root, JSON.stringify({
    version: 1,
    records: {
      'job-1': { jobId: 'job-1', documentId: 'doc-a', provider: 'deepseek', model: 'x', usage: { inputTokens: 10, outputTokens: -3, cacheReadTokens: '900' }, at: '2026-01-01T00:00:00.000Z' },
      'job-2': null,
      'job-3': 'nope',
      'job-4': 42,
      'job-5': { documentId: 'doc-b', usage: { inputTokens: 5 } },
    },
  }))
  const store = await readUsage(path)
  assert.deepEqual(Object.keys(store.records).sort(), ['job-1', 'job-5'])
  assert.deepEqual(store.records['job-1'].usage, { inputTokens: 10, outputTokens: 0, totalTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 })
  // 身份只写在键上（手工编辑过的文件）时认键。
  assert.equal(store.records['job-5'].jobId, 'job-5', '值里没有 jobId 时从键上补')
  assert.equal(store.records['job-5'].documentId, 'doc-b')
  assert.equal(store.records['job-5'].at, '')

  // 读出来的账本仍然可以继续并入、继续汇总。
  const merged = mergeUsage(store, recordOf('job-6', { inputTokens: 1, outputTokens: 1 }, { at: '2026-01-01T00:00:00.000Z' }))
  assert.equal(summarizeUsage(merged).calls, 3)
})

test('readUsage repairs a ledger whose records are not an object', async t => {
  const root = tempRoot(t)
  const path = await seed(root, JSON.stringify({ version: 7, records: [1, 2, 3] }))
  const store = await readUsage(path)
  assert.deepEqual(store.records, {})
  assert.equal(store.version, 7, '未来版本的账本照样能读，不丢 version')
})

test('writeUsage lands the ledger atomically and leaves no temp file behind', async t => {
  const root = tempRoot(t)
  const path = usagePathOf(root)
  const store = mergeUsage(emptyUsage(), recordOf('job-1', { inputTokens: 10, outputTokens: 5 }, { at: '2026-01-01T00:00:00.000Z' }))
  const written = await writeUsage(path, store)

  assert.deepEqual(written, store)
  const onDisk = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(onDisk, store)
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(store, null, 2) + '\n', '落盘格式与 state.json 同口径')
  // 原子替换：目录里只剩账本自己，临时文件已被 rename 搬走。
  assert.deepEqual(await readdir(dirname(path)), [USAGE_FILE_NAME])

  // 覆盖写同样不留残渣。
  await writeUsage(path, mergeUsage(store, recordOf('job-2', { inputTokens: 1 })))
  assert.deepEqual(await readdir(dirname(path)), [USAGE_FILE_NAME])
  assert.equal(Object.keys((await readUsage(path)).records).length, 2)
})

test('writeUsage creates the runtime directory and normalises on the way out', async t => {
  const root = tempRoot(t)
  const path = usagePathOf(join(root, 'nested', 'runtime'))
  await writeUsage(path, { records: { 'job-1': { jobId: 'job-1', usage: { inputTokens: -1, outputTokens: 2 } }, 'job-2': null } })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    version: USAGE_SCHEMA_VERSION,
    records: { 'job-1': { jobId: 'job-1', documentId: '', provider: '', model: '', usage: { inputTokens: 0, outputTokens: 2, totalTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, at: '' } },
  })

  // 非对象入参写出来的是空账本，不是 'null'。
  await writeUsage(path, undefined)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), emptyUsage())
})

test('a restart keeps accumulating: the ledger is read back and appended to', async t => {
  const root = tempRoot(t)
  const path = usagePathOf(root)

  // 第一次"进程"：记两次调用后落盘。
  let store = await readUsage(path)
  store = mergeUsage(store, recordOf('job-1', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }, { at: '2026-01-01T00:00:00.000Z' }))
  store = mergeUsage(store, recordOf('job-2', { inputTokens: 10, outputTokens: 5 }, { at: '2026-01-02T00:00:00.000Z' }))
  await writeUsage(path, store)

  // 宿主重启：一切内存状态清空，只剩磁盘上那份账本。
  let restarted = await readUsage(path)
  assert.deepEqual(summarizeUsage(restarted), { inputTokens: 110, outputTokens: 25, totalTokens: 1035, calls: 2 })

  // 重启后的第三次调用并入同一份账本，之前的记录一条不少。
  restarted = mergeUsage(restarted, recordOf('job-3', { inputTokens: 1, outputTokens: 1 }, { documentId: 'doc-b', at: '2026-01-03T00:00:00.000Z' }))
  await writeUsage(path, restarted)
  const after = await readUsage(path)
  assert.deepEqual(summarizeUsage(after), { inputTokens: 111, outputTokens: 26, totalTokens: 1037, calls: 3 })
  assert.deepEqual(summarizeUsage(after, { documentId: 'doc-a' }), { inputTokens: 110, outputTokens: 25, totalTokens: 1035, calls: 2 })
  assert.deepEqual(summarizeUsage(after, { since: '2026-01-02T00:00:00.000Z' }), { inputTokens: 11, outputTokens: 6, totalTokens: 17, calls: 2 })

  // 重启后重复并入同一次调用（采集点重放）仍然只算一次。
  const replayed = mergeUsage(after, recordOf('job-1', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }, { at: '2026-01-01T00:00:00.000Z' }))
  assert.deepEqual(summarizeUsage(replayed), { inputTokens: 111, outputTokens: 26, totalTokens: 1037, calls: 3 })
})
