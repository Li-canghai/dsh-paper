import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cropPdfGroups, pdfBlockText, pdfPageGroups, pdfQuoteInText, readPdfPage, validPdfPage } from '../lib/pdf-page.js'
import { splitBlocks } from '../lib/blocks.js'
import { makeMark, resolveMarks } from '../lib/reader-store.js'
import { pageImageCacheDirOf, pageImageCacheRoot } from '../lib/store-paths.js'
import { tempRoot } from './helpers.mjs'

const page = words => ({ schemaVersion: 3, page: 1, pageCount: 2, width: 600, height: 800,
  words: words.map(word => ({ ...word, chars: word.chars ?? [{ text: word.text, bbox: word.bbox }] })) })

test('PDF 原生词按页与块坐标归属，同页的左右两栏保持独立', () => {
  const native = page([
    { text: 'Left', bbox: [100, 100, 150, 120] }, { text: 'column', bbox: [160, 100, 220, 120] },
    { text: 'Right', bbox: [600, 100, 660, 120] }, { text: 'column', bbox: [670, 100, 740, 120] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'left', page: 1, bbox: [90, 90, 450, 400] },
    { id: 'right', page: 1, bbox: [550, 90, 900, 400] },
    { id: 'other-page', page: 2, bbox: [0, 0, 1000, 1000] },
  ])
  assert.deepEqual(groups.map(group => [group.id, group.text]), [['left', 'Left column'], ['right', 'Right column']])
  assert.equal(groups[0].words[0].text, 'Left ')
})

/**
 * 🔴 回归：**压在正文上的图片块不能抢走正文的词**。
 *
 * 症状（用户实测）：PDF 原页从段首拖到中间某行，整段被涂蓝；复制出来的文字顺序里
 * 含公式的那几行跑到末尾。根因不是选区计算，是**同一段文字被拆进两个 DOM 容器**：
 * 图片块的 bbox 压在正文段落上，兜底分支按「距离² + 面积」挑块时，图片面积更小就赢了，
 * 于是正文行被拆成「图片块三行 + 正文块其余」，DOM 顺序随之断开。
 *
 * 真实论文里这一类行为什么匹配不到正文块：正文块的 sourceText 是 LaTeX
 * （如 \mathcal{H}(\mathbf{x})），归一后是 mathcalhmathbfx，而文字层抽出来的是排版后的
 * H(x) —— 永远对不上，所以必然走兜底分支。用例里把这种事简化为「sourceText 与文字层
 * 对不上」（'formula paragraph' 匹配不上 Alpha/Beta/Gamma），效果相同：走兜底。
 * 也就是说，靠内容匹配挡不住它，判据必须落在几何上。
 */
test('压在正文上的图片块不抢正文的词（回归：整段被涂蓝、复制顺序错乱）', () => {
  const native = page([
    { text: 'Before', bbox: [100, 100, 160, 120] },
    { text: 'Alpha', bbox: [100, 200, 160, 220] },
    { text: 'Beta', bbox: [100, 240, 160, 260] },
    { text: 'Gamma', bbox: [100, 280, 160, 300] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'body', type: 'text', page: 1, bbox: [90, 190, 400, 310], sourceText: 'formula paragraph' },
    { id: 'figure', type: 'image', page: 1, bbox: [95, 230, 200, 310], sourceText: '' },
  ])

  const body = groups.find(group => group.id === 'body')
  const figure = groups.find(group => group.id === 'figure')
  assert.notEqual(body, undefined, '正文块必须拿到词')
  assert.equal(body.text, 'Alpha Beta Gamma', '正文三行必须完整归正文块，不能被图片块切走中间')
  assert.equal(figure, undefined, '压在正文上的图片块不该分到任何正文词')
})

/**
 * 🔴 回归的另一半：**表格自己格子里的字不能被正文块抢走**。
 *
 * 这一条与上一条是一对。修上一条时若「无条件惩罚结构性块」，就会把表格内的文字整批赶走
 * （实测 ResNet p7 blk-119 的表格夹在两个正文块之间、与它们都不重叠，被赶走后表格就空了）。
 * 判据必须是**几何重叠**，不是块类型本身。
 */
test('不与正文重叠的表格保留自己格子里的字（回归：无条件惩罚会赶走表内文字）', () => {
  const native = page([
    { text: 'Above', bbox: [100, 100, 160, 120] },
    { text: 'output', bbox: [100, 200, 170, 220] },
    { text: '32x32', bbox: [100, 240, 170, 260] },
    { text: 'Below', bbox: [100, 320, 160, 340] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'top', type: 'text', page: 1, bbox: [90, 90, 400, 190], sourceText: 'Above' },
    { id: 'grid', type: 'table', page: 1, bbox: [95, 195, 300, 265], sourceText: '' },
    { id: 'bottom', type: 'text', page: 1, bbox: [90, 315, 400, 350], sourceText: 'Below' },
  ])

  const grid = groups.find(group => group.id === 'grid')
  assert.notEqual(grid, undefined, '表格必须保留自己的词')
  assert.equal(grid.text, 'output 32x32', '表格格子里的字归表格，不被相邻正文块抢走')
  assert.equal(groups.find(group => group.id === 'top').text, 'Above')
  assert.equal(groups.find(group => group.id === 'bottom').text, 'Below')
})

test('PDF 跨行断词与连字规范化，保留原页文字坐标', () => {
  const native = page([{ text: 'efﬁcient', bbox: [100, 100, 200, 120] }, { text: 'repre-', bbox: [210, 100, 300, 120] }, { text: 'sentation', bbox: [100, 140, 220, 160] }])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [80, 80, 400, 250] }])
  assert.equal(group.text, 'efficient representation')
  assert.deepEqual(group.words.map(word => word.bbox), native.words.map(word => word.bbox))
})

test('PDFium 逐字坐标在段落分组与裁边后保持同一个物理坐标系', () => {
  const native = page([{ text: 'MiW', bbox: [200, 100, 260, 120], chars: [
    { text: 'M', bbox: [200, 100, 222, 120] },
    { text: 'i', bbox: [222, 100, 228, 120] },
    { text: 'W', bbox: [228, 100, 260, 120] },
  ] }])
  const groups = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [180, 80, 280, 140] }])
  assert.equal(groups[0].words[0].chars.map(c => c.text).join(''), 'MiW')
  assert.deepEqual(groups[0].words[0].chars.map(c => c.bbox[0]), [200, 222, 228])
  const box = { left: 0.1, top: 0.1, right: 0.2, bottom: 0.1 }
  const cropped = cropPdfGroups(native, groups, box)
  assert.equal(cropped.width, 420)
  const starts = cropped.groups[0].words[0].chars.map(c => c.bbox[0] * cropped.width / 1000)
  for (let i = 0; i < starts.length; i++) {
    assert.ok(Math.abs(starts[i] - (([200, 222, 228][i] - 100) * native.width / 1000)) < 1e-8)
  }
})


