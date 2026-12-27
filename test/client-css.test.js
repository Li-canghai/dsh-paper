/**
 * 客户端样式表的不变量。
 *
 * 🔴 为什么需要这个文件：客户端半的测试替身**没有 CSSOM**，所有用例只断言 React 树。
 * 一个类名"在树上、props 正确"但**在样式表里根本没有规则**，657 个用例一条都抓不到 ——
 * 这不是假设，是实测踩到的：原页 bbox 高亮框（.paper-reader-highlight）与图块图片
 * （.paper-reader-figure-image）都没有规则，界面上表现为"高亮完全不显示"；
 * 原页面板（.paper-reader-page）的 flex:1 又让它在内容撑高的父容器里塌成一行。
 *
 * 这里只钉**四条根因**，不做"每个类名都必须有规则"的全量检查 —— 后者会误伤一批
 * 故意不写规则的类名（父容器是 flex column 时，子元素靠父级排版就够，如
 * .paper-translate-row / .paper-tasks-row）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/** 取出 lib/client.js 里那份模板字符串样式表（它是唯一一份 CSS）。 */
function styleSheet() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const marker = 'const css = ' + BACKTICK
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, '找不到样式表：lib/client.js 里应有 const css 模板串')
  const end = source.indexOf(String.fromCharCode(10) + BACKTICK, start)
  assert.notEqual(end, -1, '样式表模板串没有闭合')
  // 🔴 必须**先剥掉注释**再匹配。样式表里的注释本身会引用选择器（"缺了 .paper-reader-highlight
  // 这条规则就会…"），不剥的话"把规则注释掉"这种最典型的回归在测试里仍然是绿的 ——
  // 反向验证实测踩过：注释掉整条规则，四条断言照过。
  return source.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '')
}

const BACKTICK = String.fromCharCode(96)

test('选区浮层不占正文空间，翻译块限高滚动，编辑按钮保留高度', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-mark-draft'), /position\s*:\s*fixed/)
  assert.match(ruleOf(css, '.paper-mark-draft'), /max-height\s*:/)
  assert.match(ruleOf(css, '.paper-mark-draft'), /overflow\s*:\s*auto/)
  assert.match(ruleOf(css, '.paper-mark-gloss'), /max-height\s*:/)
  assert.match(ruleOf(css, '.paper-mark-gloss'), /overflow\s*:\s*auto/)
  assert.match(ruleOf(css, '.paper-selection-toolbar'), /white-space\s*:\s*nowrap/)
  assert.match(ruleOf(css, '.paper-mark-preview'), /overflow\s*:\s*auto/)
  assert.match(ruleOf(css, '.paper-mark-draft > .paper-input'), /min-height\s*:/)
  assert.match(ruleOf(css, '.paper-selection-editor-actions'), /flex\s*:\s*0 0 auto/)
  assert.equal(ruleOf(css, '.paper-reader-block[data-current="true"]'), null)
})

test('正文块把宿主 font 简写的每一项都接回来，米字体滑杆才不会空转（D200）', () => {
  // 🔴 宿主的 .markdown 用 font: 简写一次定死字号 / 行距 / 字族（MarkdownText.module.css:8，
  // 是 CSS Module 哈希类名，点名打不到）。简写是继承链上的完整重置，落到那一层我们的
  // --reader-*-font-* 就全断了。当年补了字号与行距，**漏了 font-family** ——
  // 症状是「切换字体无反应，换成黑体还是宋体」（用户实测报过）。
  const rule = ruleOf(styleSheet(), '[data-dsh-paper] .paper-reader-layout .paper-reader-block > *')
  assert.ok(rule, '块往下一层必须有一条接回规则')
  for (const prop of ['font-size', 'line-height', 'font-family', 'color']) {
    assert.match(rule, new RegExp(prop + '\\s*:\\s*inherit'), prop + ' 要接回：简写里的每一项都得接')
  }
})

test('接回规则的特异性压得过主题插件，字体才不会被抢走（D201）', () => {
  // 🔴 真实事故：dsh-claude-style 的 typography.css 用
  //   body[data-dsh-claude-style] [data-dsh-claude-part~="markdown"]{font-family:…}
  // 抢走整块的字族，特异性 (0,2,1)。本插件只写两个类名时是 (0,2,0)，低一档必然输，
  // 于是字号、行距跟着读者走，唯独字体纹丝不动。用户实测的计算样式：
  //   --reader-zh-font-family 下发正确、data-pane 也是 zh，块上字族却是主题那套。
  // 🔴 属性与类名**必须在祖先链上分开写**，不能挨在同一条选择器里：
  //    .paper-reader-layout[data-dsh-paper]  ←  这两个不在同一个元素上
  // data-dsh-paper 挂在最外层 div（client.js 的 render），.paper-reader-layout 是它的后代。
  // 挨着写时特异性一样是 (0,3,0)，但这条规则**匹配不到任何元素** —— 用户实测：
  // 字体按钮已经显示「楷体」，正文却纹丝不动。测试只比对规则体是抓不到这种错的。
  const selector = '[data-dsh-paper] .paper-reader-layout .paper-reader-block > *'
  const rule = ruleOf(styleSheet(), selector)
  assert.ok(rule, '接回规则要在')
  assert.match(rule, /font-family\s*:\s*inherit/, '字族必须由本插件说了算')
  // 特异性 (0,3,0) > (0,2,1)：三个类 / 属性的权重严格高于两个类加一个属性选择器。
  const classes = (selector.match(/\./g) ?? []).length
  const attributes = (selector.match(/\[[^\]]*\]/g) ?? []).length
  assert.ok(classes + attributes >= 3,
    '特异性至少 (0,3,0)：' + String(classes + attributes) + ' 不够，' +
    '主题插件的 [data-dsh-claude-part~="markdown"] 那条是 (0,2,1)')
  assert.doesNotMatch(selector, /claude/, '不许依赖别的插件的类名或属性，换主题就失效')
})

test('双语正文中的原文左对齐，避免含公式的英文行被拉开字距', () => {
  assert.match(ruleOf(styleSheet(), '.paper-reader-body-zh .paper-reader-raw'), /text-align\s*:\s*left/)
})

/** 取某个选择器的规则体；没有这条规则返回 null。选择器可以带属性，元字符一律转义。 */
function ruleOf(css, selector) {
  // 转义**全部**正则元字符，不只是点号：属性选择器（.paper-reader[data-dsh-paper]）
  // 里的方括号会被当成字符组，"规则明明在、却匹配不到"是这里最容易骗过人的失败模式。
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 🔴 选择器必须锚在**规则边界**上（行首 / 上一条规则的 }），不能只要求「选择器 + {」相邻。
  // 否则 `[data-pane="notes"] .paper-reader-layout{display:none}` 会抢先被当成
  // `.paper-reader-layout` 那条规则 —— 拿到的是 display:none，断言看起来"规则没写对"，
  // 实际是**取错了规则**。（注释已在上一步剥掉，所以边界字符只可能是换行或 }。）
  const pattern = new RegExp('(?:^|[\\n}])\\s*' + escaped + '\\s*\\{([^}]*)\\}')
  const match = css.match(pattern)
  return match === null ? null : match[1]
}


/** 数某个选择器在样式表里出现几次：重复规则不影响渲染，只会在改样式时把人引到错的那一份上。 */
function countOf(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp('(?:^|[\\n}])\\s*' + escaped + '\\s*\\{', 'g')
  return (css.match(pattern) ?? []).length
}

