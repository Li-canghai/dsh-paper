/**
 * 划线笔记存储层(T19):`analysis/<主名>.reader.json` 的读写,以及与当前块列表的对齐。
 *
 * 风险点,每条都有用例:
 *   1. 锚点是 blockId + 原话,**不是字符下标** —— 重译换掉 zh 之后划线必须还挂在同一段上(SC4);
 *   2. 原话找不到时**不能丢数据** —— 标 stale 照样返回,用户写的东西不许被"清理"掉(SC6);
 *   3. 块没了(重解析换了一套 id)标 orphan,同样不删;
 *   4. 用户内容**绝不进 state.json / manifest metadata**(D21)—— 用 import 清单断言钉死,不靠注释;
 *   5. 写盘走 replaceStateFile 的原子替换,失败时不留半截文件;
 *   6. 文件缺失 / JSON 坏 / 顶层不是对象一律读作空,不抛错。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { access, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { tempRoot } from './helpers.mjs'
import {
  DEFAULT_READER_COLOR,
  READER_COLORS,
  READER_SCHEMA_VERSION,
  READER_SUFFIX,
  makeMark,
  readReaderStore,
  readReaderStoreForWrite,
  readerPathOf,
  resolveMarks,
  summarizeNotes,
  writeReaderStore,
} from '../lib/reader-store.js'

/** 一条块:只有 id 与 sourceText 是解析用得上的,其余字段照 blocks.js 的真实形状给。 */
const block = (id, sourceText, zh = '') => ({ id, type: 'para', page: 1, sourceText, zh })

const exists = async path => access(path).then(() => true, () => false)

/** 一个临时论文目录 + 它的划线文件路径。 */
async function scratch(t, name = 'paper') {
  const root = tempRoot(t, 'dsh-paper-reader-store-')
  const dir = join(root, 'analysis')
  await mkdir(dir, { recursive: true })
  return { root, dir, path: join(dir, name + READER_SUFFIX) }
}

test('readerPathOf:与 Markdown 同目录同主名,缺 Markdown 时为空串', async t => {
  assert.equal(readerPathOf({ markdownPath: join('a', 'analysis', 'foo.md') }), join('a', 'analysis', 'foo.reader.json'))
  // 主名本身含点时只剥最后一个扩展名 —— "my.paper.md" 的主名是 "my.paper"。
  assert.equal(readerPathOf({ markdownPath: join('a', 'my.paper.md') }), join('a', 'my.paper.reader.json'))
  assert.equal(readerPathOf({}), '')
  assert.equal(readerPathOf(null), '')

  // 🔴 便携记录(相对路径形态)必须先 hydrate:不 hydrate 会拿到 undefined 的 markdownPath,
  // 把一篇明明解析好的论文误判成"没有可标注的正文"。
  const { root } = await scratch(t)
  const document = {
    id: 'doc-1',
    pdfPath: join(root, 'paper.pdf'),
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: 'analysis/paper.md',
      outlinePath: 'analysis/paper.outline.md',
      manifestPath: 'analysis/paper.dsh-paper.json',
    },
  }
  assert.equal(document.markdownPath, undefined, '夹具本身必须是未 hydrate 的相对形态')
  assert.equal(readerPathOf(document), join(root, 'analysis', 'paper.reader.json'))
})

test('常量:后缀、颜色表、schemaVersion 都是导出的', () => {
  assert.equal(READER_SUFFIX, '.reader.json')
  assert.deepEqual([...READER_COLORS], ['yellow', 'green', 'blue', 'pink'])
  assert.ok(Object.isFrozen(READER_COLORS), '颜色表是常量,不该被调用方就地改掉')
  assert.equal(DEFAULT_READER_COLOR, 'yellow')
  assert.ok(READER_COLORS.includes(DEFAULT_READER_COLOR), '兜底色必须是四色之一')
  assert.equal(READER_SCHEMA_VERSION, 1)
})

