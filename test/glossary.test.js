import assert from 'node:assert/strict'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  GLOSSARY_FILE_NAME,
  GLOSSARY_HEADER,
  GLOSSARY_SCHEMA_VERSION,
  MAX_GLOSSARY_BYTES,
  MAX_GLOSSARY_ENTRIES,
  buildGlossaryBlock,
  emptyGlossary,
  glossaryPathOf,
  readGlossary,
  removeEntry,
  upsertEntry,
  writeGlossary,
} from '../lib/glossary.js'
import { tempRoot } from './helpers.mjs'

// 一条词条在片段里的那一行，与 buildGlossaryBlock 的实际输出逐字对齐。
function lineOf(source, target) {
  return '\n- ' + source + ' → ' + target
}

test('glossaryPathOf puts glossary.json under the injected runtime dir, and reads no environment', () => {
  assert.equal(GLOSSARY_FILE_NAME, 'glossary.json')
  assert.equal(glossaryPathOf('C:/runtime'), join('C:/runtime', 'glossary.json'))
  assert.equal(glossaryPathOf('/tmp/x'), join('/tmp/x', 'glossary.json'))
  // 路径完全由入参决定：同一个 runtimeDir 永远得到同一个文件，不随 DSH_HOME 变。
  assert.equal(glossaryPathOf('/tmp/x'), glossaryPathOf('/tmp/x'))
})