test('文献库主栏按 Conversation 的可用空间布局，不再依赖旧浮层标记', () => {
  const css = styleSheet()
  const root = ruleOf(css, '[data-paper-main]')
  assert.ok(root, '三栏和独立阅读必须共用主栏布局')
  assert.match(root, /flex:1 1 0;/)
  assert.match(root, /min-height:0;/)
  assert.match(root, /overflow:hidden;/)
  assert.match(root, /z-index:1;/)
  assert.ok(root.includes('margin-block:1px calc(-1 * var(--dsh-composer-height,152px))'))
  for (const selector of ['[data-dsh-paper]', '.paper-lib', '[data-paper-main]']) {
    assert.doesNotMatch(ruleOf(css, selector), /height:100%|100vh/, selector)
  }
  assert.match(ruleOf(css, '[data-dsh-paper]:not([data-paper-main])'), /height:100%/, '侧栏仍撑满宿主')
  assert.match(ruleOf(css, '.paper-next-scroll'), /padding-bottom:calc[(]var[(]--dsh-composer-height/)
  assert.doesNotMatch(css, /--paper-workspace-height/)
  const rows = ruleOf(css, '.paper-lib :is(.paper-lib-cats,.paper-lib-rows,.paper-lib-side)')
  assert.ok(rows, '文献库三个滚动容器必须有留白规则')
  assert.match(rows, /padding-bottom\s*:\s*calc\(var\(--dsh-composer-height/, '留白跟着输入框的实测高度走')
  assert.match(ruleOf(css, '.paper-reader-page'), /padding-bottom\s*:\s*calc\(var\(--dsh-composer-height/, '原页容器同款留白')
})

test('迁移确认框的折叠图标是 dsh-search 同款圆端 chevron，展开时旋转 90°', () => {
  const css = styleSheet()
  const summary = ruleOf(css, '.paper-migration-summary')
  assert.ok(summary, '设置页挂在 .paper-config 下，没有 data-dsh-paper 作用域，必须有自己的 summary 规则')
  assert.match(summary, /list-style\s*:\s*none/, '原生三角必须隐藏')
  assert.match(summary, /display\s*:\s*flex/, '图标与文字同行对齐')
  assert.match(summary, /gap\s*:\s*6px/, '图标与文字间距 6px，与全局 summary 规则一致')
  const marker = ruleOf(css, '.paper-migration-summary::-webkit-details-marker,.paper-migration-summary::marker')
  assert.ok(marker, 'WebKit 原生 marker 也要隐藏')
  assert.match(marker, /display\s*:\s*none/)
  assert.match(marker, /content\s*:\s*''/)
  const icon = ruleOf(css, '.paper-migration-chevron')
  assert.ok(icon, 'chevron 容器必须有规则')
  assert.match(icon, /display\s*:\s*inline-flex/)
  assert.match(icon, /flex\s*:\s*none/)
  assert.match(icon, /color\s*:\s*var\(--dsw-alias-label-caption/, '与 dsh-search 的 chevron 取同一个说明文字色')
  assert.match(icon, /transition\s*:\s*transform/)
  assert.match(ruleOf(css, '.paper-migration-chevron svg'), /display\s*:\s*block/)
  const open = ruleOf(css, '.paper-migration-disclosure[open]>.paper-migration-summary .paper-migration-chevron')
  assert.ok(open, '展开态必须把同一个图形旋转 90° 变成向下')
  assert.match(open, /transform\s*:\s*rotate\(90deg\)/)
  assert.doesNotMatch(css, /\.paper-migration-summary::before/, '不得再给迁移确认框画伪元素三角')
})

test('论文列表关闭原生滚动锚定，由前插逻辑补偿滚动高度', () => {
  const css = styleSheet()
  const rows = ruleOf(css, '.paper-lib-rows')
  assert.ok(rows, '.paper-lib-rows 必须有滚动规则')
  assert.match(rows, /overflow-anchor\s*:\s*none/, '浏览器自动锚定会和手动补 scrollTop 叠加，导致反向加载跳动')
})

test('原页 bbox 高亮框有定位与底色（缺了它就是隐形的块级元素）', () => {
  const css = styleSheet()
  const rule = ruleOf(css, '.paper-reader-highlight')
  assert.ok(rule, '.paper-reader-highlight 必须有规则：没有 position:absolute 时它退回普通块级元素，高亮完全看不见')
  assert.match(rule, /position\s*:\s*absolute/, '高亮框必须绝对定位，才能按 bbox 百分比叠在页图上')
  assert.match(rule, /background\s*:/, '高亮框要有底色，否则只是个空盒子')
  assert.match(rule, /pointer-events\s*:\s*none/, '高亮框不得拦截指针事件：页图下面还有正文与跳转')
})

test('原页承载框是定位锚点（否则百分比会锚到更外层的祖先上）', () => {
  const css = styleSheet()
  const rule = ruleOf(css, '.paper-reader-page-frame')
  assert.ok(rule, '.paper-reader-page-frame 必须有规则')
  assert.match(rule, /position\s*:\s*relative/, '承载框必须 position:relative —— 它是高亮框百分比坐标的参照物')
})

test('原页容器撑满可用高度，且不设高度上限（否则页图被裁、下方留白）', () => {
  const css = styleSheet()
  const rule = ruleOf(css, '.paper-reader-page')
  assert.ok(rule, '.paper-reader-page 必须有规则')
  // P21 之后它只服务**主栏**（右栏那份已删），主栏的 .paper-reader 是 height:100% 的 flex column，
  // 所以这里必须 flex:1 吃满、min-height:0 让 overflow:auto 真的生效。
  assert.match(rule, /flex\s*:\s*1(?![0-9.])/, '.paper-reader-page 要 flex:1 吃满主栏高度')
  assert.match(rule, /min-height\s*:\s*0/, 'min-height:0 不能省：不归零的话长内容会把容器顶开而不是滚动')
  // 🔴 曾经写过 max-height:60vh，用户实测报的"文章和对话框之间有空隙"就是它 ——
  // 页图被裁在 60vh 处，下面留一块空白，而主栏本来还有空间。
  assert.doesNotMatch(rule, /max-height\s*:/, '不能给高度上限：页图会被裁掉、下方留白')
})

test('PDF 翻页与缩放控制位于右侧正文滚动区之外', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-pdf-controls'), /flex\s*:\s*0 0 auto/)
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const controls = source.indexOf("className: 'paper-pdf-controls'")
  const layout = source.indexOf("ref: layoutRef")
  assert.ok(controls > 0 && controls < layout)
  assert.match(ruleOf(css, '.paper-pdf-text'), /position\s*:\s*absolute/)
  assert.match(ruleOf(css, '.paper-pdf-word'), /color\s*:\s*transparent/)
  assert.match(ruleOf(css, '.paper-pdf-word'), /user-select\s*:\s*text/)
  assert.match(ruleOf(css, '.paper-pdf-block'), /pointer-events\s*:\s*none/)
  assert.doesNotMatch(ruleOf(css, '.paper-pdf-block'), /inset\s*:\s*0/)
  // 行间空白保留拖选命中区，但不能被一整片蓝色背景涂满。
  assert.match(ruleOf(css, '.paper-pdf-line::selection'), /background\s*:\s*transparent/)
  assert.match(ruleOf(css, '.paper-pdf-word::selection'), /background\s*:\s*rgba\(66,133,244,\.22\)/)
  assert.match(ruleOf(css, '.paper-pdf-char::selection'), /background\s*:\s*rgba\(66,133,244,\.22\)/,
    '逐字子层必须选中同色，字间不能出现透明断缝')
  assert.doesNotMatch(css, /\.paper-pdf-glyphs/, '字形盒子合并进词盒，不再单独一层')
})

// 翻页线（用户裁定）：只在 PDF 原页之间画横线 —— 正文/译文/双语那条流不插页边界。
test('PDF 页与页之间有一条翻页线，且不改页栈间距', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-pdf-slot'), /position\s*:\s*relative/,
    '页位要能定位伪元素')
  const seam = ruleOf(css, '.paper-pdf-slot + .paper-pdf-slot::before')
  assert.notEqual(seam, null, '翻页线挂在后一页的页位上：第一页之前不该有线')
  // 🔴 页位是 flex 容器：伪元素不入流，才不会多出一个 flex item 把页面挤开。
  assert.match(seam, /position\s*:\s*absolute/)
  assert.match(seam, /border-top\s*:\s*1px solid var\(--paper-border\)/, '要画出来是一根实线')
  assert.match(seam, /pointer-events\s*:\s*none/, '线不能挡住选字层的命中')
  // 间距仍由页栈那条 gap 定 —— 画线不该顺手改页面间距。
  assert.match(ruleOf(css, '.paper-pdf-stack'), /gap\s*:\s*calc\(14px/, '页缝间距不变')
})

test('PDF 选字只命中物理行，透明段落外框不能遮挡相邻正文', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-pdf-line'), /pointer-events\s*:\s*auto/)
  assert.match(ruleOf(css, '.paper-pdf-word'), /display\s*:\s*inline-block/)
  // 词盒就是 PDF 词框：字形不参与撑宽（撑宽在 inline style 里用字距做），
  // 盒子自己裁掉溢出，选区才不会画到相邻词上。
  assert.match(ruleOf(css, '.paper-pdf-word'), /overflow\s*:\s*hidden/)
})

test('PDF 文字以字距匹配原页宽度，逐词缩放会使浏览器算错段尾光标', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 连续滚动后，一页的文字层由 pdfPageNode 画（页栈容器只负责把页排开）。
  const start = source.indexOf('const pdfPageNode = ')
  assert.notEqual(start, -1, '找不到单页渲染函数 pdfPageNode')
  const end = source.indexOf('const pdfPageView = ', start)
  assert.notEqual(end, -1, '找不到页栈容器 pdfPageView')
  assert.ok(source.slice(start, end).includes('pdfTextLayer(activePdf, pdfMeasureRef, pdfSelectionRef, citeHandlersRef)'))
  const layerStart = source.indexOf('function pdfTextLayer(')
  const layerEnd = source.indexOf('function NextPdf(', layerStart)
  assert.ok(layerStart >= 0 && layerEnd > layerStart)
  const layer = source.slice(layerStart, layerEnd)
  assert.match(layer, /node\.style\.letterSpacing/)
  assert.doesNotMatch(layer, /scaleX\(/)
  assert.match(layer, /node\.style\.wordSpacing/, '词间真实 gap 不得混进字母宽度')
  // 🔴 比例尺来自**这一页自己的**文字层（参数），不是闭包里那个"永远指向当前页"的变量 ——
  // 页栈里同时挂着前后各一页，用错那一份会让相邻页的选字层整片偏出去。
  assert.match(layer, /pdfGlyphAdvances\(word, activePdf\.width \/ 1000\)/)
  assert.match(layer, /className: 'paper-pdf-char'/)
  // 裁边切换时，旧裁边档坐标不得继续叠到新页图上 —— 页栈版把这条判据收紧到了页身份键里
  // （见 pdfStackKey：裁边档是 key 的一部分，换档就是换一份数据，不可能互相顶替）。
  assert.match(source, /function pdfStackKey\(documentId, page, crop\)/)
  assert.match(source, /return id \+ '\|' \+ number \+ '\|' \+ \(crop \? '1' : '0'\)/)
})

test('阅读区滚动交给正文那一层，顶栏在滚动区之外（顶栏留得住且不留缝）', () => {
  const css = styleSheet()
  // 🔴 D148：顶栏**不能**在滚动容器里。原来靠 sticky 钉在外层 .paper-scroll 上，实测粘不住 ——
  // 那个容器是列表与阅读共用的、还带 12px padding，滚起来顶栏上方漏出一行正文。
  const head = ruleOf(css, '.paper-reader-head')
  assert.ok(head, '.paper-reader-head 必须有规则')
  assert.match(head, /flex\s*:\s*0\s*0\s*auto/, '顶栏不参与伸缩，否则会被正文挤扁')
  assert.doesNotMatch(head, /position\s*:\s*sticky/, '不再靠 sticky —— 顶栏要留在滚动容器**之外**')
  assert.doesNotMatch(head, /top\s*:\s*0/, '同上：有 top:0 说明它还是 sticky')
  const layout = ruleOf(css, '.paper-reader-layout')
  assert.ok(layout, '.paper-reader-layout 必须有规则')
  assert.match(layout, /overflow\s*:\s*auto/, '正文那一层自己滚')
  assert.match(layout, /min-height\s*:\s*0/, 'min-height:0 不能省：不归零的话长内容把容器顶开而不是滚')
  assert.match(layout, /flex\s*:\s*1(?![0-9.])/, '正文吃满顶栏以下的高度')
  // 外层在阅读视图下必须停止滚动 —— 否则会出两个滚动条，正文与顶栏又各滚各的。
  const outer = ruleOf(css, '.paper-scroll[data-view="reader"]')
  assert.ok(outer, '阅读视图下外层要有一条自己的规则')
  assert.match(outer, /overflow\s*:\s*hidden/, '外层在阅读视图下不滚')
})

test('阅读器纸纹按包含内边距的外框重绘', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('const surface = createPaperSurface({ host: root')
  const surface = source.slice(start, source.indexOf('surface.dispose()', start))
  assert.match(surface, /observer[.]observe[(]root, [{] box: 'border-box' [}][)]/)
})

test('启用纸色的正文、笔记和边注滚动条只给滑块上色', () => {
  const rule = ruleOf(styleSheet(), '.paper-reader[data-reader-paper]:not([data-reader-paper="none"]) :is(.paper-reader-layout,.paper-notes,.paper-discuss)')
  assert.ok(rule?.includes('scrollbar-color:var(--paper-muted) transparent'))
})

test('五个阅读档共用铺满规则，内容留白在纸面内', () => {
  const css = styleSheet()
  const outer = ruleOf(css, '.paper-scroll[data-view="reader"]')
  assert.match(outer, /flex:\s*1 1 (?:auto|0)/)
  assert.match(outer, /min-height:\s*0/)
  assert.match(outer, /padding: *0/)
  assert.match(ruleOf(css, '.paper-reader[data-view="reader"]'), /padding: *12px/)
})

test('空笔记不把边注推开，长列表不挤掉边注按钮', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-notes,.paper-discuss'), /flex:\s*0 1 auto/)
  assert.match(ruleOf(css, '.paper-discuss'), /flex-shrink:\s*0/)
  assert.match(ruleOf(css, '.paper-discuss'), /max-height:\s*50%/)
})

test('height:100% 只给主栏那份 .paper-reader（右栏 section 也叫这个名字）', () => {
  const css = styleSheet()
  // 🔴 右栏阅读区的 section 类名也是 paper-reader。全局给它 height:100%，
  // 它就被钉成一屏高、内容溢出自己的盒子 —— sticky 顶栏的**包含块**随之只剩一屏，
  // 滚过一屏就不粘了。这个坑不看这条断言根本发现不了。
  const plain = ruleOf(css, '.paper-reader')
  assert.ok(plain, '.paper-reader 必须有规则')
  assert.doesNotMatch(plain, /height\s*:\s*100%/, '高度不能写在通用 .paper-reader 上')
  const scoped = ruleOf(css, '.paper-reader[data-dsh-paper]')
  assert.ok(scoped, '主栏那份（带 data-dsh-paper）要有一条自己的规则')
  assert.match(scoped, /height\s*:\s*100%/, '主栏要撑满高度 —— 原页容器那个 flex:1 靠它算')
})

test('图块图片受容器宽度约束（否则原图按原始像素把正文挤出去）', () => {
  const css = styleSheet()
  const rule = ruleOf(css, '.paper-reader-figure-image')
  assert.ok(rule, '.paper-reader-figure-image 必须有规则')
  assert.match(rule, /max-width\s*:\s*100%/, '图片必须限制在容器宽度内')
})

test('阅读视图遮蔽兄弟节点的那条规则只有一份，且不与「外层不滚」混同', () => {
  const css = styleSheet()
  const hide = '.paper-scroll[data-view="reader"]>:not([data-view="reader"])'
  const rule = ruleOf(css, hide)
  assert.ok(rule, '阅读视图下必须藏掉非本段的兄弟节点，否则列表会和阅读器同时显示')
  assert.match(rule, /display\s*:\s*none/, '靠 display:none 藏，不用条件卸载（条件卸载会丢滚动位置）')

  // 🔴 这两条不是重复规则：一条作用于**外层容器自身**的 overflow，一条作用于它**直接子节点**的 display。
  // 曾有审查把后者判成「选择器逻辑错误 / 与 overflow:hidden 冲突，应删除」——
  // 删掉它列表就会和阅读器同时出现，所以下面这组断言必须各自都在。
  const outer = ruleOf(css, '.paper-scroll[data-view="reader"]')
  assert.ok(outer, '外层容器自己那条规则必须还在')
  assert.match(outer, /overflow\s*:\s*hidden/, '外层在阅读视图下不滚（滚动交给正文那一层）')
  assert.doesNotMatch(outer, /display\s*:/, '外层那条只管滚动，不该被塞进 display')
})

test('双语分层:原文用主字号主色,译文降一档,且只作用于双语档（D149）', () => {
  const css = styleSheet()
  // 原文那一层：主色 + 主字号（不缩）—— 用户给的参考图里英文就是大而亮的那一层。
  const raw = ruleOf(css, '[data-pane="bi"] .paper-reader-raw')
  assert.ok(raw, '双语档要给原文一条自己的规则')
  assert.match(raw, /color\s*:\s*inherit/, '原文用主色（inherit 继承主题色），不再是次级色')
  assert.doesNotMatch(raw, /font-size\s*:/, '原文不缩字号 —— 它是双语档里的主层')

  // 译文那一层：次级色 + 小一号。
  const zhColor = ruleOf(css, '[data-pane="bi"] .paper-reader-body-zh .paper-reader-block:not(.paper-reader-raw)')
  assert.ok(zhColor, '译文要降成次级色')
  assert.match(zhColor, /color\s*:\s*var\(--paper-muted\)/)
  const zhSize = ruleOf(css, '[data-pane="bi"] .paper-reader-body-zh div.paper-reader-block:not(.paper-reader-raw)')
  assert.ok(zhSize, '译文正文段落要小一号')
  // 🔴 变量在 D195 分成原文 / 译文两套，译文这档减的是**译文自己的**字号。
  assert.match(zhSize, /calc\(var\(--reader-zh-font-size\)\s*-\s*3px\)/)

  // 🔴 三条都带 [data-pane="bi"]。少了它译文档的正文会一起降级 —— 那一档里译文是**唯一**内容，
  // 必须保持主字号主色。通用那条只该留给译文档里未译出来的原文段。
  const generic = ruleOf(css, '.paper-reader-raw')
  assert.ok(generic, '通用那条还在：译文档里未翻译的段落靠它标出来')
  assert.match(generic, /color\s*:\s*var\(--paper-muted\)/, '译文档里未译段落仍是次级色')


})

test('字号与行距真的落到正文上,块间不再白送两段外边距（D150）', () => {
  const css = styleSheet()
  // 🔴 宿主的 .markdown 用 font: 简写把字号与行距定死在 --dsw-font-markdown-base，
  // 又是 CSS Module 的哈希类名，点名打不到 —— 只能从我们的块往下一层把继承链接回来。
  const inheritRule = ruleOf(css, '[data-dsh-paper] .paper-reader-layout .paper-reader-block > *')
  assert.ok(inheritRule, '要有规则把正文根节点的排版接回继承链')
  assert.match(inheritRule, /font-size\s*:\s*inherit/, '少了它字号滑杆不动')
  assert.match(inheritRule, /line-height\s*:\s*inherit/, '少了它行距滑杆不动（用户实测报过）')
  assert.match(inheritRule, /color\s*:\s*inherit/, '少了它双语的次级色传不进正文')
  // 每个块是一份独立的 MarkdownText，宿主的 p{margin:16px 0} 让两块之间白送 32px。
  assert.match(ruleOf(css, '.paper-reader-layout .paper-reader-block > * > :first-child'), /margin-top\s*:\s*0/)
  assert.match(ruleOf(css, '.paper-reader-layout .paper-reader-block > * > :last-child'), /margin-bottom\s*:\s*0/)
  // 🔴 块**自身**是 h3/h4/p 元素，带着浏览器默认的 1em 外边距；flex item 的外边距不折叠，
  // 直接叠在 gap 上。真实引擎实测：div→div 是 10px，碰到 h3 变 25px、碰到 p 变 28px。
  const ownMargin = ruleOf(css, '.paper-reader-layout .paper-reader-block')
  assert.ok(ownMargin, '块自身要有一条把 UA 外边距归零的规则')
  assert.match(ownMargin, /margin-top\s*:\s*0/, 'h3/h4/p 的默认上外边距会叠在 gap 上')
  assert.match(ownMargin, /margin-bottom\s*:\s*0/, '同上，下外边距')
  // 🔴 对着源码里的常量比，而不是写死 1.7 —— 写死的话改常量时这里不会红。
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const constOf = name => {
    const prefix = 'const ' + name + ' = '
    const at = source.indexOf(prefix)
    assert.notEqual(at, -1, '源码里找不到常量 ' + name)
    return Number(source.slice(at + prefix.length).match(/^\d+/)[0])
  }
  // 🔴 D195 起变量分成了原文 / 译文两套，两套的兜底都要与源码常量同口径 ——
  // 只钉一套的话，另一套改了常量不会红，症状是"某个档位一打开字号就不对"。
  const fallbackAt = css.indexOf('.paper-reader{--reader-src-font-size:')
  assert.notEqual(fallbackAt, -1, '通用 .paper-reader 上要有字号与行距的兜底')
  const fallback = css.slice(fallbackAt, css.indexOf('}', fallbackAt))
  const decls = new Map(fallback.slice(fallback.indexOf('{') + 1).split(';').filter(Boolean).map(part => {
    const at = part.indexOf(':')
    return [part.slice(0, at).trim(), part.slice(at + 1).trim()]
  }))
  // 字号带单位（18px），Number('18px') 是 NaN —— 一律用 parseFloat。
  for (const side of ['src', 'zh']) {
    assert.equal(parseFloat(decls.get('--reader-' + side + '-font-size')), constOf('DEFAULT_FONT_SIZE'), side + ' 字号兜底要与 DEFAULT_FONT_SIZE 同口径')
    assert.equal(parseFloat(decls.get('--reader-' + side + '-line-height')), constOf('DEFAULT_LINE_HEIGHT') / 10, side + ' 行距兜底要与 DEFAULT_LINE_HEIGHT 同口径（CSS 是倍率，常量是十分之一）')
    // 🔴 字体族**必须没有**兜底。读者选「系统默认」时那一侧的变量根本不下发，
    // font-family:var(--reader-*-font-family) 于是在计算值阶段整条失效，正文不设字族，
    // 用浏览器自己那套默认字体 —— 那正是这一档要的语义。补一个兜底栈就等于把
    // 「系统默认」偷偷改回宋体，读者改了浏览器默认字体也看不出来。
    assert.equal(decls.get('--reader-' + side + '-font-family'), undefined,
      side + ' 侧不许给字体族兜底，否则「系统默认」档会退化成宋体')
  }
  // 分派层：档位决定用哪一套。少了这三种分派，两套变量存了也没人读。
  assert.match(ruleOf(css, '[data-pane="src"] .paper-reader-layout'), /font-size\s*:\s*var\(--reader-src-font-size\)/, '原文档要用原文那套')
  assert.match(ruleOf(css, '[data-pane="zh"] .paper-reader-layout'), /font-size\s*:\s*var\(--reader-zh-font-size\)/, '译文档要用译文那套')
  const biRaw = ruleOf(css, '[data-pane="bi"] .paper-reader-layout .paper-reader-raw')
  assert.ok(biRaw, '双语档里原文段要单独分派回原文那套')
  assert.match(biRaw, /font-family\s*:\s*var\(--reader-src-font-family\)/, '双语档原文段的字体要能单独设')
})

test('双语档给译文一条左侧竖条,原文与未译段不挂（D151）', () => {
  const css = styleSheet()
  const bar = ruleOf(css, '[data-pane="bi"] .paper-reader-body-zh .paper-reader-block:not(.paper-reader-raw)')
  assert.ok(bar, '双语档译文要有一条竖条规则')
  assert.match(bar, /border-left\s*:\s*2px solid var\(--paper-border\)/, '竖条与并排档原文那条同款中性灰')
  assert.match(bar, /padding-left\s*:\s*8px/, '缩进把译文排到原文里侧')
  // 🔴 同一列里还落着**没译出来**的原文段（它也是这一列的子节点），不能被挂上译文的条。
  // 选择器里那个 :not(.paper-reader-raw) 就是干这个的，删了它未译段落会长出一条假竖条。
  // 🔴 同一列里还落着**没译出来**的原文段，它不该挂译文的条 —— ruleOf 能取到上面那条本身就说明
  // 选择器带着 :not(.paper-reader-raw)。这里再钉一条：**不存在**去掉 :not 的更宽版本，
  // 否则未译段落会长出一条假竖条（它属于原文那一层）。
  assert.equal(countOf(css, '[data-pane="bi"] .paper-reader-body-zh .paper-reader-block'), 0, '不该有去掉 :not 的更宽规则')
})

test('文本高亮同时铺底色和画下划线，历史四色标注保留', () => {
  const css = styleSheet()
  // Highlight API 伪元素没有 color 档位,按划线颜色各给一个固定名字;丢了规则就是"有 Range 无样式",横线隐形。
  const ink = new Map()
  for (const color of ['yellow', 'green', 'blue', 'pink']) {
    const rule = ruleOf(css, '.paper-reader-layout::highlight(dsh-paper-mark-' + color + ')')
    assert.ok(rule, color + ' 的 ::highlight 规则必须在')
    assert.match(rule, /text-decoration\s*:\s*underline/, color + ' 要在文字底下画横线')
    const inkMatch = rule.match(/text-decoration-color\s*:\s*([^;}]+)/)
    assert.ok(inkMatch, color + ' 的横线要有自己的颜色')
    ink.set(color, inkMatch[1].trim())
    assert.match(rule, /background-color\s*:\s*rgba\(/, color + ' 要有文字底色')
    // 非行内盒的装饰属性在 ::highlight() 里会被静默丢弃,写了等于没写 —— 横线必须挂在
    // text-decoration 上,而不是某个名字看起来更像"下划线"的盒属性上。
    assert.doesNotMatch(rule, /border-bottom/, color + ' 别用会被丢弃的盒属性画线')
  }
  assert.equal(new Set(ink.values()).size, 4, '四色必须各写自己的横线色 -- 共用 :is(...) 时颜色写错也测不出来')
  // 块级色带仍是兜底层:横线画不出(译文已改 / 围栏 / 公式表格代码 / 旧引擎)的划线靠它示出。
  const band = ruleOf(css, '.paper-reader-marked')
  assert.ok(band, '块级色带 .paper-reader-marked 必须保留')
  assert.match(band, /background\s*:/, '兜底色带要有底色')
  // 🔴 D168:这一块唯一那条划线已经用横线精确画出来时,色带要整体退场 —— 退场靠
  // paintMarkHighlights 挂的属性选择器,规则丢了就变成"整段泛黄 + 一条线"。
  const solo = ruleOf(css, '.paper-reader-marked[data-mark-line="solo"]')
  assert.ok(solo, '画上横线的块要有一条退场规则')
  assert.match(solo, /background\s*:\s*none/, '底色要撤掉')
  assert.match(solo, /box-shadow\s*:\s*none/, '左侧色条也要撤掉,否则整块仍被框住')
})

test('目录抽屉:行是可点的按钮、高度有上限、没有块坐标的行不长成按钮（T20）', () => {
  const css = styleSheet()
  // 用户实测报的「目录块占太多了」:上限从 40vh 收到 32vh。
  const body = ruleOf(css, '.paper-drawer-body')
  assert.ok(body, '.paper-drawer-body 必须有规则')
  assert.match(body, /max-height\s*:\s*32vh/, '高度上限必须收在 32vh')
  assert.match(body, /overflow\s*:\s*auto/, '超出的部分要能滚')
  // 目录页那一层:纵向排、行间 1px、正文不再按 pre 保留空白。
  const toc = ruleOf(css, '.paper-drawer-body.paper-drawer-toc')
  assert.ok(toc, '目录页要有自己那条排版规则')
  assert.match(toc, /display\s*:\s*flex/, '目录是一列,不是一行流')
  assert.match(toc, /white-space\s*:\s*normal/, '继承 pre 的 white-space 会把长标题按原样折行')
  // 🔴 行本身是 button:color 不显式写就是系统默认黑,深色主题里直接看不见。
  const item = ruleOf(css, '.paper-drawer-item')
  assert.ok(item, '.paper-drawer-item 必须有规则:没有规则的行看起来和纯文字一样,没人会去点')
  assert.match(item, /cursor\s*:\s*pointer/, '可点的行要给指针')
  assert.match(item, /color\s*:\s*var\(--paper-text\)/, '颜色必须显式写,button 不继承父级 color')
  assert.match(item, /width\s*:\s*100%/, '整行都要可点,不是只有字上')
  assert.match(item, /text-align\s*:\s*left/, 'button 默认居中,标题左对齐才读得像目录')
  // 当前那一节与正文的 data-current 同色号,一眼能对上。
  assert.match(ruleOf(css, '.paper-drawer-item.active'), /background\s*:/)
  // 没有块坐标的行是文字,不是按钮 —— 看起来能点却没反应比纯文字更坏。
  const note = ruleOf(css, '.paper-drawer-note')
  assert.ok(note, '.paper-drawer-note 必须有规则')
  assert.doesNotMatch(note, /cursor\s*:\s*pointer/, '说明文字不给指针')
})

test('顶栏注入保留自身宽度，阅读模式填满剩余空间', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-reader-inject'), /flex\s*:\s*0 0 auto/)
  assert.match(ruleOf(css, '.paper-reader-view'), /min-width\s*:\s*0/)
})
test('阅读页:段操作条的「注入」结果要落在 [data-view=reader] 这一组里（D176）', () => {
  const css = styleSheet()
  // 🔴 用户报的「注入按钮点击无反应」有一半是可见性:.paper-scroll 按 data-view 只留一组
  // 兄弟,阅读视图下文献库那一段整体 display:none。提示写在那里,点按钮的人一个字都看不到。
  // 这条规则钉住「顶栏自己的提示行」:占满整行(顶栏是 wrap 布局,不占满会竖排一个字一行)。
  const notice = ruleOf(css, '.paper-reader-head > .paper-notice')
  assert.ok(notice, '阅读页顶栏要有自己的提示行规则')
  assert.match(notice, /flex\s*:\s*1\s+0\s+100%/, '提示行要占满一整行')
  assert.match(notice, /display\s*:\s*block/)
})

// ---------- U1 / U4 / U6 / U7 / U8 / U9：令牌层与外观收敛 ----------

const TOKENS = ['--paper-on-accent', '--paper-t-feedback', '--paper-t-surface', '--paper-t-open', '--paper-t-exit', '--paper-t-slide', '--paper-layer-sticky', '--paper-layer-chrome', '--paper-layer-float', '--paper-divider']

test('令牌层：动效、层级、分割线都读变量，面板与设置页共用一个变量段', () => {
  const css = styleSheet()
  const vars = ruleOf(css, ':is([data-dsh-paper],.paper-config)')
  assert.ok(vars, '变量段要同时覆盖面板与设置页外壳')
  for (const name of TOKENS) assert.ok(vars.includes(name), '变量段要有 ' + name)
})

test('任何 z-index 与 transition 时长都取变量，不写字面量', () => {
  const css = styleSheet()
  // 盒内兄弟顺序（-1..9）是允许的字面量；要压过宿主的浮层层级必须取变量，所以只查两位数以上。
  assert.doesNotMatch(css, /z-index\s*:\s*\d{2,}/, '浮层层级只能取 var(--paper-layer-*)')
  assert.doesNotMatch(css, /transition:[^;}]*\d+m?s\b/, 'transition 只能取 var(--paper-t-*)')
})