test('makeMark:补齐 id 与 createdAt,颜色收口到四色', () => {
  const mark = makeMark({ blockId: 'p1-p1', quote: 'Attention', prefix: 'a ', suffix: ' b', color: 'green', note: '核心主张' })
  assert.match(mark.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'id 是 randomUUID')
  assert.notEqual(makeMark({}).id, makeMark({}).id, '两条的 id 不相同')
  assert.ok(!Number.isNaN(Date.parse(mark.createdAt)), 'createdAt 是可解析的 ISO 串')
  assert.equal(mark.color, 'green')
  // gloss 是选区即时释义留下的那一行译文（D160，用户裁定「划线后译文要留在段落旁边」）——
  // 与 note 同路：随划线落盘、随划线导出、随论文删除一起消失。
  assert.deepEqual(Object.keys(mark),
    ['id', 'blockId', 'quote', 'prefix', 'suffix', 'color', 'note', 'gloss', 'createdAt'])

  // 缺颜色 / 认不出的颜色都落到兜底色,不把 undefined 交给 UI。
  assert.equal(makeMark({ color: 'purple' }).color, DEFAULT_READER_COLOR)
  assert.equal(makeMark({}).color, DEFAULT_READER_COLOR)
  // 非字符串字段一律空串,不做隐式转换(数字 7 不该变成 "7")。
  const bare = makeMark({ blockId: 7, quote: null, prefix: undefined, suffix: {}, note: 42 })
  assert.deepEqual([bare.blockId, bare.quote, bare.prefix, bare.suffix, bare.note, bare.gloss], ['', '', '', '', '', ''])
})

test('验收1:划线在重译后仍挂正确段落(块 id 稳定 → 同 id 必命中)', () => {
  const source = 'Attention is all you need.'
  const mark = makeMark({ blockId: 'p1-p1', quote: source, prefix: '', suffix: '', color: 'blue', note: '核心主张' })
  const before = [block('p1-p1', source, '注意力就是你所需要的一切。')]
  // 重译:zh 整句换掉,块 id 与原文一字未动。
  const after = [block('p1-p1', source, '注意力即一切。')]

  const resolvedBefore = resolveMarks({ marks: [mark] }, before)
  const resolvedAfter = resolveMarks({ marks: [mark] }, after)

  assert.equal(resolvedAfter.length, 1, '重译不丢划线')
  assert.equal(resolvedAfter[0].blockId, 'p1-p1', '仍挂在这一段上')
  assert.equal(resolvedAfter[0].anchor, 'exact')
  assert.equal(resolvedAfter[0].stale, false)
  assert.equal(resolvedAfter[0].orphan, false)
  assert.equal(resolvedAfter[0].offset, 0, 'offset 是原话在原文里的下标')
  assert.deepEqual(resolvedAfter, resolvedBefore, '重译前后解析结果逐字段一致')

  // 块在列表里挪了位置(前面插入一块)也照样命中 —— 锚的是 id 不是下标。
  const shifted = resolveMarks({ marks: [mark] }, [block('p1-p0', 'Preface', '前言'), ...after])
  assert.equal(shifted[0].blockId, 'p1-p1')
  assert.equal(shifted[0].anchor, 'exact')
})

test('划线锚在译文上时也认译文:译文原样则命中,译文换了才算 stale', () => {
  const source = 'Attention is all you need.'
  const zh = '注意力就是你所需要的一切。'
  // 用户在译文上划的线,quote 存的就是译文里那句话。
  const mark = makeMark({ blockId: 'p1-p1', quote: '你所需要的一切' })

  const kept = resolveMarks({ marks: [mark] }, [block('p1-p1', source, zh)])
  assert.equal(kept[0].anchor, 'exact', '译文没动,划线就还在原位')
  assert.equal(kept[0].stale, false)
  // offset 是"原文里的下标":译文命中的这条在原文里对不上,给 -1 而不是一个错误位置。
  assert.equal(kept[0].offset, -1)

  const changed = resolveMarks({ marks: [mark] }, [block('p1-p1', source, '注意力即一切。')])
  assert.equal(changed[0].anchor, 'stale', '译文换了,原话找不到了')
})