test('PDFium U+FFFE 断行连字符有独立字框，合词时文字、字框与词框同步裁掉', () => {
  const native = page([
    { text: 'high-', bbox: [100, 100, 150, 120], chars: [
      { text: 'h', bbox: [100, 100, 110, 120] },
      { text: 'i', bbox: [110, 100, 115, 120] },
      { text: 'g', bbox: [115, 100, 125, 120] },
      { text: 'h', bbox: [125, 100, 140, 120] },
      { text: '-', bbox: [140, 100, 150, 120] },
    ] },
    { text: 'way', bbox: [100, 140, 130, 160], chars: [
      { text: 'w', bbox: [100, 140, 115, 160] },
      { text: 'a', bbox: [115, 140, 122, 160] },
      { text: 'y', bbox: [122, 140, 130, 160] },
    ] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [80, 80, 200, 200] }])
  assert.equal(group.text, 'highway')
  assert.equal(group.words[0].text, 'high')
  assert.equal(group.words[0].chars.map(char => char.text).join(''), 'high')
  assert.equal(group.words[0].bbox[2], 140)
  assert.equal(group.words[0].chars.at(-1).bbox[2], 140)
})

test('PDF 文字归属优先较小的包含框，不将远处水印强行归入正文', () => {
  const groups = pdfPageGroups(page([{ text: 'Caption', bbox: [200, 400, 300, 420] }, { text: 'Watermark', bbox: [0, 0, 20, 20] }]), [
    { id: 'figure', page: 1, bbox: [100, 100, 900, 700] }, { id: 'caption', page: 1, bbox: [180, 390, 500, 450] },
  ])
  assert.deepEqual(groups.map(group => group.id), ['caption'])
})

test('PDF 文字层缓存要求对应页码、完整尺寸及有限坐标', () => {
  const native = page([{ text: 'Word', bbox: [0, 0, 20, 20] }])
  assert.equal(validPdfPage(native, 1), true)
  const staleHyphen = page([{ text: 'high-', bbox: [0, 0, 20, 20],
    chars: [{ text: 'high', bbox: [0, 0, 18, 20] }] }])
  assert.equal(validPdfPage(staleHyphen, 1), false, '旧 v3 缓存漏掉 U+FFFE 连字符字框时必须重建')
  for (const altered of [{ ...native, pageCount: 0 }, { ...native, width: 0 }, { ...native, schemaVersion: 1 },
    { ...native, schemaVersion: 2 }, { ...native, words: [{ text: 'Word', bbox: [0, 0, 20, 20] }] },
    page([{ text: 'Word', bbox: [0, 0, NaN, 2] }])]) assert.equal(validPdfPage(altered, 1), false)
  assert.equal(validPdfPage(native, 2), false)
})

/**
 * 🔴 回归：**行内一个超高字形不能把整行撑大**。
 *
 * 症状（用户实测截图）：PDF 原页拖选时蓝色块**互相重叠**，纯文字行却正常。
 * 根因：行带高度取这一行所有词框的 min/max，公式的括号比正文高一倍，整行就被撑到
 * 它的高度；客户端拿行带高当 font-size，浏览器再把选区块画成约 1.45×font-size 的文字矩形 ——
 * 行距只有 15px，被撑出来的行盒却有 17.3px，上下各压掉相邻行一截。
 *
 * 这条断言的就是「多数派决定行带」：`H(x)` 的括号再高，行带也还是正文那 20pt。
 */
test('行内超高字形不撑大行带：按多数派的字高与中心取值', () => {
  const native = page([
    { text: 'plain', bbox: [100, 100, 160, 120] },
    { text: 'text', bbox: [170, 100, 220, 120] },
    // 括号比正文高两倍多，且向上、向下都探出去
    { text: 'H(x),', bbox: [230, 88, 290, 132], chars: [
      { text: 'H', bbox: [230, 92, 245, 128] },
      { text: '(', bbox: [245, 88, 252, 132] },
      { text: 'x', bbox: [252, 100, 262, 120] },
      { text: ')', bbox: [262, 88, 269, 132] },
      { text: ',', bbox: [269, 112, 275, 120] },
    ] },
    { text: 'continues', bbox: [285, 100, 360, 120] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [90, 80, 400, 200] }])
  // 正文词框是 100–120（20pt）。括号探到 88–132，但它在这一行里是少数派。
  assert.deepEqual(group.words.map(word => word.line.map(value => Number(value.toFixed(2)))),
    [[100, 120], [100, 120], [100, 120], [100, 120]], '整行必须是同一个行带，且等于正文那 20pt')
  // 行带**不能**取 min/max：那样会得到 88–132。
  assert.notDeepEqual(group.words[2].line, [88, 132])
})

/**
 * 🔴 回归：**跨行拖选的原文必须能存成划线**。
 *
 * 症状（用户实测截图）：「划线没能保存：选区与 PDF 原页文字不符，请重新选择」。
 * 根因是两侧拼串口径不同：
 *  · {@link pdfPageGroups} 的 `group.text` 在**行与行之间补一个空格**；
 *  · 客户端的 DOM 里每一行是 `display:block` 的绝对定位 span，`textContent` 拼起来
 *    行与行之间**一个分隔符都没有**。
 * 于是一个没选错的跨行选区在 `text.includes(quote)` 下必然失败 —— 实测 ResNet 第 2 页
 * 14 个段落里 12 个都受影响，只有不跨行的选区能存下来。
 */
test('跨行选区按空白无关比较，行接缝差异不再拒绝保存', () => {
  const native = page([
    { text: 'degradation', bbox: [100, 100, 200, 120] },
    { text: 'problem', bbox: [210, 100, 280, 120] },
    { text: 'by', bbox: [290, 100, 310, 120] },
    { text: 'introducing', bbox: [100, 130, 200, 150] },
    { text: 'a', bbox: [210, 130, 220, 150] },
    { text: 'framework.', bbox: [230, 130, 320, 150] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [90, 90, 400, 200] }])
  assert.equal(group.text, 'degradation problem by introducing a framework.')
  // DOM 里跨行那两个词是直接挨着的：没有 group.text 那个补出来的空格。
  assert.equal(pdfQuoteInText(group.text, 'degradation problem byintroducing a framework.'), true,
    '跨行选区少了那个补出来的空格，必须照样算命中')
  // 单行选区本来就逐字相同，行为不变。
  assert.equal(pdfQuoteInText(group.text, 'degradation problem by'), true)
  // 真的不在原页里的文字仍然必须被拒 —— 放宽的只有空白。
  assert.equal(pdfQuoteInText(group.text, 'degradation problem entirely'), false)
  assert.equal(pdfQuoteInText(group.text, ''), false)
  assert.equal(pdfQuoteInText(undefined, 'anything'), false)
})