test('减少动画：五个动效别名一次归零', () => {
  const css = styleSheet()
  const at = css.indexOf('@media (prefers-reduced-motion:reduce)')
  assert.ok(at > 0, '要有减少动画的规则')
  const block = css.slice(at)
  for (const name of ['--paper-t-feedback', '--paper-t-surface', '--paper-t-open', '--paper-t-exit', '--paper-t-slide']) {
    assert.ok(block.includes(name), '减少动画要覆盖 ' + name)
  }
})

test('分段控件：档位由 aria-selected 表达，高亮块靠两个变量定位', () => {
  const css = styleSheet()
  const seg = ruleOf(css, '.paper-seg')
  assert.ok(seg, '分段控件要有外壳规则')
  assert.doesNotMatch(seg, /var\(--paper-accent\)/, '外壳不铺 accent 实底')
  const pill = ruleOf(css, '.paper-seg::before')
  assert.ok(pill, '要有滑动的高亮块')
  assert.match(pill, /--paper-seg-index/, '位置由索引变量决定：三项等宽，不需要量 DOM')
  assert.match(pill, /--paper-seg-count/, '宽度按项数算')
  assert.match(pill, /transition\s*:\s*transform var\(--paper-t-slide\)/)
  assert.ok(ruleOf(css, '.paper-seg>button[aria-selected="true"]'), '选中态读 aria-selected，不再用 .active')
})

