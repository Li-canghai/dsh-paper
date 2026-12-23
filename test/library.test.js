/**
 * 全局文献库数据层(L1):库级 `library.json` 与篇级 `analysis/<主名>.item.json`。
 *
 * 风险点,每条都有用例:
 *   1. 库列表要同时覆盖热 state.documents **与冷 archive** —— 冷记录可能是非 sidecar,
 *      `itemPathOf` 必须返回 '' 而不是抛(D101),否则一篇冷记录就让整个库列表 500;
 *   2. 两份文件都是**用户数据**,绝不进 `state.json`(D37)—— 用 import 清单断言钉死,不靠注释;
 *   3. 读侧一律降级不抛,但**未来版本**是个例外:那是"读不懂的用户数据",静默当空库等于骗人;
 *   4. 写侧不许覆盖损坏或未来版本的原文件(D39 的 corrupt 不覆盖 / future 拒绝写);
 *   5. 标签超限**整条丢弃**不截半条,去重大小写不敏感;
 *   6. `normalizeItem` / `defaultItem` 是确定性纯函数 —— 不看时钟,否则"最近加入"排序会永远
 *      把没标记过的论文顶在最前面。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { libraryAssetsDir, tempRoot } from './helpers.mjs'
import { storePathsOf } from '../lib/store-paths.js'
import {
  DEFAULT_SORT,
  ITEM_SCHEMA_VERSION,
  ITEM_SUFFIX,
  LIBRARY_FILE_NAME,
  LIBRARY_SCHEMA_VERSION,
  MAX_CATEGORIES,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_ITEM,
  READ_STATUSES,
  SORT_MODES,
  defaultItem,
  yearOf,
  emptyLibrary,
  itemPathOf,
  libraryPathOf,
  normalizeItem,
  readItem,
  readLibrary,
  removeCategory,
  setPinned,
  setTrashed,
  upsertCategory,
  writeItem,
  writeLibrary,
} from '../lib/library.js'

/**
 * 库视图 / 条目视图的**完整形状**。
 *
 * 断言「形状固定」的用例一律走这两个工厂，于是加字段时只改这里一处。严格性不变：
 * `assert.deepEqual` 两侧比对全部自有键，实现多出或漏掉一个字段都会红。
 */
function libraryShape(over = {}) {
  return { schemaVersion: LIBRARY_SCHEMA_VERSION, categories: [], hidden: [], pinned: [], sort: DEFAULT_SORT, collections: [], savedSearches: [], tagColors: [], showSubcollections: false, collectionsMigrated: false, ...over }
}
function itemShape(over = {}) {
  return {
    schemaVersion: ITEM_SCHEMA_VERSION,
    starred: false,
    pinned: false,
    status: 'unread',
    tags: [],
    added: '',
    lastOpened: null,
    progress: null,
    trashed: false,
    trashedAt: null,
    ...over,
  }
}

const exists = async path => access(path).then(() => true, () => false)

/** 一个临时 runtime 目录 + 它的库文件路径。 */
function scratchLibrary(t) {
  const root = tempRoot(t, 'dsh-paper-library-')
  return { root, path: libraryPathOf(root) }
}

/**
 * 一个临时论文目录 + 它的条目文件路径。
 *
 * 条目路径一律走 `itemPathOf` 现算,不手拼 —— 手拼等于把被测的路径规则复制一份进夹具,
 * 规则改了两边一起错,用例照样绿。
 */
async function scratchItem(t, { name = 'paper.pdf' } = {}) {
  const root = tempRoot(t, 'dsh-paper-item-')
  const runtimeRoot = join(root, 'runtime')
  const id = 'a'.repeat(64)
  // D127：资产（含条目）在 runtime 的 library/<id>/，pdfPath 指向 runtime 里的 PDF 副本。
  const assetsDir = libraryAssetsDir(root, id)
  const pdfPath = join(assetsDir, name)
  await mkdir(assetsDir, { recursive: true })
  await writeFile(pdfPath, '%PDF-1.7 library fixture')
  const document = {
    id,
    pdfName: name,
    pdfPath,
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: `${name.replace(/\.pdf$/i, '')}.md`,
      outlinePath: `${name.replace(/\.pdf$/i, '')}.outline.md`,
      manifestPath: `${name.replace(/\.pdf$/i, '')}.dsh-paper.json`,
    },
  }
  const path = itemPathOf(runtimeRoot, document)
  assert.notEqual(path, '', '夹具本身必须定位得到条目文件')
  // 顺手把目录建出来:用例要往这个路径上直接写坏文件,而 writeItem 自己会建目录。
  await mkdir(dirname(path), { recursive: true })
  return { root, runtimeRoot, pdfPath, document, path }
}