test('D169:判命中看的是**屏上那份文字**,不是盘上的原串', () => {
  // 🔴 用户实测报「没有啊」的根因。MinerU 的正文里带大量 <sub>/<sup>(把单词切碎的 OCR 噪声),
  // 屏上由 displayInlineHtml 折回成整词;用户是在**渲染后的正文**上划的线。
  const noisy = 'Lar<sub>g</sub>e Language Models have demonstrated remarkable <sub>p</sub>rowess in generating.'
  // ① 屏上折回后的字:命中。
  assert.equal(resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'prowess' })] },
    [block('p1-p1', noisy)])[0].anchor, 'exact', '屏上是 prowess,锚点也是它 → 必须命中')
  // ② 旧文件里存的是**屏上渲染字形**(D165 之前 `attaⁱns`),而屏上现在是 `attains`:也命中。
  assert.equal(resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'Mem0 atta\u2071ns a 91%' })] },
    [block('p1-p1', 'Mem0 attains a 91% lower latency.')])[0].anchor, 'exact')
  // ③ Markdown 转义:盘上 `lives\_in`,屏上渲染成 `lives_in`。
  assert.equal(resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: "label (e.g., 'lives_in')" })] },
    [block('p1-p1', "with a label (e.g., 'lives\\_in')")])[0].anchor, 'exact')
  // ④ 真的被改过的词仍然判 stale —— 宽松不能宽到把「已改」也收进来。
  assert.equal(resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'remarkable prowess' })] },
    [block('p1-p1', 'remarkable weakness entirely.')])[0].anchor, 'stale')
  // ⑤ offset 仍是**原文坐标**:命中屏上文字时原文里找不到,给 -1 而不是错误位置。
  assert.equal(resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'prowess' })] },
    [block('p1-p1', noisy)])[0].offset, -1)
})

test('D169:公式段选区逐字对不上时,用首尾两截夹出区间', () => {
  // KaTeX 的 MathML 臂与 HTML 臂都留在 textContent 里,用户框选到的是两臂拼起来的串。
  const source = 'We have introduced Mem0 and $\\mathtt { M e m O } ^ { g }$ , two complementary memory architectures that overcome the limits.'
  const quote = 'We have introduced Mem0 and \n\u{1D440}\nMemO \ng\n  , two complementary memory architectures that overcome the limits.'
  const resolved = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote })] }, [block('p1-p1', source)])
  assert.equal(resolved[0].anchor, 'exact', '首尾两截都在,必须认')
  // 首尾之间是被换掉的真词(不是渲染噪声) → 不认,那正是「已改」。
  const changed = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote:
    'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron' })] },
    [block('p1-p1', 'Alpha beta gamma delta SOMETHING ELSE HERE zeta eta theta iota kappa lambda mu nu xi omicron')])
  assert.equal(changed[0].anchor, 'stale')
})

test('验收2:找不到原话时不丢数据,标 stale 且字段原样带出', () => {
  const mark = makeMark({ blockId: 'p1-p1', quote: 'Attention is all you need.', color: 'pink', note: '我的笔记' })
  // 正文被改过:原话在这个块里已经不存在了。
  const resolved = resolveMarks({ marks: [mark] }, [block('p1-p1', 'Attention is what you need.', '注意力就是你要的。')])

  assert.equal(resolved.length, 1, '条目仍然返回')
  assert.equal(resolved[0].anchor, 'stale')
  assert.equal(resolved[0].stale, true)
  assert.equal(resolved[0].orphan, false)
  assert.equal(resolved[0].offset, -1)
  assert.equal(resolved[0].id, mark.id)
  assert.equal(resolved[0].quote, 'Attention is all you need.')
  assert.equal(resolved[0].note, '我的笔记', '笔记文本不许被吞掉')
  assert.equal(resolved[0].color, 'pink')
  assert.equal(resolved[0].createdAt, mark.createdAt)

  // 块里根本没这段话(空块)同样是 stale,不是 orphan。
  assert.equal(resolveMarks({ marks: [mark] }, [block('p1-p1', '', '')])[0].anchor, 'stale')
})

test('验收3:块不存在时标 orphan,条目不删', () => {
  const mark = makeMark({ blockId: 'p9-p9', quote: 'Gone', note: '这条还在' })
  const resolved = resolveMarks({ marks: [mark] }, [block('p1-p1', 'Attention')])

  assert.equal(resolved.length, 1, '块没了也不删条目')
  assert.equal(resolved[0].anchor, 'orphan')
  assert.equal(resolved[0].orphan, true)
  assert.equal(resolved[0].stale, false, 'orphan 与 stale 互斥')
  assert.equal(resolved[0].offset, -1)
  assert.equal(resolved[0].note, '这条还在')

  // 整篇没有块列表(旧产物 / MinerU 降级)时,全部划线都是孤儿 —— 仍然一条不少。
  assert.deepEqual(resolveMarks({ marks: [mark] }, []).map(entry => entry.anchor), ['orphan'])
  assert.deepEqual(resolveMarks({ marks: [mark] }, null).map(entry => entry.orphan), [true])
})