/**
 * 按**级联**算一条属性最终生效的值：同特异度下后写的赢。
 *
 * 🔴 为什么必须有这个而不是继续用 `ruleOf`：`ruleOf` 只返回**第一条**匹配的规则体。
 * 一条覆盖规则如果写在被覆盖的那条**前面**、且特异度相同，它会被无声盖掉 —— 规则在、
 * 断言绿、界面没变。D183 的「五档横向滚动」就是这样：`.paper-reader-view>button{flex:0 0 auto}`
 * 写在 `.paper-seg>button{flex:1 1 0}` 之前，两条特异度都是 (0,2,1)，等分规则赢，
 * 按钮永远被压成五等分，横向滚动因而**永不触发**。反向验证：把那条规则整条删掉，
 * 当时的 26 个用例一条都不红。
 *
 * @param {string} css 已剥注释的样式表。
 * @param {(selector: string) => boolean} selectorMatch 这条规则的选择器是否作用于目标元素。
 * @param {RegExp} propertyMatch 要查的属性，第 1 组是值。
 * @returns {string|null} 生效的值；没有任何规则声明它时返回 null。
 */
function winningValue(css, selectorMatch, propertyMatch) {
  let winner = null
  for (const rule of css.matchAll(/(?:^|[\n}])\s*([^{}@\n][^{}]*?)\s*\{([^}]*)\}/g)) {
    const selector = rule[1].trim()
    if (!selectorMatch(selector)) continue
    const value = rule[2].match(propertyMatch)
    if (value !== null) winner = value[1].trim()
  }
  return winner
}