test('常量:文件名、后缀、上限与状态表都是导出的,且取值就是落盘的值', () => {
  assert.equal(LIBRARY_FILE_NAME, 'library.json')
  assert.equal(ITEM_SUFFIX, '.item.json')
  assert.equal(LIBRARY_SCHEMA_VERSION, 2)
  assert.equal(ITEM_SCHEMA_VERSION, 1)
  assert.deepEqual([...READ_STATUSES], ['unread', 'reading', 'read'])
  assert.equal(MAX_TAGS_PER_ITEM, 20)
  assert.equal(MAX_TAG_LENGTH, 32)
  assert.equal(MAX_CATEGORIES, 50)
  assert.ok(Object.isFrozen(READ_STATUSES), '状态表是常量,不该被调用方就地改掉')
  assert.ok(SORT_MODES.includes(DEFAULT_SORT), '兜底排序必须是 SORT_MODES 之一')
  // 年份的两个方向是**两个值**（落盘就是这个值），不是「一个值 + 一个方向字段」。
  assert.deepEqual([...SORT_MODES], ['added', 'title', 'opened', 'year-desc', 'year-asc'])
})

test('yearOf:取第一段四位数字,认不出按「没有年份」返回 null', () => {
  // 库里存的是书目字段原文：`2017` / `2017-06` / `2017年` / 带前缀的写法都见过。
  assert.equal(yearOf('2017'), 2017)
  assert.equal(yearOf('2017-06'), 2017)
  assert.equal(yearOf('2017年'), 2017)
  assert.equal(yearOf('c. 1998'), 1998)
  // 「没有年份」是 null，不是 0 —— 0 会被排到所有论文前面去。
  assert.equal(yearOf(''), null)
  assert.equal(yearOf(null), null)
  assert.equal(yearOf(undefined), null)
  assert.equal(yearOf('n/a'), null)
})

test('libraryPathOf:落在 runtime 根下,文件名就是 LIBRARY_FILE_NAME', async t => {
  const { root } = scratchLibrary(t)
  assert.equal(libraryPathOf('C:\\rt'), join('C:\\rt', LIBRARY_FILE_NAME))
  assert.equal(libraryPathOf(root), join(root, LIBRARY_FILE_NAME))
  assert.equal(libraryPathOf(root).slice(root.length + 1), LIBRARY_FILE_NAME)
})

test('emptyLibrary:空库形状固定,且每次都是新对象', () => {
  assert.deepEqual(emptyLibrary(), libraryShape())
  const first = emptyLibrary()
  const second = emptyLibrary()
  assert.notEqual(first, second, '每次新建,调用方在它上面加分类不该串到别人手里')
  first.categories.push('x')
  assert.deepEqual(second.categories, [], '改一个不影响另一个')
  assert.deepEqual(emptyLibrary().categories, [])
})

test('验收:readLibrary 对缺失 / 空文件 / 坏 JSON / 顶层是数组 / 顶层是 null 一律空库且不抛', async t => {
  const { root, path } = scratchLibrary(t)
  const empty = libraryShape()

  assert.deepEqual(await readLibrary(path), empty, '文件不存在')
  assert.deepEqual(await readLibrary(join(root, 'never', 'nested.json')), empty, '目录都不存在')
  assert.deepEqual(await readLibrary(root), empty, '路径是个目录')

  for (const text of ['', '   ', '\n', '{ "categories": [ ', '[1,2]', 'null', '"text"', '42', 'true']) {
    await writeFile(path, text, 'utf8')
    assert.deepEqual(await readLibrary(path), empty, '内容为 ' + JSON.stringify(text) + ' 时读作空库')
  }

  // 顶层是对象但字段全是坏的:逐条降级,不抛。
  await writeFile(path, JSON.stringify({ schemaVersion: 1, categories: 'nope', sort: 'nope', extra: 1 }), 'utf8')
  assert.deepEqual(await readLibrary(path), empty)
  await writeFile(path, JSON.stringify({ schemaVersion: 1, categories: ['a', 7, '', null, 'a', 'b'] }), 'utf8')
  assert.deepEqual(await readLibrary(path), libraryShape({ categories: ['a', 'b'] }))
})