test('同一段里重复出现的原话靠 prefix/suffix 消歧,消不了退回第一处(仍算命中)', () => {
  const source = 'Alpha target Beta target Gamma'
  const first = source.indexOf('target')
  const second = source.indexOf('target', first + 1)
  assert.ok(first >= 0 && second > first, '夹具里确实有两处')
  const blocks = [block('p1-p1', source)]

  const atFirst = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'target', prefix: 'Alpha ', suffix: ' Beta' })] }, blocks)
  assert.equal(atFirst[0].anchor, 'exact')
  assert.equal(atFirst[0].offset, first)

  const atSecond = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'target', prefix: 'Beta ', suffix: ' Gamma' })] }, blocks)
  assert.equal(atSecond[0].anchor, 'exact')
  assert.equal(atSecond[0].offset, second)

  // 🔴 消歧失败**不算 stale**:原话确实还在这一段里,报"译文已改"是假话;
  // 而且 T19 的高亮是块级的,块内精确到哪一处不影响用户看到的结论。退回第一处即可。
  const ambiguous = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'target' })] }, blocks)
  assert.equal(ambiguous[0].anchor, 'exact', '重复命中不是"已改"')
  assert.equal(ambiguous[0].offset, first, '消歧不了时退回第一处')

  // 一侧上下文对不上也一样:只影响块内定位精度,不影响这条划线还算不算命中。
  const wrongPrefix = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'target', prefix: 'Gamma ' })] }, blocks)
  assert.equal(wrongPrefix[0].anchor, 'exact')
  assert.equal(wrongPrefix[0].offset, first)

  // 真正判 stale 的只有"这句原话在块里根本不存在"。
  const gone = resolveMarks({ marks: [makeMark({ blockId: 'p1-p1', quote: 'target', prefix: 'Alpha ' })] },
    [block('p1-p1', 'Alpha replaced Beta replaced Gamma')])
  assert.equal(gone[0].anchor, 'stale')
  assert.equal(gone[0].offset, -1)
})

test('resolveMarks:按块在文档中的顺序排序,同块内 stale 排在命中的之后', () => {
  const blocks = [block('p1-p1', 'First block.'), block('p2-p1', 'Second block.'), block('p3-p1', 'Third block.')]
  const marks = [
    makeMark({ blockId: 'p3-p1', quote: 'Third' }),
    makeMark({ blockId: 'p1-p1', quote: 'nope' }),          // stale,排在本块命中的之后
    makeMark({ blockId: 'p2-p1', quote: 'Second' }),
    makeMark({ blockId: 'p1-p1', quote: 'First' }),
    makeMark({ blockId: 'gone', quote: 'First' }),          // orphan,统一排最后
  ]
  const resolved = resolveMarks({ marks }, blocks)

  assert.deepEqual(resolved.map(entry => [entry.blockId, entry.anchor]), [
    ['p1-p1', 'exact'],
    ['p1-p1', 'stale'],
    ['p2-p1', 'exact'],
    ['p3-p1', 'exact'],
    ['gone', 'orphan'],
  ])
  // 纯函数:入参不被改动。
  assert.equal(marks.length, 5)
  assert.equal(blocks[0].zh, '')
})