test('阅读视图的五个档位按内容宽度排、能横向滑（D183）', () => {
  const css = styleSheet()
  // 前提一：容器自己横向滚。
  assert.match(ruleOf(css, '.paper-reader-view'), /overflow-x\s*:\s*auto/, '五个档位排不满一行，容器要能横滑')
  // 前提二（也是这一条真正钉的东西）：按钮**不等分**。等分时内容永远不宽于容器，横滑永不触发。
  // 判据必须把**两条规则都算进来**。那个按钮的真实标记是
  // 「div.paper-seg.paper-reader-view > button」，所以 `.paper-seg>button`（通用等分）与
  // `.paper-reader-view>button`（阅读视图覆盖）都选中它、特异度相同，**源码顺序决定谁赢**。
  // 只算后者的话，覆盖写得再靠前也会被当成生效 —— 这条用例第一版就是这样，规则整个删掉
  // 仍然全绿（反向验证抓到）。
  const isSegButton = selector => />\s*button$/.test(selector)
    && (selector.includes('.paper-seg>') || selector.includes('.paper-reader-view>'))
  const flex = winningValue(css, isSegButton, /(?:^|;)\s*flex\s*:\s*([^;]+)/)
  assert.equal(flex, '0 0 auto', '按级联算，生效的必须是 0 0 auto；写成 1 1 0 会把按钮压到比字还窄，横滑不触发')
})