test('PDF 选区按物理行统一高度，字间空白只延伸到同一行的下个词', () => {
  const native = page([
    { text: 'On', bbox: [100, 100, 120, 120] }, { text: 'the', bbox: [133, 101, 160, 119] },
    { text: 'fine-', bbox: [180, 100, 210, 120] }, { text: 'grained', bbox: [100, 140, 170, 160] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [90, 90, 300, 200] }])
  assert.equal(group.text, 'On the finegrained')
  assert.deepEqual(group.words.map(word => word.gap), [13, 20, 0, 0])
  assert.deepEqual(group.words.map(word => word.line), [[100, 120], [100, 120], [100, 120], [140, 160]])
  assert.deepEqual(group.bbox, [100, 100, 210, 160])
})

test('行尾词不带词尾空格：空白只属于同一行的后继词', () => {
  // 用户截图里的症状：每行最后一个词右边的末字盖不住。根因是行尾词也带了 `' '`，
  // 而它的 gap 是 0 —— 客户端把词盒宽度取成字框宽、字距却按含空格的字串等分，
  // 负字距被算大（字被压窄），行末空格又被浏览器悬挂/裁掉（选区止于倒数一个字形）。
  const native = page([
    { text: 'Alpha', bbox: [100, 100, 160, 120] }, { text: 'beta', bbox: [170, 100, 220, 120] },
    { text: 'gamma', bbox: [100, 140, 170, 160] }, { text: 'delta', bbox: [180, 140, 250, 160] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [90, 90, 300, 200] }])
  assert.deepEqual(group.words.map(word => word.text), ['Alpha ', 'beta', 'gamma ', 'delta'])
  // 行内后继词有 gap、行尾词没有；行尾词也不再挂空格。
  assert.deepEqual(group.words.map(word => word.gap), [10, 0, 10, 0])
  // 正文仍然词之间有分隔：行与行之间补一个空格，不是靠行尾那个幽灵空格。
  assert.equal(group.text, 'Alpha beta gamma delta')
})

test('图注整行按文字归属，保留图框之外的续行，不被重叠的其他图框拆散', () => {
  const words = [
    { text: 'Fig. 1: processes gen-', bbox: [510, 410, 900, 425] },
    { text: 'erated', bbox: [510, 440, 550, 455] }, { text: 'by the robot.', bbox: [560, 440, 800, 455] },
    { text: 'Bottom details remain selectable.', bbox: [510, 520, 900, 535] },
  ]
  const groups = pdfPageGroups(page(words), [
    { id: 'figure', page: 1, bbox: [510, 100, 920, 400], sourceText: 'Fig. 1: processes generated by the robot. Bottom details remain selectable.' },
    { id: 'other-figure', page: 1, bbox: [300, 450, 560, 660], sourceText: 'Pipeline for a different method.' },
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].id, 'figure')
  assert.equal(groups[0].text, 'Fig. 1: processes generated by the robot. Bottom details remain selectable.')
  assert.equal(groups[0].words.length, words.length)
})

test('PDF 读取拒绝路径穿越和无效页码，不启动原生进程', async () => {
  for (const input of [{ documentId: '..', page: 1 }, { documentId: 'a/../b', page: 1 }, { documentId: 'paper', page: 0 }]) {
    await assert.rejects(readPdfPage(input, { runHelper: () => assert.fail('不应启动原生进程') }))
  }
})

test('PDF 文字层使用按篇回收的原页缓存，命中缓存后不重复启动 helper', async t => {
  const root = tempRoot(t, 'dsh-paper-pdf-cache-')
  const input = { documentId: 'paper', pdfPath: join(root, 'paper.pdf'), page: 1 }
  const oldCache = join(pageImageCacheDirOf(root, 'paper'), 'text')
  await mkdir(oldCache, { recursive: true })
  await writeFile(join(oldCache, '1.text.json'), JSON.stringify({ ...page([]), schemaVersion: 1 }))
  let calls = 0
  const options = { cacheDir: pageImageCacheRoot(root), command: join(root, 'uvx'), runHelper: async (command, request) => {
    calls++
    assert.equal(command.command, join(root, 'uvx'))
    assert.equal(request.textOnly, true)
    assert.deepEqual(request.pages, [1])
    assert.equal(request.outputDir, join(pageImageCacheDirOf(root, 'paper'), 'text'))
    await mkdir(request.outputDir, { recursive: true })
    await writeFile(join(request.outputDir, '1.text.json'), JSON.stringify(page([{ text: 'Native', bbox: [1, 1, 2, 2] }])))
    return { pageCount: 2 }
  } }
  assert.equal((await readPdfPage(input, options)).words[0].text, 'Native')
  await readPdfPage(input, options)
  assert.equal(calls, 1)
  await assert.rejects(readPdfPage({ ...input, page: 3 }, { ...options, runHelper: async () => ({ pageCount: 2 }) }), error => error.status === 404)
  await assert.rejects(readPdfPage({ ...input, page: 2 }, { ...options, runHelper: async () => ({ pageCount: 2, skipped: [{ reason: 'native text error' }] }) }), /native text error/)
  await assert.rejects(readPdfPage(input, { ...options, command: 'other-python' }), /不是 uvx/)
})

test('经过原页验证的 PDF 标注保留页码，OCR 差异不使它失效；删除段落仍标为孤儿', () => {
  const mark = makeMark({ blockId: 'p', quote: 'native PDF quote', color: 'yellow', sourceLanguage: 'source', pdfPage: 2, note: '笔记' })
  const [resolved] = resolveMarks({ marks: [mark] }, [{ id: 'p', page: 2, sourceText: 'OCR differs from PDF' }])
  assert.equal(resolved.pdfPage, 2)
  assert.equal(resolved.anchor, 'exact')
  assert.equal(resolveMarks({ marks: [mark] }, [])[0].anchor, 'orphan')
  assert.equal(resolveMarks({ marks: [mark] }, [{ id: 'p', page: 3, sourceText: 'changed' }])[0].anchor, 'stale')
})

test('裁边:段落与词坐标一起换算到画布，尺寸换成可见区域', () => {
  const native = page([{ text: 'x', bbox: [200, 100, 400, 200] }])
  const groups = pdfPageGroups(native, [{ id: 'b1', page: 1, bbox: [200, 100, 400, 200], sourceText: 'x' }])
  const canvas = { left: 0.1, top: 0.1, right: 0.2, bottom: 0.1 }
  const out = cropPdfGroups({ width: 600, height: 800 }, groups, canvas)
  // 可见宽 = 600 × (1 - 0.1 - 0.2) = 420；可见高 = 800 × (1 - 0.1 - 0.1) = 640。
  assert.equal(out.width, 420)
  assert.equal(out.height, 640)
  assert.deepEqual(out.canvas, canvas)
  // 0–1000 空间里 x=200 → (200/1000 - 0.1) / 0.7 × 1000 ≈ 142.86
  const box = out.groups[0].bbox
  assert.ok(Math.abs(box[0] - 142.857) < 0.01)
  assert.ok(Math.abs(box[2] - 428.571) < 0.01)
  // 纵向：可见高 800×(1-0.1-0.1)=640，y=100 → (0.1-0.1)/0.8×1000 = 0，y=200 → 125。
  assert.ok(Math.abs(box[1] - 0) < 0.01)
  assert.ok(Math.abs(box[3] - 125) < 0.01)
})