test('resolveMarks:缺字段 / 多余字段 / 坏条目一律降级,不抛错', () => {
  const store = {
    schemaVersion: 1,
    marks: [
      null,
      42,
      [],
      'nope',
      { blockId: 'p1-p1' },                                        // 只有 blockId
      { blockId: 'p1-p1', quote: 'Attention', color: 'chartreuse', extra: 'drop me', nested: { a: 1 } },
    ],
    // 顶层多余字段(将来的版本写的)不该影响解析。
    somethingElse: true,
  }
  const resolved = resolveMarks(store, [block('p1-p1', 'Attention is all you need.')])

  assert.equal(resolved.length, 2, '四条坏条目被跳过,两条好条目留下')
  // 按 quote 找,不按位置 —— 顺序是另一条用例的事,这里只看形状。
  const bare = resolved.find(entry => entry.quote === '')
  const rich = resolved.find(entry => entry.quote === 'Attention')
  assert.ok(bare !== undefined && rich !== undefined)

  // 形状收口:多余字段不进结果,缺字段补成空串。
  assert.deepEqual(Object.keys(rich),
    ['id', 'blockId', 'quote', 'prefix', 'suffix', 'color', 'note', 'gloss', 'createdAt', 'offset', 'anchor', 'stale', 'orphan'])
  assert.deepEqual([bare.id, bare.prefix, bare.suffix, bare.note, bare.gloss, bare.createdAt], ['', '', '', '', '', ''])
  // 空原话定位不到,于是这条是 stale —— 但它**仍然返回**,不被当成坏条目丢掉。
  assert.equal(bare.anchor, 'stale')
  assert.equal(bare.offset, -1)
  assert.equal(bare.color, DEFAULT_READER_COLOR, '缺颜色落到兜底色')
  assert.equal(rich.color, DEFAULT_READER_COLOR, 'chartreuse 不是四色之一')
  assert.equal(rich.anchor, 'exact')
  assert.equal('extra' in rich, false, '多余字段不进结果')
  assert.equal('nested' in rich, false)

  // 顶层不是对象 / marks 不是数组 —— 都是空,不抛错。
  assert.deepEqual(resolveMarks(null, []), [])
  assert.deepEqual(resolveMarks({}, []), [])
  assert.deepEqual(resolveMarks({ marks: 'nope' }, []), [])
})

test('验收6:文件缺失 / JSON 坏 / 顶层不是对象都读作空,不抛错', async t => {
  const { dir, path } = await scratch(t)

  assert.equal(await readReaderStore(path), null, '文件不存在')
  assert.equal(await readReaderStore(join(dir, 'never', 'nested.reader.json')), null, '目录都不存在')

  await writeFile(path, '{ "marks": [ ', 'utf8')
  assert.equal(await readReaderStore(path), null, 'JSON 坏了')

  for (const bad of ['null', '[1,2]', '"text"', '42']) {
    await writeFile(path, bad, 'utf8')
    assert.equal(await readReaderStore(path), null, '顶层是 ' + bad + ' 不算对象')
  }

  await writeFile(path, JSON.stringify({ schemaVersion: 1, marks: [] }), 'utf8')
  assert.deepEqual(await readReaderStore(path), { schemaVersion: 1, marks: [] })

  // "读作空"在解析层也要成立:坏文件不该让整篇的笔记都取不到。
  const blocks = [block('p1-p1', 'Attention is all you need.')]
  await writeFile(path, '{ oops', 'utf8')
  assert.deepEqual(resolveMarks(await readReaderStore(path), blocks), [])
  // 🔴 但**写**不能沿用那个降级结果:文件读不出来时写进去,就是把原先的划线整份换掉。
  await assert.rejects(
    writeReaderStore(path, { marks: [makeMark({ blockId: 'p1-p1', quote: 'Attention' })] }),
    /不是合法 JSON/,
  )
  assert.equal(await readFile(path, 'utf8'), '{ oops', '被拒绝的写入不改动原文件')
  // 文件恢复正常之后才写得进去。
  await writeFile(path, JSON.stringify({ schemaVersion: 1, marks: [] }), 'utf8')
  await writeReaderStore(path, { marks: [makeMark({ blockId: 'p1-p1', quote: 'Attention' })] })
  assert.equal(resolveMarks(await readReaderStore(path), blocks).length, 1, '写完又能读回来')
})