test('英文正文档（src）的原文行用主色，不是次级灰（D183）', () => {
  const css = styleSheet()
  // 🔴 这条规则曾经被挂到 [data-pane="pdf"] 上，理由是「PDF 才是原页」—— 方向反了：
  // PDF 档渲染的是 .paper-pdf-* 那套，树里根本没有 .paper-reader-raw，规则成了死代码；
  // 而 src 档每一行都是 raw:true，于是整档英文被下面的 muted 规则降级成次要色。
  const srcRule = ruleOf(css, '[data-pane="src"] .paper-reader-raw')
  assert.ok(srcRule, 'src 档的原文行要有一条自己的颜色规则')
  assert.match(srcRule, /color\s*:\s*inherit/, 'src 档是英文正文的主场，要主色')
  assert.equal(ruleOf(css, '[data-pane="pdf"] .paper-reader-raw'), null,
    'pdf 档没有 .paper-reader-raw 这个节点，挂在那里是死规则')
})

test('阅读视图的选中态直接给按钮上底色，不再用那条按等宽算的滑块（D187）', () => {
  const css = styleSheet()
  // 🔴 用户截图报过：选中「双语」，高亮块却停在「笔记」右侧。
  // 那条滑块的位移公式是 translateX(index * (自身宽度 + 2px))、宽度按「总宽 / 项数」算，
  // **前提是每项等宽**。阅读视图改成按内容排之后项宽各不相同，用自身宽度当步长只会越错越远。
  // 修法是关掉滑块、给选中项自己上底色 —— 位置天然正确，不需要测量。
  assert.match(ruleOf(css, '.paper-reader-view::before'), /display\s*:\s*none/,
    '阅读视图必须关掉那条按等宽算的滑块')
  const selected = ruleOf(css, '.paper-reader-view>button[aria-selected="true"]')
  assert.ok(selected, '选中态要有一条自己的底色规则')
  assert.match(selected, /background\s*:/, '选中项要有可见的底色，否则滑块关掉后看不出当前档')
  // 其余分段控件（阅读状态那排）仍然等宽，共用滑块要留着。
  assert.ok(ruleOf(css, '.paper-seg::before'), '共享滑块不能一起删掉，阅读状态那排还要用')
})

test('通知收敛与设置页四卡：重复覆盖已删，行有了自己的排版', () => {
  const css = styleSheet()
  assert.equal(ruleOf(css, '.paper-mineru .paper-notice'), null, '设置页拿不到变量那条覆盖已删')
  assert.equal(ruleOf(css, '.paper-parse .paper-error'), null, '削弱换行那条覆盖已删')
  assert.ok(ruleOf(css, '.paper-parse .paper-notice'), '解析面板那条是视觉变体，保留')
  assert.match(ruleOf(css, '.paper-translate-row'), /display\s*:\s*flex/)
})