test('裁边:词间 gap 与字框使用同一横向比例，裁后屏幕像素间距保持不变', () => {
  const native = page([
    { text: 'left', bbox: [100, 100, 200, 120] },
    { text: 'right', bbox: [220, 100, 320, 120] },
  ])
  const [group] = pdfPageGroups(native, [{ id: 'p', page: 1, bbox: [50, 50, 500, 200] }])
  assert.equal(group.words[0].gap, 20)
  const canvas = { left: 0.1, top: 0.03, right: 0.0753, bottom: 0.02 }
  const visibleWidth = 1 - canvas.left - canvas.right
  const out = cropPdfGroups({ width: 600, height: 400 }, [group], canvas)
  const croppedGap = out.groups[0].words[0].gap
  assert.ok(Math.abs(croppedGap - 20 / visibleWidth) < 1e-10)
  // 客户端使用裁后页宽乘裁后 gap；结果必须等于未裁边时的 20/1000 × 600 = 12px。
  const screenGap = croppedGap * out.width / 1000
  assert.ok(Math.abs(screenGap - 12) < 1e-10, `cropped gap drifted to ${screenGap}px`)
  assert.equal(out.groups[0].words[1].gap, 0)
})

test('裁边:画布缺失或不合法时原样返回，不编坐标', () => {
  const native = page([{ text: 'x', bbox: [200, 100, 400, 200] }])
  const groups = pdfPageGroups(native, [{ id: 'b1', page: 1, bbox: [200, 100, 400, 200], sourceText: 'x' }])
  for (const canvas of [null, undefined, {}, { left: 0.5, top: 0, right: 0.5, bottom: 0 }, { left: 0.9, top: 0, right: 0.9, bottom: 0 }]) {
    const out = cropPdfGroups({ width: 600, height: 800 }, groups, canvas)
    assert.equal(out.width, 600)
    assert.equal(out.height, 800)
    assert.equal(out.canvas, null)
    assert.deepEqual(out.groups, groups)
  }
})

test('裁边:裁到页面外的词被夹回 0–1000，不产生负偏移', () => {
  const native = page([{ text: 'edge', bbox: [0, 0, 1000, 1000] }])
  const groups = pdfPageGroups(native, [{ id: 'b1', page: 1, bbox: [0, 0, 1000, 1000], sourceText: 'edge' }])
  const out = cropPdfGroups({ width: 600, height: 800 }, groups, { left: 0.2, top: 0.2, right: 0.2, bottom: 0.2 })
  for (const value of out.groups[0].bbox) assert.ok(value >= 0 && value <= 1000, String(value))
})
/**
 * 🔴 回归：**跨栏续接的段落不能把对侧栏的行收进同一个 DOM 容器**。
 *
 * 症状（用户实测）：双栏论文里从左上角拖到左下角，右栏整片被涂蓝。根因不在选区计算，
 * 而在 PDF 文字层的 DOM 顺序 —— 浏览器画原生选区只认 DOM 顺序，不看物理位置。
 *
 * 两个独立诱因，缺一不可：
 *  ① 归属：跨栏续接的段落在 MinerU 里 bbox 只给起头那一栏的一小截，sourceText 却是整段。
 *     内容匹配在 matches 非空时完全不看几何，于是把对侧栏的行也收了进来。
 *  ② 顺序：块按 MinerU 的数组顺序输出，那个顺序不是阅读顺序 —— 该段被排在它左栏起点
 *     之后、其余左栏段落之前，DOM 位置因此横跨整个右栏。
 *
 * 用例按真实比例造版面（左栏 x 112–490、右栏 x 505–885、栏间 15），三条断言分别钉住
 * 归属、顺序，以及由两者合起来保证的性质：两栏的块在 DOM 里不交替。
 */
test('跨栏续接的段落不吞对侧栏的行，块按视觉阅读顺序输出（回归：拖选涂蓝整栏）', () => {
  const native = page([
    { text: 'Intro', bbox: [119, 100, 200, 120] },
    { text: 'paragraph', bbox: [119, 130, 300, 150] },
    // 左栏底部：跨栏续接段落的起点
    { text: 'Coreference', bbox: [119, 700, 260, 720] },
    { text: 'Resolution', bbox: [265, 700, 420, 720] },
    { text: 'relies', bbox: [119, 730, 220, 750] },
    // 右栏中部：同一段的续文，横向与左栏完全不沾边
    { text: 'Zacks', bbox: [514, 300, 600, 320] },
    { text: 'and', bbox: [605, 300, 640, 320] },
    { text: 'Tversky', bbox: [645, 300, 780, 320] },
    { text: 'note', bbox: [514, 330, 600, 350] },
    { text: 'coherence', bbox: [605, 330, 780, 350] },
    { text: 'Tail', bbox: [514, 800, 700, 820] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'left', type: 'text', page: 1, bbox: [110, 90, 495, 200], sourceText: 'Intro paragraph' },
    // bbox 只有左栏底部那一截，sourceText 却是整段 —— 跨栏续接段落的真实形状。
    { id: 'crossing', type: 'text', page: 1, bbox: [110, 690, 495, 760], sourceText: 'Coreference Resolution relies Zacks and Tversky note coherence' },
    // 🔴 右栏这一块的 sourceText 留空 —— 真实页面上它就是空的（MinerU 没识别出这段的文字），
    // 这正是 bug 成立的前提：右栏的行内容匹配不到任何块，只能靠几何归属；而旧的 pick
    // 在 matches 非空时完全不看几何，于是全被跨栏那一段收走。
    // 若给它写 sourceText，它靠距离 0 就能赢，用例在旧实现上也照样绿 —— 抓不住 bug。
    { id: 'right', type: 'text', page: 1, bbox: [505, 290, 890, 360], sourceText: '' },
    { id: 'tail', type: 'text', page: 1, bbox: [505, 790, 890, 830], sourceText: 'Tail' },
  ])

  // ① 归属：只拿左栏底部那三行，右栏中部那两行留给几何上罩着它们的块。
  const crossing = groups.find(group => group.id === 'crossing')
  assert.notEqual(crossing, undefined)
  assert.equal(crossing.text, 'Coreference Resolution relies', '跨栏段落不能吞对侧栏的行')
  const right = groups.find(group => group.id === 'right')
  assert.notEqual(right, undefined, '右栏中部必须归给它自己那一块')
  assert.equal(right.text, 'Zacks and Tversky note coherence')

  // ② 顺序：crossing 排在左栏段之后、右栏段之前 —— 即视觉阅读顺序。
  assert.deepEqual(groups.map(group => group.id), ['left', 'crossing', 'right', 'tail'])

  // ③ 由①②合起来保证的性质：DOM 里两栏的块不交替 —— 这才是「拖选不串栏」的直接条件。
  assert.deepEqual(groups.map(group => (group.bbox[0] < 500 ? 'L' : 'R')), ['L', 'L', 'R', 'R'])
})