test('验收:writeLibrary 走临时文件 + 原子替换,不留临时文件', async t => {
  const { root, path } = scratchLibrary(t)
  const seen = []

  const body = await writeLibrary(path, { categories: [' 读过的 ', 'AI', 'ai'], sort: 'title' }, {
    replace: async (temporary, target) => {
      seen.push({ temporary, target })
      // 替换前临时文件必须已经写好且内容完整 —— 半截文件绝不会被换上去。
      assert.equal(await exists(temporary), true)
      assert.deepEqual(JSON.parse(await readFile(temporary, 'utf8')), libraryShape({ categories: ['读过的', 'AI'], sort: 'title' }))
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
  assert.deepEqual(body, libraryShape({ categories: ['读过的', 'AI'], sort: 'title' }))
  assert.deepEqual(await readdir(root), [LIBRARY_FILE_NAME], '临时文件不残留')
  assert.deepEqual(await readLibrary(path), body, '写完能原样读回来')

  // 不给 options 时走真实的 replaceStateFile —— 这条是默认路径的端到端回归。
  await writeLibrary(path, emptyLibrary())
  assert.deepEqual(await readdir(root), [LIBRARY_FILE_NAME])
  assert.deepEqual(await readLibrary(path), emptyLibrary())
})

test('验收:替换失败时不留半截文件,原有文件也不被改坏', async t => {
  const { root, path } = scratchLibrary(t)
  await writeLibrary(path, { categories: ['旧分类'] })
  const before = await readFile(path, 'utf8')

  const locked = Object.assign(new Error('EPERM: 文件被占用'), { code: 'EPERM' })
  await assert.rejects(
    writeLibrary(path, { categories: ['新分类'] }, { replace: async () => { throw locked } }),
    /文件被占用/,
  )

  assert.equal(await readFile(path, 'utf8'), before, '目标文件仍是上一次的完整内容')
  assert.deepEqual(await readdir(root), [LIBRARY_FILE_NAME], '失败时把临时文件删干净')
})

test('验收(D39):future 拒绝写、corrupt 不覆盖,两种情形下原文件一字不动', async t => {
  const { path } = scratchLibrary(t)

  // 未来版本:读**抛错**(有一份读不懂的用户数据,静默当空库等于骗人),写也拒绝。
  const future = JSON.stringify({ schemaVersion: LIBRARY_SCHEMA_VERSION + 1, categories: ['未来'], sort: 'title' })
  await writeFile(path, future, 'utf8')
  await assert.rejects(readLibrary(path), /schemaVersion 比本插件认识的更新/)
  await assert.rejects(writeLibrary(path, emptyLibrary()), /schemaVersion 比本插件认识的更新/)
  assert.equal(await readFile(path, 'utf8'), future, '未来版本的原文件不许被覆盖')

  // 损坏:读作空库(不抛),但写拒绝 —— 那份文件可能只是这一刻读不出来。
  for (const broken of ['{ "categories": [ ', '[1,2]', 'null']) {
    await writeFile(path, broken, 'utf8')
    assert.deepEqual(await readLibrary(path), emptyLibrary(), '损坏 → 空库')
    await assert.rejects(writeLibrary(path, emptyLibrary()), /已停止写入以保留原文件/)
    assert.equal(await readFile(path, 'utf8'), broken, '损坏的原文件不许被覆盖')
  }

  // 空文件与不存在的文件都不算损坏,照写。
  await writeFile(path, '   \n', 'utf8')
  assert.deepEqual(await writeLibrary(path, { categories: ['a'] }), libraryShape({ categories: ['a'] }))
  await writeFile(path, '', 'utf8')
  assert.deepEqual(await writeLibrary(path, emptyLibrary()), emptyLibrary())
  assert.deepEqual(await writeLibrary(path, emptyLibrary()), emptyLibrary(), '目标文件不存在同样放行')

  // 没有版本号 / 版本号不是正整数:按当前版本读(glossary.js:91 同口径),读写都放行。
  for (const legacy of [{ categories: ['手工建的'] }, { schemaVersion: 0, categories: ['手工建的'] }, { schemaVersion: '1', categories: ['手工建的'] }]) {
    await writeFile(path, JSON.stringify(legacy), 'utf8')
    assert.deepEqual(await readLibrary(path), libraryShape({ categories: ['手工建的'] }))
    await writeLibrary(path, { categories: ['写回的'] })
  }
})

test('验收(D101):itemPathOf 对非 sidecar 文档返回空串,绝不抛', async t => {
  const { root, runtimeRoot } = await scratchItem(t)
  // 冷记录(compact 驱逐过去的)可能是侧车重构之前的形状:没有 artifact,或 artifact 不是 sidecar。
  const cold = [
    { id: 'a'.repeat(64), pdfPath: join(root, 'papers', 'paper.pdf') },
    { id: 'a'.repeat(64), pdfPath: join(root, 'papers', 'paper.pdf'), artifact: { kind: 'legacy' } },
    { id: 'a'.repeat(64), pdfPath: join(root, 'papers', 'paper.pdf'), artifact: null },
    { id: 'a'.repeat(64), pdfPath: join(root, 'papers', 'paper.pdf'), markdownPath: join(root, 'papers', 'analysis', 'paper.md') },
  ]
  for (const document of cold) assert.equal(itemPathOf(runtimeRoot, document), '', JSON.stringify(document))

  // 连形状都不对时同样是空串,不是异常。
  for (const bad of [null, undefined, 42, 'text', [], true, () => {}]) assert.equal(itemPathOf(runtimeRoot, bad), '')

  // sidecar 但路径本身不合法(越界 / 绝对路径 / 缺字段):documentPaths 会抛,这里接住。
  const base = { id: 'a'.repeat(64), pdfPath: join(root, 'papers', 'paper.pdf'), pdfName: 'paper.pdf' }
  const sidecar = artifact => ({ ...base, artifact: { kind: 'sidecar', base: 'pdf-directory', ...artifact } })
  const good = { markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' }
  assert.equal(itemPathOf(runtimeRoot, sidecar({ ...good, markdownPath: '../outside.md' })), '', '路径越界')
  assert.equal(itemPathOf(runtimeRoot, sidecar({ ...good, manifestPath: 'C:/abs/x.json' })), '', '绝对路径')
  assert.equal(itemPathOf(runtimeRoot, sidecar({ ...good, outlinePath: undefined })), '', '缺字段')
  assert.equal(itemPathOf(runtimeRoot, sidecar({})), '', 'artifact 里什么都没有')
  // 合法的 sidecar 用冻结 pdfName 定位到 runtime 的 library/<id>/（D127），与 pdfPath 无关。
  assert.equal(itemPathOf(runtimeRoot, { ...base, artifact: { kind: 'sidecar', base: 'pdf-directory', ...good } }), join(libraryAssetsDir(root, 'a'.repeat(64)), 'paper.item.json'), '合法的 sidecar 照常定位')
})

test('验收:篇级 item.json 落在 runtime library/<id>/<主名>.item.json,与 storePathsOf 同规则', async t => {
  const { root, runtimeRoot } = await scratchItem(t)
  const id = 'a'.repeat(64)
  // 路径规则与 storePathsOf 同源：主名取冻结 pdfName 剥 .pdf，落在 runtime library/<id>/。
  const expected = name => join(libraryAssetsDir(root, id), `${String(name ?? '').replace(/\.pdf$/i, '') || 'document'}.item.json`)

  const at = (pdfName, pdfPath = join(root, 'papers', 'paper.pdf')) => itemPathOf(runtimeRoot, {
    id,
    pdfName,
    pdfPath,
    artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'x.md', outlinePath: 'x.outline.md', manifestPath: 'x.dsh-paper.json' },
  })

  // 主名含点只剥最后一个扩展名;扩展名大小写不敏感;非 .pdf 的名字原样当主名。
  assert.equal(at('my.paper.pdf'), expected('my.paper.pdf'))
  assert.equal(at('PAPER.PDF'), expected('PAPER.PDF'))
  assert.equal(at('noext'), expected('noext'))
  // pdfName 缺失或为空 → 主名退回 'document'（storePathsOf 的 stemOf 对空串的兜底）。
  assert.equal(at(undefined), expected(''))
  assert.equal(at(''), expected(''))
  // 非字符串 pdfName：String() 后不剥扩展名，直接当主名（stemOf 对非字符串的真实行为）。
  assert.equal(at(42), join(libraryAssetsDir(root, id), '42.item.json'))

  // 🔴 夹具是**未 hydrate** 的相对形态:必须先 hydrate,直接读 document.markdownPath 只会拿到 undefined。
  const relative = {
    id,
    pdfName: 'paper.pdf',
    pdfPath: join(root, 'papers', 'paper.pdf'),
    artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
  }
  assert.equal(relative.markdownPath, undefined, '夹具本身必须是未 hydrate 的相对形态')
  assert.equal(itemPathOf(runtimeRoot, relative), expected('paper.pdf'))
})

test('验收:用户内容绝不进 state.json —— 条目是独立 JSON,不进 state.json(D37)', async t => {
  const { root, runtimeRoot, document, path } = await scratchItem(t)

  await writeItem(path, { starred: true, tags: ['核心'] })
  // D127 后条目进 runtime 的 library/<id>/,但**仍是独立 JSON**,不进 state.json(D37 的本意)。
  assert.equal(path.startsWith(runtimeRoot), true, '条目文件在 runtime 的 library/ 下')
  assert.equal(path.endsWith(ITEM_SUFFIX), true, '是独立的 item.json,不是 state.json 的字段')
  assert.equal(await exists(join(runtimeRoot, 'state.json')), false, '这里根本没有 state.json')

  const libraryRoot = tempRoot(t, 'dsh-paper-library-')
  await writeLibrary(libraryPathOf(libraryRoot), { categories: ['读过的'] })
  assert.deepEqual(await readdir(libraryRoot), [LIBRARY_FILE_NAME], 'runtime 下只有库文件')
  assert.equal(itemPathOf(runtimeRoot, document), path, '写完之后定位规则不变')
})

test('readItem:缺失 / 坏 JSON / 顶层不是对象一律读作默认条目,不抛', async t => {
  const { path } = await scratchItem(t)
  const fallback = defaultItem()

  assert.deepEqual(await readItem(path), fallback, '文件不存在')
  assert.deepEqual(await readItem(join(dirname(path), 'never', 'x.item.json')), fallback, '目录都不存在')

  for (const text of ['', '   ', '{ "tags": [ ', '[1,2]', 'null', '"text"', '42', 'true']) {
    await writeFile(path, text, 'utf8')
    assert.deepEqual(await readItem(path), fallback, '内容为 ' + JSON.stringify(text) + ' 时读作默认条目')
  }

  await writeFile(path, JSON.stringify({ schemaVersion: 1, status: 'reading', tags: ['a'], extra: 1 }), 'utf8')
  assert.deepEqual(await readItem(path), { ...fallback, status: 'reading', tags: ['a'] })

  // 未来版本在条目侧**不抛**:逐篇的小信封,认得出来的字段就该显示出来(写侧仍然拒绝)。
  const future = JSON.stringify({ schemaVersion: ITEM_SCHEMA_VERSION + 1, starred: true, tags: ['未来'] })
  await writeFile(path, future, 'utf8')
  assert.deepEqual(await readItem(path), { ...fallback, starred: true, tags: ['未来'] })
  await assert.rejects(writeItem(path, defaultItem()), /schemaVersion 比本插件认识的更新/)
  assert.equal(await readFile(path, 'utf8'), future, '未来版本的原条目不许被覆盖')
})

test('defaultItem:确定性 —— 不看时钟,否则"最近加入"会把没标记过的论文永远顶在最前面', () => {
  const first = defaultItem()
  const second = defaultItem()
  assert.deepEqual(first, second)
  assert.notEqual(first, second, '每次新建')
  assert.deepEqual(first, itemShape())
  assert.equal(normalizeItem(null).added, '', 'normalizeItem 同样不发明时间戳')
  assert.deepEqual(normalizeItem(undefined), first)
  assert.deepEqual(normalizeItem(42), first)
  assert.deepEqual(normalizeItem([]), first)
})

test('writeItem / readItem:added 由写侧盖章,重复保存不刷新', async t => {
  const { path } = await scratchItem(t)

  const body = await writeItem(path, { starred: true, status: 'reading', tags: ['AI'] })
  assert.ok(!Number.isNaN(Date.parse(body.added)), '第一次落盘时盖上 added')
  assert.equal(body.schemaVersion, ITEM_SCHEMA_VERSION)
  assert.deepEqual(await readItem(path), body, '写完能原样读回来')

  // 第二次写:added 原样保留,别的字段照改。
  const again = await writeItem(path, { ...body, status: 'read' })
  assert.equal(again.added, body.added, '重复保存不会把入库时间越改越新')
  assert.equal(again.status, 'read')

  // 显式给的 added 也保留(导入历史库时用得上)。
  const kept = await writeItem(path, { ...body, added: '2020-01-02T03:04:05.000Z' })
  assert.equal(kept.added, '2020-01-02T03:04:05.000Z')

  // 目标目录不存在时自动建(第一篇论文还没有 analysis/ 目录)。
  const fresh = join(dirname(path), 'nested', 'x.item.json')
  const created = await writeItem(fresh, { tags: ['新篇'] })
  assert.equal(created.added !== '', true, '新篇同样盖章')
  assert.deepEqual(await readItem(fresh), created)
  assert.deepEqual(await readdir(dirname(fresh)), ['x.item.json'], '临时文件不残留')
})

/**
 * 回归：同一毫秒里对**同一个文件**的两次写必须各拿各的临时名。
 *
 * 真浏览器实测报过 `ENOENT ... rename`：临时名一度只带 pid + 毫秒，两次并发写算出**同一个**
 * 名字，第一次 rename 把它搬走、第二次就没有源了。时钟在这里**冻住**，好让这条用例与真实时序
 * 无关 —— 否则它只在「刚好同毫秒」时才红。
 */
test('回归:同一毫秒的并发写各拿各的临时名,不再 rename ENOENT', async t => {
  const { path } = await scratchItem(t)
  const realNow = Date.now
  Date.now = () => 1_700_000_000_000
  try {
    await Promise.all([
      writeItem(path, { tags: ['a'] }),
      writeItem(path, { tags: ['b'] }),
      writeItem(path, { tags: ['c'] }),
    ])
  } finally {
    Date.now = realNow
  }
  const item = await readItem(path)
  assert.equal(item.tags.length, 1, '三次写都成功（撞名时后两次会抛 ENOENT）')
  assert.deepEqual((await readdir(dirname(path))).sort(), ['paper.item.json', 'paper.pdf'], '不留临时文件')
})

test('writeItem:替换失败时不留半截文件,原条目也不被改坏', async t => {
  const { path } = await scratchItem(t)
  await writeItem(path, { starred: true, tags: ['旧'] })
  const before = await readFile(path, 'utf8')

  const locked = Object.assign(new Error('EBUSY: 文件被占用'), { code: 'EBUSY' })
  await assert.rejects(
    writeItem(path, { starred: false, tags: ['新'] }, { replace: async () => { throw locked } }),
    /文件被占用/,
  )

  assert.equal(await readFile(path, 'utf8'), before, '目标文件仍是上一次的完整内容')
  assert.deepEqual((await readdir(dirname(path))).sort(), ['paper.item.json', 'paper.pdf'], '失败时把临时文件删干净')
})

test('验收:normalizeItem 对未知 status 退回 unread,对非数组 tags 退回空数组', () => {
  for (const status of ['reading', 'read']) assert.equal(normalizeItem({ status }).status, status)
  for (const status of ['done', 'UNREAD', 'Reading', '', null, 42, [], {}, undefined, true]) {
    assert.equal(normalizeItem({ status }).status, 'unread', 'status=' + JSON.stringify(status) + ' 退回 unread')
  }
  for (const tags of ['nope', null, undefined, 42, {}, true, () => {}]) {
    assert.deepEqual(normalizeItem({ tags }).tags, [], 'tags=' + JSON.stringify(tags) + ' 退回空数组')
  }
  assert.deepEqual(normalizeItem({ tags: ['a', null, 7, [], {}, 'b'] }).tags, ['a', 'b'], '数组里的坏条目逐条丢')

  // starred / trashed 严格按 === true 判,别的真值不算数。
  for (const value of ['true', 1, 'yes', {}, [], undefined, null]) {
    assert.equal(normalizeItem({ starred: value }).starred, false, 'starred=' + JSON.stringify(value))
  }
  assert.equal(normalizeItem({ starred: true }).starred, true)

  // pinned 与它们同口径:缺字段 / null / 0 / 'true' 字符串一律读作未置顶,只有 true 才是 true。
  assert.equal(normalizeItem({}).pinned, false, '缺字段即未置顶')
  for (const value of [undefined, null, 0, 'true', 1, 'yes', {}, [], () => {}]) {
    assert.equal(normalizeItem({ pinned: value }).pinned, false, 'pinned=' + JSON.stringify(value))
  }
  assert.equal(normalizeItem({ pinned: true }).pinned, true)

  // 时间字段:能解析的字符串原样保留,其余按"没有"处理。
  assert.equal(normalizeItem({ added: '2024-01-02T03:04:05.000Z' }).added, '2024-01-02T03:04:05.000Z')
  assert.equal(normalizeItem({ added: '2024-01-02' }).added, '2024-01-02')
  for (const added of ['昨天', '', 42, null, undefined, {}, true]) assert.equal(normalizeItem({ added }).added, '')
  assert.equal(normalizeItem({ lastOpened: '2024-01-02' }).lastOpened, '2024-01-02')
  for (const lastOpened of ['昨天', '', 42, null, undefined, {}, true]) {
    assert.equal(normalizeItem({ lastOpened }).lastOpened, null)
  }

  // 幂等:再收口一次结果逐字段相同。多余字段一律不进结果。
  const messy = { schemaVersion: 99, starred: true, pinned: true, status: 'read', tags: ['a', 'A', 'b'], added: '2024-01-02', lastOpened: 'nope', trashed: true, trashedAt: '2024-02-03', extra: 1, nested: { x: 1 } }
  const once = normalizeItem(messy)
  assert.deepEqual(Object.keys(once), ['schemaVersion', 'starred', 'pinned', 'status', 'tags', 'added', 'lastOpened', 'progress', 'trashed', 'trashedAt'])
  assert.equal(once.schemaVersion, ITEM_SCHEMA_VERSION, 'schemaVersion 由本模块定,不看输入')
  assert.deepEqual(once.tags, ['a', 'b'])
  assert.equal(once.lastOpened, null)
  assert.equal(once.trashedAt, '2024-02-03')
  assert.deepEqual(normalizeItem(once), once)
})

test('验收:标签上限与去重 —— 超限整条丢弃不截半条,去重大小写不敏感', () => {
  // 超长标签整条丢,不截断。
  const long = 'x'.repeat(MAX_TAG_LENGTH + 1)
  assert.deepEqual(normalizeItem({ tags: [long] }).tags, [], '超长标签整条丢弃')
  assert.deepEqual(normalizeItem({ tags: [long, 'ok'] }).tags, ['ok'])
  assert.equal(normalizeItem({ tags: ['y'.repeat(MAX_TAG_LENGTH)] }).tags[0].length, MAX_TAG_LENGTH, '刚好到上限的留着')

  // 去重大小写不敏感,保留第一次出现的写法。
  assert.deepEqual(normalizeItem({ tags: ['AI', 'ai', 'Ai', '  ai  ', 'ML'] }).tags, ['AI', 'ML'])
  assert.deepEqual(normalizeItem({ tags: ['  spaced  '] }).tags, ['spaced'], '逐条 trim')
  assert.deepEqual(normalizeItem({ tags: ['', '   ', 'ok'] }).tags, ['ok'], '空标签丢弃')

  // 超上限整条丢弃:先到先得,落盘顺序就是优先级。
  const many = Array.from({ length: MAX_TAGS_PER_ITEM + 5 }, (_, index) => `tag${index}`)
  const kept = normalizeItem({ tags: many }).tags
  assert.equal(kept.length, MAX_TAGS_PER_ITEM)
  assert.deepEqual(kept, many.slice(0, MAX_TAGS_PER_ITEM), '留下的是前 MAX_TAGS_PER_ITEM 条')
  for (const tag of kept) assert.ok(many.includes(tag), '返回的每个标签都原样来自输入,没有被截断')

  // 去重后再判上限:同一批里重复 10 次不会把额度吃掉。
  assert.equal(normalizeItem({ tags: Array.from({ length: 30 }, () => 'same') }).tags.length, 1)
})

test('setPinned:置顶往返 true → false → true,不改入参,不发明时间戳', () => {
  const fresh = defaultItem()

  const pinned = setPinned(fresh, true)
  assert.equal(pinned.pinned, true)
  assert.equal(fresh.pinned, false, '不改入参')

  const unpinned = setPinned(pinned, false)
  assert.equal(unpinned.pinned, false, '取消置顶')
  assert.equal(setPinned(unpinned, true).pinned, true, '再置顶回去')

  // 置顶**不**带伴生时间戳:它不参与任何"按时间清理"(与 trashedAt 的区别就在这)。
  assert.equal(Object.hasOwn(pinned, 'pinnedAt'), false)
  assert.deepEqual(Object.keys(pinned), Object.keys(fresh), '置顶不改条目形状')

  // 只认 === true,别的真值一律读作取消置顶。
  assert.equal(setPinned(pinned, 'yes').pinned, false)
  assert.equal(setPinned(pinned, 1).pinned, false)
  assert.equal(setPinned(pinned, undefined).pinned, false)

  // 坏输入照样先收口再翻标记,不抛;其余字段原样保留。
  assert.deepEqual(setPinned(null, true), { ...defaultItem(), pinned: true })
  assert.deepEqual(setPinned('nope', true), { ...defaultItem(), pinned: true })
  assert.deepEqual(setPinned(42, false), defaultItem())
  const tagged = normalizeItem({ tags: ['核心'], status: 'read' })
  assert.deepEqual(setPinned(tagged, true), { ...tagged, pinned: true }, '别的字段一个不动')
  assert.deepEqual(tagged, normalizeItem({ tags: ['核心'], status: 'read' }), '入参没被就地改掉')
})

test('setTrashed:移入 / 移出回收站,trashed 与 trashedAt 一起动', () => {
  const now = '2024-05-06T07:08:09.000Z'
  const fresh = defaultItem()

  const trashed = setTrashed(fresh, true, now)
  assert.equal(trashed.trashed, true)
  assert.equal(trashed.trashedAt, now)
  assert.equal(fresh.trashed, false, '不改入参')
  assert.equal(fresh.trashedAt, null)

  // 重复移入保留最早那一次的时间 —— 回收站按删除时间排序时不该被后来的点击推后。
  assert.equal(setTrashed(trashed, true, '2030-01-01T00:00:00.000Z').trashedAt, now)

  const restored = setTrashed(trashed, false)
  assert.equal(restored.trashed, false)
  assert.equal(restored.trashedAt, null, '恢复必须同时清掉删除时间')
  assert.equal(setTrashed(trashed, 'yes').trashed, false, '只认 === true')

  // 坏输入照样收口,不抛。
  assert.deepEqual(setTrashed(null, true, now), { ...defaultItem(), trashed: true, trashedAt: now })
  assert.deepEqual(setTrashed('nope', false, now), defaultItem())
})

test('upsertCategory / removeCategory:返回新库,不改入参,大小写不敏感', () => {
  const base = emptyLibrary()
  const withAi = upsertCategory(base, ' AI ')

  assert.deepEqual(base.categories, [], '不改入参')
  assert.deepEqual(withAi.categories, ['AI'], '逐条 trim')
  assert.deepEqual(upsertCategory(withAi, 'ai'), withAi, '已存在则原样返回,不改大小写')
  assert.deepEqual(upsertCategory(withAi, 'ML').categories, ['AI', 'ML'])
  assert.deepEqual(upsertCategory({ categories: 'nope', sort: 'nope' }, 'AI'), libraryShape({ categories: ['AI'] }), '坏库先收口再加')

  assert.deepEqual(removeCategory(withAi, 'ai').categories, [], '删分类大小写不敏感')
  assert.deepEqual(removeCategory(withAi, 'never').categories, ['AI'], '删不存在的不抛')
  assert.deepEqual(removeCategory(withAi, '').categories, ['AI'])
  assert.deepEqual(withAi.categories, ['AI'], 'removeCategory 同样不改入参')

  // 上限与长度:抛错而不是静默丢弃 —— 悄悄不生效会让用户找不到刚建的分类。
  const full = libraryShape({ categories: Array.from({ length: MAX_CATEGORIES }, (_, index) => `c${index}`) })
  assert.equal(full.categories.length, MAX_CATEGORIES)
  assert.throws(() => upsertCategory(full, 'one-more'), /分类数已达上限 50 个/)
  assert.deepEqual(upsertCategory(full, 'C0').categories.length, MAX_CATEGORIES, '已存在的分类在上限内照样幂等返回')
  assert.throws(() => upsertCategory(base, '   '), /分类名不能为空/)
  assert.throws(() => upsertCategory(base, null), /分类名不能为空/)
  assert.throws(() => upsertCategory(base, 'x'.repeat(MAX_TAG_LENGTH + 1)), /超过 32 个字符/)
  assert.deepEqual(upsertCategory(base, 'x'.repeat(MAX_TAG_LENGTH)).categories, ['x'.repeat(MAX_TAG_LENGTH)])
})

test('验收(D37/D21):用户内容绝不进 state.json / manifest —— 用 import 清单钉死', async () => {
  const source = readFileSync(new URL('../lib/library.js', import.meta.url), 'utf8')

  // 只允许这几个 import:多一个写宿主状态或 manifest 的入口,这条就红。
  // `./json-store.js` 是纯判据(只读文件、只解析 JSON),不带任何写入面 —— 它自己也有一条同形的守卫(见本用例末段)。
  const specifiers = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1])
  assert.deepEqual(specifiers, ['node:fs/promises', 'node:path', './json-store.js', './portable.js', './store-paths.js', './storage.js'])
  // 从 storage 只拿原子替换工具,不拿 repository —— 状态库是**可淘汰缓存**,用户内容进去就有被清风险。
  const importedFrom = specifier => {
    const tail = source.indexOf(`} from '${specifier}'`)
    assert.ok(tail > 0, `源码里没有从 ${specifier} 的具名导入`)
    const head = source.lastIndexOf('import {', tail) + 'import {'.length
    return source.slice(head, tail).split(',').map(name => name.trim())
  }
  assert.deepEqual(importedFrom('./storage.js'), ['replaceStateFile'])
  // 从这个判据模块只拿"写前能不能覆盖"这件事,不拿别的。
  assert.deepEqual(importedFrom('./json-store.js'), ['assertReplaceableFile', 'isPlainObject'])
  // 从 portable 只拿路径解析,不拿任何 manifest 写函数。
  assert.deepEqual(importedFrom('./portable.js'), ['documentPaths', 'hydrateDocument'])
  // 只查**写入面**:注释里正当提到 "绝不进 state.json"(那是设计说明),不该被这条判红。
  assert.equal(/PaperRepository|writeDocumentManifest|writePortableManifest|readState|replaceStateFile\(/.test(source), false,
    '源码里不许出现状态库与 manifest 的写入面')

  const library = await import('../lib/library.js')
  const exported = Object.keys(library)
  const forbidden = exported.filter(name => /state|manifest|repository|metadata/i.test(name))
  assert.deepEqual(forbidden, [], '不该导出: ' + forbidden.join(', '))
  // 冻结接口一个不少。
  for (const name of [
    'LIBRARY_FILE_NAME', 'ITEM_SUFFIX', 'LIBRARY_SCHEMA_VERSION', 'ITEM_SCHEMA_VERSION', 'READ_STATUSES',
    'MAX_TAGS_PER_ITEM', 'MAX_TAG_LENGTH', 'MAX_CATEGORIES',
    'libraryPathOf', 'emptyLibrary', 'readLibrary', 'writeLibrary',
    'itemPathOf', 'readItem', 'writeItem', 'upsertCategory', 'removeCategory', 'normalizeItem', 'setPinned',
  ]) {
    assert.ok(exported.includes(name), `冻结接口缺了 ${name}`)
  }
})

test('共用判据 json-store 自己也不许长出写入面', async () => {
  const source = readFileSync(new URL('../lib/json-store.js', import.meta.url), 'utf8')
  // 只有读文件:它一旦开始写盘,所有调用它的模块都会跟着多一条写入路径。
  assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map(match => match[1]), ['node:fs/promises'])
  assert.equal(/writeFile|rename|PaperRepository|writeDocumentManifest/.test(source), false,
    'json-store 只判"能不能覆盖",自己绝不写盘')
})