test('写入侧读法:不存在与读不懂必须分开,读不懂的文件不许覆盖', async t => {
  const { dir, path } = await scratch(t)

  assert.equal(await readReaderStoreForWrite(path), null, '文件不存在 = 可以创建')
  assert.equal(await readReaderStoreForWrite(join(dir, 'never', 'nested.reader.json')), null, '目录都不存在')
  await writeFile(path, '   ', 'utf8')
  assert.equal(await readReaderStoreForWrite(path), null, '空文件与"还没有"同义')

  await writeFile(path, '{ "marks": [ ', 'utf8')
  await assert.rejects(readReaderStoreForWrite(path), /不是合法 JSON/)
  await writeFile(path, '[]', 'utf8')
  await assert.rejects(readReaderStoreForWrite(path), /顶层不是对象/)
  await writeFile(path, JSON.stringify({ marks: 'nope' }), 'utf8')
  await assert.rejects(readReaderStoreForWrite(path), /marks 不是数组/)

  // 未来版本:读侧照旧把它交给 UI(字段只增不减,读得出来的部分该显示),
  // 写侧必须拒绝 —— 写回去就是拿旧结构盖新结构。
  const future = JSON.stringify({ schemaVersion: 2, marks: [] })
  await writeFile(path, future, 'utf8')
  assert.deepEqual(await readReaderStore(path), { schemaVersion: 2, marks: [] }, '读侧不因为版本新就装看不见')
  await assert.rejects(readReaderStoreForWrite(path), /schemaVersion/)
  await assert.rejects(writeReaderStore(path, { marks: [] }), /schemaVersion/)
  assert.equal(await readFile(path, 'utf8'), future, '被拒绝的写入不改动原文件')

  // 正常版本照写。
  await writeFile(path, JSON.stringify({ schemaVersion: 1, marks: [] }), 'utf8')
  await writeReaderStore(path, { marks: [makeMark({ blockId: 'p1-p1', quote: 'Attention' })] })
  assert.equal((await readReaderStoreForWrite(path)).marks.length, 1)
})

test('验收5:写盘走临时文件 + 原子替换,不留临时文件', async t => {
  const { dir, path } = await scratch(t)
  const mark = makeMark({ blockId: 'p1-p1', quote: 'Attention', note: '笔记' })
  const seen = []

  const body = await writeReaderStore(path, { marks: [mark], ignored: 'dropped' }, {
    replace: async (temporary, target) => {
      seen.push({ temporary, target })
      // 替换前临时文件必须已经写好且内容完整 —— 半截文件绝不会被换上去。
      assert.equal(await exists(temporary), true)
      assert.deepEqual(JSON.parse(await readFile(temporary, 'utf8')), { schemaVersion: 1, marks: [mark] })
      await rename(temporary, target)
    },
  })

  assert.equal(seen.length, 1, '替换恰好调用一次')
  assert.equal(seen[0].target, path)
  const temporary = seen[0].temporary
  assert.notEqual(temporary, path)
  assert.ok(temporary.startsWith(path + '.'), '临时文件与目标同目录同前缀')
  assert.ok(temporary.endsWith('.tmp'))
  assert.match(temporary.slice(path.length + 1), /^\d+\.\d+\.\d+\.tmp$/, '临时名带 pid、时间戳与序号（序号是同毫秒并发的唯一区分，见 D125）')
  assert.deepEqual(body, { schemaVersion: 1, marks: [mark] })
  assert.deepEqual(await readdir(dir), ['paper.reader.json'], '临时文件不残留')
  assert.deepEqual(await readReaderStore(path), { schemaVersion: 1, marks: [mark] })

  // 不给 options 时走真实的 replaceStateFile —— 这条是默认路径的端到端回归。
  await writeReaderStore(path, { marks: [] })
  assert.deepEqual(await readReaderStore(path), { schemaVersion: 1, marks: [] })
  assert.deepEqual(await readdir(dir), ['paper.reader.json'])
})

test('验收5:替换失败时不留半截文件,原有文件也不被改坏', async t => {
  const { dir, path } = await scratch(t)
  const old = makeMark({ blockId: 'p1-p1', quote: 'Old', note: '旧笔记' })
  await writeReaderStore(path, { marks: [old] })
  const before = await readFile(path, 'utf8')

  const locked = Object.assign(new Error('EPERM: 文件被占用'), { code: 'EPERM' })
  await assert.rejects(
    writeReaderStore(path, { marks: [makeMark({ blockId: 'p1-p1', quote: 'New' })] }, { replace: async () => { throw locked } }),
    /文件被占用/,
  )

  assert.equal(await readFile(path, 'utf8'), before, '目标文件仍是上一次的完整内容')
  assert.deepEqual(await readdir(dir), ['paper.reader.json'], '失败时把临时文件删干净')
})