/**
 * 🔴 回归：**块被拆成多段时，整块正文必须还能凑齐**。
 *
 * 症状（用户实测）：从摘要开头拖到 INTRODUCTION，中间夹着的右栏图注整块被涂蓝。
 * 根因是**一个块的行在阅读顺序里不连续**，于是它的 DOM 容器必须罩住中间那些别的块。
 * 修法是让 DOM 顺序就是阅读顺序：块按行断开就拆成多段（part），段共用同一个 blockId。
 *
 * 但拆开之后，划线校验、高亮定位、对齐要的都是**整块**正文 —— 只取第一段会漏掉被图
 * 或公式隔开的另一半，表现为「选区与 PDF 原页文字不符」而存不下划线。
 * 这条用例把两件事一起钉住：块确实按视觉顺序拆开，整块正文确实能凑齐。
 */
test('块被拆成多段 DOM 时中间不夹别人的行，整块正文仍能凑齐（回归：拖选涂蓝整栏）', () => {
  const native = page([
    { text: 'Alpha', bbox: [100, 200, 400, 220] },
    { text: 'Beta', bbox: [100, 230, 400, 250] },
    { text: 'Middle', bbox: [100, 300, 400, 320] },
    { text: 'Gamma', bbox: [100, 400, 400, 420] },
    { text: 'Delta', bbox: [100, 430, 400, 450] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'body', type: 'text', page: 1, bbox: [90, 190, 410, 460], sourceText: 'Alpha Beta Gamma Delta' },
    { id: 'figure', type: 'text', page: 1, bbox: [90, 290, 410, 330], sourceText: 'Middle' },
  ])

  // ① 正文被中间那一块隔开，必须拆成两段，且两段不相邻（中间正好是隔开它的那一块）。
  assert.deepEqual(groups.map(group => group.id + '#' + group.part), ['body#0', 'figure#0', 'body#1'],
    '正文块必须按视觉顺序拆成两段，中间夹着把它隔开的那一块')
  // ② 每一段自己不含别人的行 —— 这才是「拖选不涂到别处」的直接条件。
  assert.equal(groups[0].text, 'Alpha Beta')
  assert.equal(groups[1].text, 'Middle')
  assert.equal(groups[2].text, 'Gamma Delta')
  // ③ 整块正文仍然凑得齐：划线校验、高亮定位都按整块做。
  assert.equal(pdfBlockText(groups, 'body'), 'Alpha Beta Gamma Delta')
  assert.equal(pdfBlockText(groups, 'figure'), 'Middle')
  assert.equal(pdfBlockText(groups, 'missing'), '')
})


/**
 * 🔴 **浏览器拖选的直接判据**：任何一段文字的首字到末字之间，不许夹着别的东西。
 *
 * 用户拖选一段（或从一个位置拖到另一个位置）时，浏览器取的是 DOM 里这两个端点之间的
 * **全部**节点 —— 不看物理位置。所以只要「某个片的词在扁平 DOM 序列里不连续」，
 * 从它首字拖到末字就会把夹在中间的内容一起涂蓝。这就是用户看到的那个现象。
 *
 * 这条断言与版式、与排序算法都无关：它只检查 DOM 结构本身。单栏、双栏、三栏、表格、
 * 图文混排一视同仁，所以它能同时守住现在和将来的版式。
 */
test('DOM 里每一段连续节点都是阅读顺序上的连续一片（回归：拖选涂蓝别处）', () => {
  // 双栏 + 通栏标题 + 被图隔开的正文 + 左侧竖排章，四种形状一次覆盖。
  const native = page([
    { text: 'A', bbox: [200, 60, 800, 80] },
    { text: 'LeftTop', bbox: [80, 120, 480, 140] },
    { text: 'LeftMid', bbox: [80, 150, 480, 170] },
    // 竖排章：横向窄列、与正文错开行高。真实页面上它就是这种形状（arXiv 印章）。
    { text: 'StampOne', bbox: [20, 180, 50, 200] },
    { text: 'LeftLow', bbox: [80, 200, 480, 220] },
    { text: 'RightTop', bbox: [520, 120, 920, 140] },
    { text: 'RightMid', bbox: [520, 150, 920, 170] },
    { text: 'RightLow', bbox: [520, 200, 920, 220] },
    { text: 'Footer', bbox: [80, 400, 480, 420] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'title', type: 'text', page: 1, bbox: [190, 50, 810, 90], sourceText: 'A' },
    { id: 'left', type: 'text', page: 1, bbox: [70, 110, 490, 230], sourceText: 'LeftTop LeftMid LeftLow' },
    // 竖排章的 sourceText 为空：真实页面上就是空的，只能靠几何归属。
    { id: 'stamp', type: 'text', page: 1, bbox: [10, 190, 60, 230], sourceText: '' },
    { id: 'right', type: 'text', page: 1, bbox: [510, 110, 930, 230], sourceText: '' },
    { id: 'footer', type: 'text', page: 1, bbox: [70, 390, 490, 430], sourceText: 'Footer' },
  ])

  // 扁平 DOM 序列：按 groups 顺序铺开所有词。
  const flat = []
  for (const group of groups) for (const word of group.words) flat.push({ id: group.id, part: group.part ?? 0, word })

  // 每一段自己必须是连续的一片 —— 这是拖选不越界的充分条件。
  for (const group of groups) {
    const at = new Map()
    flat.forEach((entry, index) => at.set(entry.word, index))
    const indexes = group.words.map(word => at.get(word))
    const low = Math.min(...indexes)
    const high = Math.max(...indexes)
    assert.equal(high - low + 1, indexes.length,
      `块 ${group.id} 的词在 DOM 里不连续：占 ${indexes.length} 个位置却铺开了 ${high - low + 1} 格，` +
      '中间夹着别人的词 —— 从它首字拖到末字就会把那些词一起涂蓝')
  }

  // 竖排章必须自成一段，不许并进正文。
  assert.equal(groups.find(group => group.id === 'stamp').text, 'StampOne')
})


/**
 * 🔴 **回归：页边材料排在正文之后 —— 用 `splitBlocks` 的真实产出跑**。
 *
 * 上一条用例直接喂 MinerU 的原始 type（`page_footnote`），结果是**绿的但线上是坏的**：
 * 这一层实际拿到的块已经过 `splitBlocks` 归一，脚注类型是 `note`，原始名一个都匹配不上，
 * `MARGIN_KINDS` 整段空转。夹具喂原名等于绕过了真正会出问题的那一层。
 *
 * 实测 GrainGrasp 第 1 页：脚注因此仍排在左栏正文之后、右栏之前，用户从摘要往下拖到
 * 右栏时把它一起涂蓝 —— 与用户报的症状一致。
 *
 * 这条用例走真实 `splitBlocks`，钉住「页边材料必须在正文之后」这个可观察结果。
 */