test('upsertEntry dedupes source case-insensitively and updates target instead of appending', () => {
  const empty = emptyGlossary()
  const first = upsertEntry(empty, { source: 'Neural Network', target: '神经网络', createdAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(first.entries.length, 1)
  assert.deepEqual(first.entries[0], { source: 'Neural Network', target: '神经网络', createdAt: '2026-01-01T00:00:00.000Z' })
  // 纯函数：入参原封不动，返回值是新对象。
  assert.deepEqual(empty, { version: GLOSSARY_SCHEMA_VERSION, entries: [] })
  assert.notEqual(first, empty)

  // 大小写不同 + 前后与中间多出空白 = 同一个 source，只改 target。
  const updated = upsertEntry(first, { source: '  neural   network  ', target: '神经网', createdAt: '2026-02-02T00:00:00.000Z' })
  assert.equal(updated.entries.length, 1, '大小写与空白不同的同一个 source 是更新，不是新增')
  assert.equal(updated.entries[0].target, '神经网')
  assert.equal(updated.entries[0].source, 'Neural Network', '落盘保留首次写入时的大小写')
  assert.equal(updated.entries[0].createdAt, '2026-01-01T00:00:00.000Z', 'createdAt 不被更新覆盖')
  assert.equal(first.entries[0].target, '神经网络', '入参 payload 不被改')
})

test('upsertEntry collapses every case variant onto one entry and ignores unusable input', () => {
  let payload = emptyGlossary()
  for (const [source, target] of [['BERT', 'a'], ['bert', 'b'], ['Bert', 'c']]) {
    payload = upsertEntry(payload, { source, target, createdAt: 'x' })
  }
  assert.equal(payload.entries.length, 1, '三个大小写变体只留一条')
  assert.deepEqual(payload.entries[0], { source: 'BERT', target: 'c', createdAt: 'x' })

  // 坏输入：不改表，也不抛错。
  const before = JSON.stringify(payload)
  const bad = [
    { source: '', target: 'x' },
    { source: 'x', target: '' },
    { source: '   ', target: '  ' },
    { source: 42, target: 'x' },
    { source: 'ok', target: null },
    {},
    null,
    undefined,
    'not an object',
  ]
  for (const input of bad) {
    assert.equal(JSON.stringify(upsertEntry(payload, input)), before, JSON.stringify(input))
  }
  // 非对象 payload 当空表处理。
  assert.deepEqual(upsertEntry(null, { source: 'a', target: 'b', createdAt: 'x' }), { version: GLOSSARY_SCHEMA_VERSION, entries: [{ source: 'a', target: 'b', createdAt: 'x' }] })
  assert.deepEqual(upsertEntry([], {}), emptyGlossary())
})

test('removeEntry drops one entry case-insensitively and leaves the input untouched', () => {
  let payload = emptyGlossary()
  payload = upsertEntry(payload, { source: 'Attention', target: '注意力', createdAt: 'x' })
  payload = upsertEntry(payload, { source: 'Transformer', target: '变换器', createdAt: 'x' })

  const after = removeEntry(payload, '  attention ')
  assert.deepEqual(after.entries.map(entry => entry.source), ['Transformer'])
  assert.equal(payload.entries.length, 2, '入参 payload 不被改')
  // 没命中 / 空 source / 非字符串：值相等的副本，不抛错。
  assert.deepEqual(removeEntry(payload, 'missing'), payload)
  assert.deepEqual(removeEntry(payload, ''), payload)
  assert.deepEqual(removeEntry(payload, 42), payload)
  assert.deepEqual(removeEntry(payload, null), payload)
})

test('buildGlossaryBlock returns an empty string for an empty or unusable table', () => {
  assert.equal(buildGlossaryBlock([]), '')
  assert.equal(buildGlossaryBlock(emptyGlossary().entries), '')
  assert.equal(buildGlossaryBlock(null), '')
  assert.equal(buildGlossaryBlock(undefined), '')
  assert.equal(buildGlossaryBlock('nope'), '')
  assert.equal(buildGlossaryBlock({ source: 'a', target: 'b' }), '')
  // 全是坏条目 = 空表，不吐一段只有标题的文本。
  assert.equal(buildGlossaryBlock([{ source: 'a' }, { target: 'b' }, null, 'x', 42]), '')
})

test('buildGlossaryBlock renders one header plus one line per entry, and stays a pure function', () => {
  const block = buildGlossaryBlock([
    { source: 'Neural Network', target: '神经网络' },
    { source: 'Batch Norm', target: '批归一化' },
  ])
  assert.equal(block, GLOSSARY_HEADER + lineOf('Neural Network', '神经网络') + lineOf('Batch Norm', '批归一化'))
  assert.equal(block.split('\n').length, 3, '一段标题 + 每条一行')

  const entries = [{ source: 'a', target: 'b' }]
  buildGlossaryBlock(entries)
  assert.deepEqual(entries, [{ source: 'a', target: 'b' }], '纯函数：不改入参')

  // 归一化同样作用于渲染：一条词条永远只占一行。
  assert.equal(buildGlossaryBlock([{ source: 'a\nb', target: 'c\td' }]), GLOSSARY_HEADER + lineOf('a b', 'c d'))
  // 渲染前也去重（手工编辑过的文件里可能有重复）。
  assert.equal(
    buildGlossaryBlock([{ source: 'A', target: '1' }, { source: 'a', target: '2' }]),
    GLOSSARY_HEADER + lineOf('A', '1'),
  )
})

test('buildGlossaryBlock keeps exactly MAX_GLOSSARY_ENTRIES entries and drops the next one whole', () => {
  const entries = Array.from({ length: MAX_GLOSSARY_ENTRIES + 1 }, (_, i) => ({ source: 'w' + i, target: 't' + i }))
  const lines = buildGlossaryBlock(entries).split('\n')
  // 刚好到上限：一条不丢。
  assert.equal(lines.length, 1 + MAX_GLOSSARY_ENTRIES)
  assert.equal(lines[lines.length - 1], '- w' + (MAX_GLOSSARY_ENTRIES - 1) + ' → t' + (MAX_GLOSSARY_ENTRIES - 1))
  // 超一条：整条丢弃，不是截半条。
  const kept = new Set(lines.slice(1))
  assert.ok(!kept.has('- w' + MAX_GLOSSARY_ENTRIES + ' → t' + MAX_GLOSSARY_ENTRIES))
})

test('buildGlossaryBlock stops before MAX_GLOSSARY_BYTES and never emits half an entry', () => {
  // 用等长的 ASCII 源词凑出固定行宽，让字节边界可以精确算出来。
  const sourceOf = i => 'x' + String(i).padStart(4, '0') + 'y'.repeat(55)
  const target = 'z'.repeat(60)
  const headerBytes = Buffer.byteLength(GLOSSARY_HEADER, 'utf8')
  const unitBytes = Buffer.byteLength(lineOf(sourceOf(0), target), 'utf8')
  const capacity = Math.floor((MAX_GLOSSARY_BYTES - headerBytes) / unitBytes)
  assert.ok(capacity > 1, '前提：这个宽度下至少放得下两条')

  // 刚好不超：capacity 条全部保留。
  const exact = Array.from({ length: capacity }, (_, i) => ({ source: sourceOf(i), target }))
  const exactBlock = buildGlossaryBlock(exact)
  assert.equal(exactBlock.split('\n').length, 1 + capacity)
  assert.ok(Buffer.byteLength(exactBlock, 'utf8') <= MAX_GLOSSARY_BYTES)

  // 超一点：capacity + 1 条时最后一条整条丢弃，片段仍是完整行的列表。
  const over = Array.from({ length: capacity + 1 }, (_, i) => ({ source: sourceOf(i), target }))
  const overBlock = buildGlossaryBlock(over)
  const overLines = overBlock.split('\n')
  assert.equal(overLines.length, 1 + capacity)
  assert.ok(Buffer.byteLength(overBlock, 'utf8') <= MAX_GLOSSARY_BYTES, '片段不得超过字节上限')
  assert.equal(overLines[capacity], '- ' + sourceOf(capacity - 1) + ' → ' + target, '留下的每条都是完整一行')
  assert.ok(!overBlock.includes(sourceOf(capacity)), '放不下的那条整条丢弃，不留半条')

  // 单条就超过上限时，连标题都不出。
  assert.equal(buildGlossaryBlock([{ source: 'a'.repeat(MAX_GLOSSARY_BYTES), target: 'b' }]), '')
})

test('writeGlossary lands a normalized file and readGlossary reads it back', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-file-')
  const file = glossaryPathOf(root)
  assert.equal(file, join(root, 'glossary.json'))
  assert.deepEqual(await readGlossary(file), emptyGlossary(), '还没写过时读回空表')

  const payload = upsertEntry(emptyGlossary(), { source: 'Transformer', target: '变换器', createdAt: '2026-01-01T00:00:00.000Z' })
  const written = await writeGlossary(file, payload)
  assert.deepEqual(written, payload)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: GLOSSARY_SCHEMA_VERSION,
    entries: [{ source: 'Transformer', target: '变换器', createdAt: '2026-01-01T00:00:00.000Z' }],
  })
  assert.deepEqual(await readGlossary(file), written)

  // 原子写不留临时文件。
  const names = await readdir(root)
  assert.deepEqual(names.filter(name => name.endsWith('.tmp')), [])

  // runtime 目录还不存在时自己建出来。
  const nested = glossaryPathOf(join(root, 'deep', 'runtime'))
  await writeGlossary(nested, payload)
  assert.deepEqual(await readGlossary(nested), written)
})