test('颜色与形状：没有字面量白色，原页图两条重复规则已合并', () => {
  const css = styleSheet()
  // 变量段里的 `,#fff` 是给「没装主题」用的回退值，不算字面量用法。
  assert.doesNotMatch(css, /(?:color|background|border-color)\s*:\s*#fff\b/, '深色下会变成白底白字的那类写法一律走 var(--paper-on-accent)')
  assert.equal(ruleOf(css, '.paper-reader-page-image'), null, '单独一条已并入选择器组')
  assert.ok(ruleOf(css, '.paper-reader-page img,.paper-reader-page-image'))
  assert.equal(countOf(css, '.paper-detail-title'), 1, '同一个选择器只留一条规则')
})

// 详情页动作区（用户裁定）：翻译不再独占整行 —— 落在两列网格左格，右边是「整篇重译」。
// 标题即改名入口：右下角铅笔常驻，点击落到标题块自己身上（不必挂两份处理器）。
test('详情页：翻译与整篇重译同排，标题块右下角有铅笔', () => {
  const css = styleSheet()
  // 🔴 翻译档不许再有自己的一条规则：曾经那条 padding:8px 12px 顶高了**整行**
  // （实测 35.1px vs 其余 28px，用户报「翻译这一行明显更高」）。grid 行高由最高项决定，
  // 所以「某个按钮单独加内边距」在这张网格里必然变成「整行变高」。尺寸一律跟邻档。
  assert.equal(ruleOf(css, '.paper-detail-more>.paper-btn.primary'), null,
    '翻译档不许单独设 padding / 跨行：行高由最高的一项决定，加一档内边距整行都被顶高')
  // 删除仍要独占整行（两段确认的动作给足宽度），别被顺手改掉。
  assert.match(ruleOf(css, '.paper-detail-more>.paper-btn.danger:last-child'), /grid-column\s*:\s*1\s*\/\s*-1/)
  assert.match(ruleOf(css, '.paper-detail-title'), /position\s*:\s*relative/, '铅笔靠它定位')
  const pencil = ruleOf(css, '.paper-detail-title-edit')
  assert.match(pencil, /position\s*:\s*absolute/)
  assert.match(pencil, /right\s*:/, '贴右下角')
  assert.match(pencil, /bottom\s*:/)
  assert.match(pencil, /pointer-events\s*:\s*none/, '点击落到标题块，点图标等同点标题')
  // 编辑框：一行起步、随文字长高、最多 5 行，超出在框内滚动（用户裁定）。
  const editor = ruleOf(css, '.paper-detail-title .paper-detail-title-input')
  assert.match(editor, /field-sizing\s*:\s*content/, '高度跟着内容长，而不是写死一个行数')
  assert.match(editor, /max-height\s*:\s*calc\(5 \* 1\.55em \+ 8px\)/, '最多 5 行')
  assert.match(editor, /overflow-y\s*:\s*auto/, '超过 5 行给滚动条')
  assert.match(editor, /resize\s*:\s*none/, '不许手动拖高度')
})

// 标签框（用户裁定）：与改名框同一形态，只是上限压到 3 行 —— 详情栏里它下面是动作区，
// 5 行会把按钮顶出视野。建议那排是自己画的：原生 datalist 下拉只认 input，多行框拿不到它。
test('详情页标签框：一行起步、最多 3 行，建议排自己画', () => {
  const css = styleSheet()
  const box = ruleOf(css, '.paper-tag-input')
  assert.ok(box, '标签框要有自己的规则')
  assert.match(box, /field-sizing\s*:\s*content/, '高度跟着内容长，而不是写死一个行数')
  // 1 行 = 1.5 × 12px = 18px；三行 54px，加上下内边距 8px 与边框 2px 正好 64px（实测卡在 64）。
  assert.match(box, /max-height\s*:\s*calc\(3 \* 1\.5em \+ 10px\)/, '最多 3 行')
  assert.match(box, /overflow-y\s*:\s*auto/, '超过 3 行给滚动条')
  assert.match(box, /resize\s*:\s*none/, '不许手动拖高度')
  // 建议的按钮不许套 .paper-btn：.paper-lib .paper-btn 那条是 (0,2,0)，会把尺寸又顶回 28px。
  const suggest = ruleOf(css, '.paper-tag-suggest>button')
  assert.ok(suggest, '建议排的按钮要有自己的规则')
  assert.match(suggest, /border\s*:\s*1px dashed/, '虚线表示"还没加"')
  assert.match(ruleOf(css, '.paper-tag-suggest>button[data-active="true"]'), /border-style\s*:\s*solid/, '键盘选中的那一条是实线')
  // 标签外框（用户反馈「高度有点高」）：框里的 × 不许再套 .paper-btn —— 那个类带 min-height:28px，
  // 实测把 21.6px 的框顶成 33.1px，框高于是由按钮决定而不是由字决定。
  const chipX = ruleOf(css, '.paper-chip .paper-x')
  assert.ok(chipX, '标签里的 × 要有一条自己的规则')
  assert.match(chipX, /min-height\s*:\s*0/, '框高由字决定，不由按钮的 min-height 决定')
  assert.match(ruleOf(css, '.paper-chip'), /display\s*:\s*inline-flex/, '文字与 × 在同一行里居中对齐')
  // × 字形（用户反馈「× 有点小」）：11px 的标签、12px 的按钮统一抬到 15px。
  assert.match(ruleOf(css, '.paper-lib .paper-x'), /font-size\s*:\s*15px/, '× 要看得清、点得中')
})

// 弹框的背板与卡片都必须低于宿主 Menu 的浮层（ui-primitives/Menu.module.css 写死 1100，
// 子菜单 1101），否则弹框里点开的下拉会被整个盖住 —— 用户截图报的是「选集合时集合列表跑到
// 对话框下面」「保存搜索那几个按钮点了没反应」。背板早已降到 1000；那两个没有背板、直接挂在
// 列表栏里的卡片变体当时漏改，还顶着 --paper-layer-float(99999)。
test('对话框（背板与卡片）都压在宿主菜单之下', () => {
  const css = styleSheet()
  const backdrop = ruleOf(css, '.paper-dialog-backdrop')
  assert.match(backdrop, /z-index\s*:\s*var\(--paper-layer-dialog,\s*1000\)/,
    '背板用自己的层级（1000），别用 99999 —— 那会盖住宿主的菜单浮层')
  assert.doesNotMatch(backdrop, /--paper-layer-float/, '浮层档（99999）是给正文浮窗用的，弹框背板不该借它')
  // 卡片：凡是 .paper-dialog 的规则，z-index 都不许达到 1100 那一档。
  const offenders = [...css.matchAll(/(?:^|[\n}])\s*([^{}\n]+)\{([^}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: selector.trim(), body }))
    .filter(rule => rule.selector.includes('.paper-dialog'))
    .filter(rule => {
      const at = /z-index\s*:\s*([^;}]+)/.exec(rule.body)
      if (at === null) return false
      const value = at[1].trim()
      const literal = Number(value)
      return value.includes('--paper-layer-float') || (Number.isFinite(literal) && literal >= 1100)
    })
    .map(rule => rule.selector)
  assert.deepEqual(offenders, [], '卡片高过 1100 就把菜单压在后面：只看得见露在卡片外的部分')
  assert.match(ruleOf(css, '.paper-dialog.paper-management-dialog,.paper-dialog.paper-search-dialog'),
    /z-index\s*:\s*var\(--paper-layer-dialog,\s*1000\)/,
    '这两个变体没有背板，层级要自己写，但同样不许高过菜单')
})

// 文件选择框（用户报「选择文件」那一块跟界面不是一套）：原生按钮只认 ::file-selector-button。
test('文件选择框的按钮被显式重画，不落回浏览器原生方框', () => {
  const css = styleSheet()
  const button = ruleOf(css, '.paper-dialog .paper-file::file-selector-button')
  assert.notEqual(button, null, '少了这条，选择按钮就是浏览器自己那套灰底方框')
  assert.match(button, /border\s*:\s*1px solid var\(--paper-border\)/)
  assert.match(button, /background\s*:\s*var\(--paper-card\)/)
  assert.match(ruleOf(css, '.paper-dialog .paper-file'), /width\s*:\s*100%/, '整行宽，与下面的粘贴框对齐')
  // 两个入口（书目文件 / CSL 样式文件）都要带上这个类，否则只修好一半。
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal((source.match(/type: 'file'/g) ?? []).length, (source.match(/type: 'file', className: 'paper-file'/g) ?? []).length,
    '两个 file input 都得挂 paper-file')
})

test('书目与引用样式弹窗在窄栏不被长样式名撑宽，标签不逐字换行', () => {
  const css = styleSheet()
  assert.match(ruleOf(css, '.paper-glossary-row'), /display\s*:\s*flex/, '词条卡片行必须是 flex，保证删除按钮靠右同行显示')
  const card = ruleOf(css, '.paper-biblio-backdrop>.paper-dialog')
  assert.match(card, /min-width\s*:\s*0/, 'min-width:0 覆盖 flex 子项 auto 最小宽度')
  assert.match(card, /max-width\s*:\s*min\(420px,100%\)/, '宽度上限随窄栏内容宽收缩')
  assert.match(ruleOf(css, '.paper-biblio-label'), /white-space\s*:\s*nowrap/)
  assert.match(ruleOf(css, '.paper-biblio-field>*:not(.paper-biblio-label)'), /min-width\s*:\s*0/)
})

/**
 * 样式表是模板字符串，**串内任何反引号都会提前闭合它**（PITFALLS 100c）。
 *
 * 🔴 为什么要有这条：同一类错犯过两次 —— 一次在 .paper-seg 的选择器注释里，一次在
 * --dsw-alias-* 的注释里。两次都是「文档里写着、写的时候没想起」，靠记性守不住。
 * 报错本身极难查：node --check 指向一个与 CSS 毫无关系的标识符，或者整份样式表静默不生效。
 * 🔴 必须看**未剥注释**的原文：styleSheet() 会把注释整段删掉，正好删掉了反引号所在的地方。
 */
test('样式表模板串内部不得出现反引号（PITFALLS 100c）', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const startMarker = 'const css = ' + BACKTICK
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, '找不到样式表')
  const end = source.indexOf(String.fromCharCode(10) + BACKTICK, start)
  assert.notEqual(end, -1, '样式表模板串没有闭合')
  // 起点那一行自己的反引号是开串的，要跳过；只查它之后、闭合反引号之前的部分。
  const body = source.slice(start + startMarker.length, end)
  const offenders = body.split(String.fromCharCode(10))
    .map((line, index) => [index + 1, line])
    .filter(([, line]) => line.includes(BACKTICK))
    .map(([index, line]) => '第 ' + index + ' 行：' + line.trim().slice(0, 60))
  assert.deepEqual(offenders, [], '这些反引号会提前闭合样式表：\n' + offenders.join('\n'))
})