test('真实切块产出里，脚注也排在正文之后（回归：夹具喂原始 type 掩盖了归一）', () => {
  // MinerU 原始项 → splitBlocks → pdfPageGroups，全链路。脚注用上游的 page_footnote。
  const blocks = splitBlocks([
    { type: 'text', text_level: 1, text: 'Title', page_idx: 0, bbox: [100, 90, 400, 110] },
    { type: 'text', text: 'Body paragraph', page_idx: 0, bbox: [90, 190, 410, 300] },
    { type: 'text', text: 'Right column text', page_idx: 0, bbox: [510, 190, 910, 300] },
    { type: 'page_footnote', text: 'Footnote text', page_idx: 0, bbox: [90, 790, 410, 840] },
  ])
  assert.equal(blocks.find(block => block.sourceText === 'Footnote text')?.type, 'note',
    '前提：切块把 page_footnote 归一成 note')

  const native = page([
    { text: 'Title', bbox: [100, 90, 400, 110] },
    { text: 'Body', bbox: [100, 200, 200, 220] },
    { text: 'paragraph', bbox: [210, 200, 320, 220] },
    { text: 'Right', bbox: [520, 200, 600, 220] },
    { text: 'column', bbox: [610, 200, 700, 220] },
    { text: 'Footnote', bbox: [100, 800, 400, 812] },
    { text: 'text', bbox: [100, 820, 400, 832] },
  ])
  const groups = pdfPageGroups(native, blocks)
  const footnote = groups.findIndex(group => group.text === 'Footnote text')
  assert.notEqual(footnote, -1, '脚注必须拿到自己的词')
  const bodyIndexes = groups
    .map((group, index) => ({ group, index }))
    .filter(entry => entry.group.id !== groups[footnote].id)
    .map(entry => entry.index)
  assert.ok(footnote > Math.max(...bodyIndexes),
    '脚注必须排在全部正文之后，否则拖选正文会把它一起框进来')
})

/**
 * 🔴 **回归：竖排侧栏章不许被吸进正文块**。
 *
 * 症状（用户实测）：从摘要首字往下拖，左侧那道竖排 arXiv 章跟着涂蓝；同时摘要块被拆成
 * 「印章段 + 摘要段」两截，DOM 里凭空多出一个跨半页的容器。
 *
 * 根因：竖排文字的 bbox 是一根瘦高的长条，离它下面那段正文只有 20 出头 —— 几何上就是
 * 「紧挨着」，兜底分支必然把它吸进最近的正文档。
 *
 * 判据落在**字符推进方向**上：同一串字里字符沿 y 推进，就是竖排。不用外框长宽比 ——
 * 同一道竖排章里像 `16` 这种两字符词，外框是宽的（36×25），按比例筛会漏掉它。
 */
test('竖排侧栏章不并进正文块，正文块不被拆成两段（回归：拖选正文涂到侧栏）', () => {
  // 竖排：每个词的字符沿 y 从上往下排。
  const rotated = (text, x, top, size) => ({
    text, bbox: [x, top, x + 30, top + size * text.length],
    chars: [...text].map((char, i) => ({ text: char, bbox: [x, top + size * i, x + 30, top + size * (i + 1)] })),
  })
  const native = page([
    // 竖排章：y=300–420，就压在正文段上方
    rotated('Stamp', 20, 300, 30),
    { text: 'Body', bbox: [100, 430, 200, 450] },
    { text: 'continues', bbox: [100, 460, 300, 480] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'body', type: 'para', page: 1, bbox: [90, 420, 410, 500], sourceText: 'Body continues' },
  ])

  assert.equal(groups.length, 1, '竖排章不该单独成段，也不该进正文块')
  assert.equal(groups[0].id, 'body')
  assert.equal(groups[0].text, 'Body continues', '正文块只能有自己的词，印章不许混进来')
  assert.equal(groups[0].part ?? 0, 0, '正文块不该被印章拆成两段')
})

/**
 * 🔴 **回归：框选正文时不能把小字说明一起框进来**。
 *
 * 症状（用户实测）：拖选正文，页面底部的脚注 / 侧栏批注也被涂蓝。
 *
 * 根因不是归属错，而是**排序**：脚注在物理上位于页面底部，但按「左栏从上到下、再右栏
 * 从上到下」的阅读顺序，它正好落在左栏正文之后、右栏之前 —— 用户从摘要一路往下拖到
 * 右栏，DOM 上就跨过了脚注。几何位置算不出「它不属于正文」这件事，块类型可以。
 *
 * MineRU 的 `content.json` 本来就把这类块标成 page_footnote / aside_text / header /
 * footer / page_number。实测全库 4261 页：这五类合计 8631 块，数量级足以影响正常阅读。
 */
test('页眉页脚脚注页码排在正文之后，框选正文跨不到它们（回归：小字说明被一起框选）', () => {
  const native = page([
    { text: 'Body', bbox: [100, 100, 400, 120] },
    { text: 'continues', bbox: [100, 130, 400, 150] },
    { text: 'Footnote', bbox: [100, 800, 400, 812] },
    { text: 'text', bbox: [100, 820, 400, 832] },
    { text: '7', bbox: [300, 900, 310, 912] },
  ])
  const groups = pdfPageGroups(native, [
    { id: 'body', type: 'text', page: 1, bbox: [90, 90, 410, 160], sourceText: 'Body continues' },
    { id: 'note', type: 'page_footnote', page: 1, bbox: [90, 790, 410, 840], sourceText: 'Footnote text' },
    { id: 'number', type: 'page_number', page: 1, bbox: [295, 895, 315, 917], sourceText: '7' },
  ])

  // ① 正文在前，页边材料在后 —— 这是「框正文跨不到小字」的直接条件。
  assert.deepEqual(groups.map(group => group.id), ['body', 'note', 'number'],
    '页边材料必须排在正文之后，不能夹在正文流程中间')

  // ② 归属不变：脚注仍然是它自己那一块，没有被并进正文。
  assert.equal(groups[0].text, 'Body continues')
  assert.equal(groups[1].text, 'Footnote text')
})

/**
 * 🔴 回归：**栏间沟的判据不能被浮点残差冒充成"有字"**。
 *
 * 症状（用户实测）：双栏论文里从左上角往下拖，右栏整片被涂蓝。实测那篇论文第 2 页的
 * 输出是 100 个 DOM 段、约 50 次左右交替 —— 每一物理行都被切成一个 part。
 *
 * 根因在 `freeIntervals` 的最后一道判据。它用差分数组统计每条竖线上被字压住的高度：
 * 进入某条线 +weight、离开 -weight，理论上沟里精确为 0。但**加减顺序不同**（进入按
 * x 排序、离开按另一处顺序），IEEE 754 加法不满足结合律，一道真正空着的沟算出来是
 * 2.842170943040401e-14 —— 正的。旧判据 `if (depth > 0) continue` 于是把整条沟跳过。
 *
 * `freeIntervals` 返回空 → `splitAxis` 判本页无栏 → 阅读顺序退化成一维 y 序 →
 * DOM 里左右两栏逐行交替。浏览器按 DOM 线性区间铺选区，拖左边就框进右边。
 *
 * 这条用例造的是**几何上完全干净**的双栏页（左右各 4 行、栏间 25，没有任何字探进沟里），
 * 唯一能拦住栏位检出的就是那个残差。旧实现上下方会得到 8 个段（每行一段）、两栏交替；
 * 修好之后是 2 段、左栏全在右栏之前。
 */