test('writeGlossary normalizes what lands on disk, so a bad entry never reaches the prompt', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-normalize-')
  const file = glossaryPathOf(root)
  await writeGlossary(file, {
    version: 7,
    entries: [
      { source: ' Attention ', target: ' 注意力 ', createdAt: 'x' },
      { source: 'attention', target: '重复的' },
      { source: '', target: '坏条目' },
      null,
      { source: 'Transformer', target: '变换器' },
    ],
  })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 7,
    entries: [
      { source: 'Attention', target: '注意力', createdAt: 'x' },
      { source: 'Transformer', target: '变换器', createdAt: '' },
    ],
  })
})

test('writeGlossary caps the file at MAX_GLOSSARY_ENTRIES entries', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-cap-')
  const file = glossaryPathOf(root)
  const entries = Array.from({ length: MAX_GLOSSARY_ENTRIES + 5 }, (_, i) => ({ source: 's' + i, target: 't' + i }))
  await writeGlossary(file, { version: GLOSSARY_SCHEMA_VERSION, entries })
  assert.equal((await readGlossary(file)).entries.length, MAX_GLOSSARY_ENTRIES)
})

test('upsertEntry stops adding at the cap but still updates an existing entry', () => {
  let payload = emptyGlossary()
  for (let i = 0; i < MAX_GLOSSARY_ENTRIES; i += 1) {
    payload = upsertEntry(payload, { source: 's' + i, target: 't' + i, createdAt: 'x' })
  }
  assert.equal(payload.entries.length, MAX_GLOSSARY_ENTRIES)
  assert.equal(upsertEntry(payload, { source: 'one more', target: 'z', createdAt: 'x' }).entries.length, MAX_GLOSSARY_ENTRIES, '到顶后不再新增')
  const updated = upsertEntry(payload, { source: 'S0', target: 'updated', createdAt: 'x' })
  assert.equal(updated.entries.length, MAX_GLOSSARY_ENTRIES)
  assert.equal(updated.entries[0].target, 'updated')
})