// 设置页三分区（m3）：胶囊标签栏与纸色卡都要有真实规则，选中实底靠 aria-selected 表达。
test('设置页三分区：胶囊标签栏选中实底、纸色卡与置灰都有规则（m3）', () => {
  const css = styleSheet()
  const tabs = ruleOf(css, '.paper-tabs')
  assert.ok(tabs, '.paper-tabs 要有规则')
  assert.match(tabs, /border-radius\s*:/, '标签栏是圆角容器')
  const tab = ruleOf(css, '.paper-tab')
  assert.ok(tab, '.paper-tab 要有规则')
  assert.match(tab, /display\s*:\s*inline-flex/, '图标与文字并排')
  const selected = ruleOf(css, '.paper-tab[aria-selected="true"]')
  assert.ok(selected, '选中态要有一条自己的规则')
  // 选中态照抄 claude-style 的分段控件：抬起的浮层底 + 主文字色，不再用品牌色实底。
  assert.match(selected, /background\s*:\s*var\(--dsw-alias-bg-overlay/, '选中实底是抬起的浮层')
  assert.match(selected, /color\s*:\s*var\(--dsw-alias-label-primary/, '实底上的文字用主文字色')
  assert.ok(ruleOf(css, '.paper-sheet-grid'), '.paper-sheet-grid 要有规则')
  assert.match(ruleOf(css, '.paper-sheet-grid'), /repeat\(6,minmax\(0,1fr\)\)/, '六张纸色卡并排')
  assert.ok(ruleOf(css, '.paper-sheet-swatch'), '纸底色块要有规则')
  const swatch = ruleOf(css, '.paper-sheet-swatch')
  assert.match(swatch, /height\s*:\s*80px/, '纸色示例要够高才看得见纸纹')
  assert.match(swatch, /position\s*:\s*relative/, '纸纹小样要贴着纸色示例叠放')
  assert.match(swatch, /overflow\s*:\s*hidden/, '纸纹小样要裁在示例的圆角里')
  assert.match(swatch, /isolation\s*:\s*isolate/, 'multiply 只和本张纸的底色合成')
  const swatchTexture = ruleOf(css, '.paper-sheet-swatch-texture')
  assert.ok(swatchTexture, '纸色示例要有纸纹层')
  assert.match(swatchTexture, /mix-blend-mode\s*:\s*multiply/, '纸纹乘在纸色底上')
  assert.match(swatchTexture, /pointer-events\s*:\s*none/, '纸纹层不挡纸色卡点击')
  assert.match(ruleOf(css, '.paper-sheet[data-disabled="true"]'), /opacity\s*:/, '纸色关时色卡置灰')
})

// 纸面覆盖（m9 修订）：画布是纹理层 —— 盖住页图与顶栏、文字压在它上面。
// 用户实测报过「顶栏有纸纹、PDF 页没有」：画布原本在 z-index 0（页图之上有内容挡着），
// 页图是服务端乘纸色、不带纹理，于是两块看着不是同一张纸。这三段一起钉住新层级。
test('纸面画布盖住页图与顶栏，文字与控件压在它上面', () => {
  const css = styleSheet()
  const surface = ruleOf(css, '.paper-surface')
  assert.ok(surface, '.paper-surface 要有规则')
  assert.match(surface, /z-index\s*:\s*2/, '画布要压在页图之上')
  assert.match(surface, /mix-blend-mode\s*:\s*multiply/)
  assert.match(surface, /pointer-events\s*:\s*none/, '纸面只是纹理层，不能挡选字')
  // 文字与控件：顶栏、正文块、页注、页级兜底与翻页栏，统一抬到 z-index 3。
  const lift = css.match(/\.paper-reader-head,[\s\S]*?\{([^}]*)\}/)
  assert.ok(lift, '文字与控件要有一条统一的抬升规则')
  assert.match(lift[1], /z-index\s*:\s*3/)
  for (const selector of ['.paper-reader-block', '.paper-reader-page-note', '.paper-reader-page-fallback', '.paper-pdf-controls']) {
    assert.ok(lift[0].includes(selector), selector + ' 也要抬到纸面之上')
  }
  // 直系子节点只定位、不给 z-index：给了就是层叠上下文，页图会重新浮到画布之上。
  const direct = ruleOf(css, '.paper-reader>:not(.paper-surface):not(.paper-cite-pop):not(.paper-mark-draft)')
  assert.ok(direct, '直系子节点的定位规则要在')
  assert.match(direct, /position\s*:\s*relative/)
  assert.doesNotMatch(direct, /z-index/, '直系子节点不能有 z-index')
  // 正文墨色由纸决定：宿主深色主题给的是浅色墨，压在浅色纸上就是白字白纸（用户实测截图）。
  const ink = ruleOf(css, '.paper-reader[data-reader-paper]:not([data-reader-paper="none"])')
  assert.match(ink, /color\s*:\s*var\(--paper-text\)/, '阅读器根要接 --paper-text，正文才能跟着纸走')
  // 页框底色跟着纸色走（原来写死 #fff，深色纸下会露出白框）。
  assert.match(ruleOf(css, '.paper-pdf-page'), /background\s*:\s*var\(--paper-bg\)/)
  // 深色档：页图反相 + screen 铺到深色纸底上（multiply 会把白字压成纸色）。
  const dark = ruleOf(css, '.paper-reader[data-reader-paper]:not([data-reader-paper="none"])[data-reader-appearance="dark"] .paper-pdf-image')
  assert.ok(dark, '深色档页图要有一条自己的规则')
  assert.match(dark, /filter\s*:\s*invert\(1\)/)
  assert.match(dark, /mix-blend-mode\s*:\s*screen/)
  // 非 PDF 渲染的字：浅色纯黑、深色纯白。必须排在 sheet 规则之后（同特异性后写胜）。
  assert.match(ruleOf(css, '.paper-reader[data-reader-paper][data-reader-appearance="light"]'), /--paper-text\s*:\s*#000/)
  assert.match(ruleOf(css, '.paper-reader[data-reader-paper][data-reader-appearance="dark"]'), /--paper-text\s*:\s*#fff/)
})

// Claude Style 设置页对齐：选中态必须能在深色主题里一眼看出来。两种分段控件同抄
// Claude Style 的 0.23.4 规则 —— 深色选中底是 #ffffff24，浅色用 bg-overlay 加软阴影。
test('设置页选中态：顶栏与分段控件照抄 Claude Style 的深浅主题高对比规则', () => {
  const css = styleSheet()
  const tab = ruleOf(css, '.paper-config .paper-tab[aria-selected="true"]')
  assert.match(tab, /background\s*:\s*#ffffff24/, '深色顶栏选中项要有 #ffffff24 底')
  assert.match(ruleOf(css, 'body:not([data-ds-dark-theme]) .paper-config .paper-tab[aria-selected="true"]'), /var\(--dsw-alias-bg-overlay/)
  const seg = ruleOf(css, '.paper-config .paper-settings-segment>button[aria-selected="true"]')
  assert.match(seg, /background\s*:\s*#ffffff24/, '深色分段选中项要有 #ffffff24 底')
  assert.match(ruleOf(css, 'body:not([data-ds-dark-theme]) .paper-config .paper-settings-segment>button[aria-selected="true"]'), /var\(--dsw-alias-bg-overlay/)
  assert.match(ruleOf(css, '.paper-config .paper-settings-segment::before'), /display\s*:\s*none/, '旧白滑块不能盖掉 Claude 选中底')
})

test('任务入口在工具条浮层：默认隐藏，鼠标悬停/聚焦弹出，移出自动消失（D223）', () => {
  const css = styleSheet()
  const pop = ruleOf(css, '.paper-task-pop')
  assert.ok(pop, '任务入口容器有规则')
  assert.match(pop, /position\s*:\s*relative/, '浮层相对工具条按钮定位')
  assert.doesNotMatch(pop, /overflow\s*:\s*hidden/, '容器不能裁掉向下弹出的浮层')
  assert.equal(ruleOf(css, '.paper-task-summary'), null, '左栏旧任务折叠条样式已清掉')

  const popover = ruleOf(css, '.paper-task-popover')
  assert.ok(popover, '浮层有规则')
  assert.match(popover, /position\s*:\s*absolute/)
  assert.match(popover, /display\s*:\s*none/, '默认隐藏，不常驻遮住列表')
  assert.match(popover, /top\s*:\s*100%/, '贴齐按钮下沿，鼠标移进浮层不会跨空隙掉出 hover')
  assert.match(popover, /background\s*:\s*var\(--paper-bg/, '浮层底色不透明，不透视下面的表格')
  const z = Number((popover.match(/z-index\s*:\s*var\(--paper-layer-chrome,\s*(\d+)\)/) ?? [])[1])
  assert.ok(z > 4 && z < 1100, '层级高于表头 sticky(4)、低于宿主 Menu(1100)')

  for (const selector of ['.paper-task-pop:hover .paper-task-popover', '.paper-task-pop:focus-within .paper-task-popover']) {
    const rule = ruleOf(css, selector)
    assert.ok(rule, selector + ' 要有规则')
    assert.match(rule, /display\s*:\s*block/, selector + ' 要把浮层显示出来')
  }
  assert.equal(ruleOf(css, '.paper-task-pop.open .paper-task-popover'), null, '不允许 .open 强制常驻规则')
})