test('雙栏页必须切出栏位，不被浮点残差挡掉（回归：拖选涂蓝整栏）', () => {
  // 🔴 坐标必须是真的浮点小数，不能用 100/124 这种整数：`depth` 是浮点累加量，
  // 整数坐标累加是精确的，残差根本不会出现 —— 用整数造的夹具在旧实现上也是绿的。
  // 下面这组数字是从 REAL_PAGE 实测数据里收缩出来的（见注释末尾）。
  //
  // 收缩办法：拿真实第 2 页的 132 条物理行，以"两栏在 DOM 里交替"为判据做贪心削减，
  // 再用随机搜索扩到 68 行（34 左 + 34 右）。认定标准是：旧实现必须交替、新实现必须不交替。
  const rows = 34
  const words = []
  let yl = 91.984787941
  let yr = 90.1739706993
  const rnd = (() => { let seed = 987654321; return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 } })()
  for (let i = 0; i < rows; i += 1) {
    const hl = 11.3 + rnd() * 0.8
    words.push({ text: 'L' + i, bbox: [119.09961364018142 + rnd() * 0.2, yl, 485.8 + rnd() * 2, yl + hl] })
    yl += 16.0 + rnd() * 0.15
  }
  for (let i = 0; i < rows; i += 1) {
    const hr = 11.3 + rnd() * 0.8
    words.push({ text: 'R' + i, bbox: [514.3625112191821 + rnd() * 0.2, yr, 880.9 + rnd() * 2, yr + hr] })
    yr += 16.0 + rnd() * 0.15
  }
  const native = page(words)
  // 两栏各一块，bbox 与真实双栏版面一致。
  const groups = pdfPageGroups(native, [
    { id: 'left', type: 'text', page: 1, bbox: [110, 80, 492, 1000], sourceText: '' },
    { id: 'right', type: 'text', page: 1, bbox: [505, 80, 890, 1000], sourceText: '' },
  ])
  // ① 一栏一段。旧实现里每行一段 —— 实测这一组坐标会得到 68 段。
  assert.deepEqual(groups.map(group => group.id + '#' + group.part), ['left#0', 'right#0'],
    '雙栏页必须左栏整块在前、右栏整块在后；旧实现里每行一段（实测 68 段）')
  // ② 两栏在 DOM 里不交替 —— 这就是"拖选不串栏"的直接条件。
  assert.deepEqual(groups.map(group => (group.bbox[0] < 500 ? 'L' : 'R')), ['L', 'R'])
})

/**
 * 🔴 回归：**通栏判据的"中位行宽"不能被图内碎字污染**。
 *
 * 症状与上一条相同（DOM 左右交替、拖选涂蓝整栏），但根因在另一处，而且更难发现 ——
 * 它只在页面上有大图时才出现。
 *
 * 机制：`freeIntervals` 判定"哪一行算通栏、不参与遮挡统计"用的是
 * `行宽 >= 中位行宽 × 1.5`。而这个中位数取自**全部行**。实测（Grounding Agent Memory
 * 第 4 页）：顶部一张横跨两栏的大图，图内小字 79 行、行宽中位数 77.6；正文 54 行、
 * 行宽中位数 366.5。全部行的中位数被碎字拉到 154.5，门槛变成 231.8 —— 正文行（366.5）
 * 个个超标、全被当成通栏豁免掉，图内碎字反成了唯一遮挡源，栏间沟因此找不到。
 *
 * 这条用例造一页「大图碎字 + 双栏正文」：图内每行只有 60 宽，正文每行 370。
 * 旧实现里中位数落在两者之间，正文行被豁免、栏位检不出 → 逐行交替；
 * 修好后中位数只统计正文，栏位正常切出。
 */
test('页顶大图的碎字不带偏「通栏行宽」判据（回归：拖选涂蓝整栏）', () => {
  // 🔴 三个条件缺一不可，否则这条用例在实现上也是绿的（都实测过）：
  //
  //  ① 图内词必须**横跨栏间沟**（485–515）。只要图内窄词全部落在某一栏内，
  //     沟本来就空着，中位数怎么算都切得出栏，bug 不成立。
  //  ② 图内行数必须**超过总行数的一半**，中位数才会落在图内行宽上。
  //  ③ 图内行宽必须显著窄于正文行宽，中位数才会"错位"到两者之间。
  //
  // 满足之后：全部行的中位数落在图内行宽附近，通栏阈值（中位数 × 1.5）随之降到正文行宽
  // 以下 —— 正文行个个超标、被当成通栏豁免掉，图内碎字反成唯一遮挡源，栏位找不到。
  //
  // 修复前实测：正文各栏被逐行切开（8 段，左右交替）。
  // 修复后实测：正文两栏各一整段（2 段）。
  const COLUMN_X = [120, 250, 380, 495, 630, 760]
  const words = []
  for (let row = 0; row < 20; row += 1) {
    const x = COLUMN_X[row % COLUMN_X.length]
    words.push({ text: 'fig' + row, bbox: [x, 90 + row * 12, x + 60, 102 + row * 12] })
  }
  // 🔴 正文词按**栏**排，不按视觉行交织：PDFium 就是从一栏连续输出到另一栏的。
  // 左右同 y 交替排会被 sameLine 并成同一条物理行（x 递增、纵向重合），
  // 那条行横跨两栏、归属只能二选一 —— 测的就不是本用例要钉的东西了。
  for (let row = 0; row < 4; row += 1) words.push({ text: 'Left', bbox: [115, 420 + row * 24, 485, 438 + row * 24] })
  for (let row = 0; row < 4; row += 1) words.push({ text: 'Right', bbox: [515, 420 + row * 24, 885, 438 + row * 24] })
  const native = page(words)
  const groups = pdfPageGroups(native, [
    // 图块横跨两栏（真实的大图就是这样）。
    { id: 'figure', type: 'image', page: 1, bbox: [115, 85, 890, 400], sourceText: '' },
    { id: 'left', type: 'text', page: 1, bbox: [110, 405, 492, 930], sourceText: '' },
    { id: 'right', type: 'text', page: 1, bbox: [505, 405, 890, 930], sourceText: '' },
  ])
  const body = groups.filter(group => group.id === 'left' || group.id === 'right')
  // ① 正文两栏各一整段：图内碎字不能把它们的行切开。
  assert.equal(body.length, 2, '正文两栏各一段；修复前是 8 段（每行一段、左右交替）')
  // ② 两栏不交替 —— 拖选不串栏的直接条件。
  assert.deepEqual(body.map(group => (group.bbox[0] < 500 ? 'L' : 'R')), ['L', 'R'])
})