test('readGlossary degrades to an empty table on every unusable file', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-broken-')
  const file = glossaryPathOf(root)
  // 文件缺失（含父目录不存在）。
  assert.deepEqual(await readGlossary(join(root, 'nested', 'missing.json')), emptyGlossary())

  // JSON 损坏 / 顶层不是对象。
  for (const body of ['{ not json', '', 'null', '[]', '"a string"', '42', 'true']) {
    await writeFile(file, body)
    assert.deepEqual(await readGlossary(file), emptyGlossary(), JSON.stringify(body))
  }

  // 顶层是对象但 entries 不是数组。
  for (const body of ['{}', '{"entries":null}', '{"entries":"x"}', '{"entries":42}', '{"entries":{}}']) {
    await writeFile(file, body)
    assert.deepEqual(await readGlossary(file), emptyGlossary(), body)
  }

  // entries 是数组：坏条目丢掉，好条目留下，重复 source 保留首条。
  await writeFile(file, JSON.stringify({
    version: 1,
    entries: [{ source: 'a', target: 'b' }, null, 'x', 42, { source: '', target: 'c' }, { target: 'd' }, { source: 'A', target: 'e' }],
  }))
  assert.deepEqual(await readGlossary(file), { version: 1, entries: [{ source: 'a', target: 'b', createdAt: '' }] })

  // 删掉之后仍是空表，不是异常。
  await rm(file)
  assert.deepEqual(await readGlossary(file), emptyGlossary())
})

test('two saves in the same millisecond do not collide on one temporary file', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-concurrent-')
  const file = glossaryPathOf(root)
  const results = await Promise.allSettled([
    writeGlossary(file, upsertEntry(emptyGlossary(), { source: 'a', target: '1', createdAt: 'x' })),
    writeGlossary(file, upsertEntry(emptyGlossary(), { source: 'b', target: '2', createdAt: 'x' })),
  ])
  assert.deepEqual(results.map(entry => entry.status), ['fulfilled', 'fulfilled'], '连点两下保存不该有一次因为临时文件撞名而失败')
  const read = await readGlossary(file)
  assert.equal(read.entries.length, 1, '两次并发写各自原子替换，盘上只会是其中一份完整内容')
})

test('a table written to disk renders the same block after a round trip', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-roundtrip-')
  const file = glossaryPathOf(root)
  let payload = emptyGlossary()
  payload = upsertEntry(payload, { source: 'Attention', target: '注意力', createdAt: 'x' })
  payload = upsertEntry(payload, { source: 'attention', target: '注意力机制', createdAt: 'x' })
  await writeGlossary(file, payload)

  const read = await readGlossary(file)
  assert.equal(read.entries.length, 1)
  assert.equal(buildGlossaryBlock(read.entries), GLOSSARY_HEADER + lineOf('Attention', '注意力机制'))

  // 片段直接拼进 system：空表时不会多出一行空白。
  const system = '你是学术论文翻译器。'
  assert.equal([system, buildGlossaryBlock([])].filter(Boolean).join('\n'), system)
  assert.equal(
    [system, buildGlossaryBlock(read.entries)].filter(Boolean).join('\n'),
    system + '\n' + GLOSSARY_HEADER + lineOf('Attention', '注意力机制'),
  )
})