test('writeReaderStore:store 读不出来时写空 marks,并自动建目录', async t => {
  const root = tempRoot(t, 'dsh-paper-reader-store-')
  const path = join(root, 'analysis', 'paper.reader.json')

  for (const store of [null, undefined, {}, { marks: 'nope' }]) {
    const body = await writeReaderStore(path, store)
    assert.deepEqual(body, { schemaVersion: READER_SCHEMA_VERSION, marks: [] })
    assert.deepEqual(await readReaderStore(path), { schemaVersion: 1, marks: [] })
  }
})

test('summarizeNotes:按原文顺序汇总,孤儿排最后,只划线没笔记的也在', () => {
  const blocks = [block('p1-p1', 'First block.'), block('p2-p1', 'Second block.')]
  const marks = [
    makeMark({ blockId: 'p2-p1', quote: 'Second', note: '第二条' }),
    makeMark({ blockId: 'gone', quote: 'Second', note: '孤儿' }),
    makeMark({ blockId: 'p1-p1', quote: 'First', note: '' }),
  ]
  const resolved = resolveMarks({ marks }, blocks)
  const summary = summarizeNotes(resolved, blocks)

  assert.deepEqual(summary.map(entry => entry.note), ['', '第二条', '孤儿'])
  assert.deepEqual(summary.map(entry => entry.blockId), ['p1-p1', 'p2-p1', 'gone'])
  // 返回的就是解析结果里的那些条目对象本身(同一批数据,只换了顺序)。
  assert.equal(new Set(summary).size, resolved.length)
  const byId = list => [...list].map(entry => entry.id).sort()
  assert.deepEqual(byId(summary), byId(resolved))

  // 空输入不抛错。
  assert.deepEqual(summarizeNotes(null, blocks), [])
  assert.deepEqual(summarizeNotes([], null), [])
})

test('验收4(D21):用户内容绝不进 state.json / manifest —— 用 import 清单钉死', async () => {
  const source = readFileSync(new URL('../lib/reader-store.js', import.meta.url), 'utf8')

  // 只允许这五个 import:多一个写宿主状态或 manifest 的入口,这条就红。
  // 🔴 白名单,不是"看一眼觉得没问题"。`./inline-html.js` 是纯文本函数(判命中时折屏上那份字),
  // 不碰状态也不碰 manifest;真要多一个能写宿主状态的入口,这条必须红。
  // `./json-store.js` 是共用的写前判据(只读文件、只解析 JSON),自己不带写入面。
  const specifiers = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1])
  assert.deepEqual(specifiers, ['node:crypto', 'node:fs/promises', 'node:path', './inline-html.js', './json-store.js', './portable.js', './storage.js'])
  // 从 storage 只拿原子替换工具,不拿 repository —— 状态库是**可淘汰缓存**,用户内容进去就有被清风险。
  // 按字符串切,不用正则 —— 这里要的是"这行导入了什么",正则转义只会给断言加噪声。
  const importedFrom = specifier => {
    const tail = source.indexOf(`} from '${specifier}'`)
    assert.ok(tail > 0, `源码里没有从 ${specifier} 的具名导入`)
    const head = source.lastIndexOf('import {', tail) + 'import {'.length
    return source.slice(head, tail).split(',').map(name => name.trim())
  }
  assert.deepEqual(importedFrom('./storage.js'), ['replaceStateFile'])
  // 从共用判据只拿"写前能不能覆盖"这件事。
  assert.deepEqual(importedFrom('./json-store.js'), ['assertReplaceableFile', 'isPlainObject'])
  // 从 portable 只拿路径解析,不拿任何 manifest 写函数。
  assert.deepEqual(importedFrom('./portable.js'), ['documentPaths', 'hydrateDocument'])
  assert.equal(/writeDocumentManifest|writePortableManifest|PaperRepository/.test(source), false)

  // 导出面里也没有任何"写状态 / 写 manifest"的函数。
  const reader = await import('../lib/reader-store.js')
  const exported = Object.keys(reader)
  const forbidden = exported.filter(name => /state|manifest|repository|metadata/i.test(name))
  assert.deepEqual(forbidden, [], '不该导出: ' + forbidden.join(', '))
  assert.ok(exported.includes('readReaderStore') && exported.includes('writeReaderStore'),
    '读写只落在自己的 .reader.json 上')
})