/**
 * 🔴 回归：**窄栏间沟 + 居中元素挡沟**，两道判据一起把双栏页判成单栏。
 *
 * 症状（用户实测，Robert G. Keys 1981 第 1 页）：只从左栏往下拖选，右栏整片跟着涂蓝。
 *
 * 两个根因，缺一这条用例都可能在旧实现上是绿的：
 *
 *  ① **沟太窄**。该页左栏右沿 484、右栏左沿 498，沟宽 14.1，行高 14.13 —— 只有
 *     1.03 个行高。而门槛是 1.6 个行高，这道沟从一开始就不可能被认定。
 *  ② **居中元素挡沟**。标题折行 "Processing"（x 403.9–578.1）、作者行
 *     "ROBERT G. KEYS"（x 422.7–551.5）、页脚 ISSN 号（x 332–648.7）三行横跨栏间沟，
 *     在沟上盖了 58.8 高 —— 正好等于沟上全部覆盖量。它们既不属于任何一栏，又都
 *     **不够通栏宽**（中位行宽 410、门槛 615；它们只有 174 / 129 / 317），逃不掉
 *     通栏豁免，于是整道沟被判死。
 *
 * 后果：一道沟都切不出来 → 阅读顺序退化成一维 y 序 → DOM 里左右两栏逐行交替
 * （实测该页 73 个 DOM 段、50+ 次左右切换）→ 浏览器按 DOM 线性区间铺选区，右栏跟着涂蓝。
 *
 * 修好后该页变成 22 段：左栏 8 块连续（y 203–862）、右栏 8 块连续（y 202–867）。
 */
test('窄栏间沟被居中元素挡住时仍要切出栏位（回归：拖选左栏涂到右栏）', () => {
  // 🔴 夹具的几何条件是实测约束出来的，四个条件缺任何一个，旧实现都不会交替、
  // 这条用例就成了**假绿**（第一版的两个夹具都栽在这里，反向验证时才发现）：
  //
  //  ① 沟**窄**到 1.6 个行高以内（左栏右沿 484、右栏左沿 498，沟 14，行高 14.13）；
  //  ② 两栏的基线**错开**（右栏每行比左栏低 6，且行距乘 1.0 —— 关键在于"不同步"，
  //     同步时旧实现按 y 排恰好还是左前右后，看不出问题）；
  //  ③ 有**居中元素**横跨沟（标题折行 / 作者行 / 页脚），把沟盖死且不够通栏宽；
  //  ④ 行列按 PDFium 的**内容流顺序**喂（L0 R0 L1 R1 …）。
  //
  // 旧实现在这组几何下产出 32 段、逐行左右交替（实测）。
  const words = []
  const pitch = 14.13
  const rows = 16
  for (let i = 0; i < rows; i += 1) {
    const yl = 200 + i * pitch
    const yr = 200 + i * pitch + 6
    words.push({ text: 'L' + i, bbox: [64, yl, 484, yl + 11] })
    words.push({ text: 'R' + i, bbox: [498, yr, 916, yr + 11] })
  }
  const bodyTop = 200
  const bodyBottom = 200 + rows * pitch + 20
  // 居中元素：横跨沟、宽 174 / 129 / 317，全部够不到"通栏"门槛。
  words.push({ text: 'Processing', bbox: [403.9, bodyTop - 40, 578.1, bodyTop - 10] })
  words.push({ text: 'ROBERT', bbox: [422.7, bodyTop - 24, 551.5, bodyTop - 10] })
  words.push({ text: '0096-3518', bbox: [332.0, bodyBottom, 648.7, bodyBottom + 14] })

  const native = page(words)
  // 🔴 居中元素必须**各占自己的块**。挂在左右栏的块上时，它们会被归进那一栏，
  // 于是"左栏一段、右栏一段"这条断言永远成立 —— 旧实现也能通过（第一版就是这么假绿的）。
  const groups = pdfPageGroups(native, [
    { id: 'left', type: 'para', page: 1, bbox: [55, bodyTop - 5, 490, bodyBottom - 20], sourceText: '' },
    { id: 'right', type: 'para', page: 1, bbox: [495, bodyTop - 5, 925, bodyBottom - 20], sourceText: '' },
    { id: 'title', type: 'heading', page: 1, bbox: [400, bodyTop - 45, 582, bodyTop - 5], sourceText: '' },
    { id: 'author', type: 'para', page: 1, bbox: [420, bodyTop - 28, 555, bodyTop - 5], sourceText: '' },
    { id: 'footer', type: 'page_number', page: 1, bbox: [328, bodyBottom - 20, 652, bodyBottom + 18], sourceText: '' },
  ])
  const seq = groups.map(group => group.id)
  // 正文两栏各只能出现**一段**。逐行交替时这里会是 32 段。
  assert.equal(seq.filter(id => id === 'left').length, 1, '左栏只该有一段；实得 ' + seq.join(','))
  assert.equal(seq.filter(id => id === 'right').length, 1, '右栏只该有一段；实得 ' + seq.join(','))
  // 左栏整块在前、右栏整块在后 —— 中间不夹对侧的任何一段。
  assert.equal(seq.indexOf('left') < seq.indexOf('right'), true, '左栏要排在右栏之前；实得 ' + seq.join(','))
})

/**
 * 同一页的**反向**约束：居中豁免不能放行到一个孤字身上。
 *
 * 实测（另一篇双栏论文第 1 页）：x=484–492 处挂着一个孤字 "1"（宽 8、高 11）。
 * 它落在页面中线附近，若只按"贴近中线 + 不够通栏"豁免，就会在它身上切出一道假沟，
 * 把一个完整的右栏劈成两段 —— DOM 段数由 0 变 1。
 *
 * 判据必须同时要求：这一行自己占正文宽度的一大截（≥ 中位行宽 30%）。
 */
test('页面中线上的孤字不算居中元素，不在它身上切出假栏（回归：右栏被劈成两段）', () => {
  const words = []
  let y = 200
  for (let i = 0; i < 12; i += 1) {
    words.push({ text: 'L' + i, bbox: [64, y, 484, y + 11] })
    words.push({ text: 'R' + i, bbox: [502, y + 0.4, 887, y + 11.4] })
    y += 14.13
  }
  // 孤字：落在中线（约 484–502 之间），宽度只有 8。
  words.push({ text: '1', bbox: [484, y + 20, 492, y + 31] })

  const native = page(words)
  const groups = pdfPageGroups(native, [
    { id: 'left', type: 'para', page: 1, bbox: [55, 190, 490, y + 10], sourceText: '' },
    { id: 'right', type: 'para', page: 1, bbox: [495, 190, 895, y + 40], sourceText: '' },
  ])
  // 右栏只该出现一段。孤字若被当成居中元素，右栏会被这道假沟切成两段。
  // 右栏只该出现一段。孤字若被当成居中元素，右栏会被这道假沟切成两段（right#1）。
  const rightParts = groups.filter(group => group.id === 'right')
  assert.equal(rightParts.length, 1,
    '右栏不该被孤字劈开；实得 ' + groups.map(g => g.id + '#' + g.part).join(','))
})
