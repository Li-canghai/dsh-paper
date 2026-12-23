# 阅读底色与纸色渲染方案

> 状态：已实施（m4 落地，m9 换成上游两趟管线）。本页保留当初的取舍与验收口径，供日后回看「当初承诺了什么」。
> 存储契约见 [SPEC 的「客户端偏好」](SPEC.md#客户端偏好localstorage)，方向性选择见 [DECISIONS D219](DECISIONS.md)，
> 踩过的坑见 [PITFALLS 146 / 147](PITFALLS.md)。
> 上游数值逐字取自 dsh-nocturne 的 `src/core/state.js`（`PAPERS` / `LIGHT_INK` / `DARK_INK` 与三路展开），本地不做任何调色。

## 0. 背景与目标

阅读器此前只有一套白底深墨的观感，切到宿主深色主题时正文栏仍旧发白，读起来刺眼；也没有「纸张质感」这一档。
目标：给阅读页一整套「明暗 + 纸色」外观 —— 读者在设置页选浅色 / 跟随 / 深色三档，每档各自决定开不开纸色、
用哪一张纸；整个阅读器界面（正文、译文、顶栏、侧栏、卡片、边框）跟着换色，PDF 原页由服务端按同一纸色重渲染。

## 1. 九条决策

1. **设置页三签**：设置页的分区是「阅读 / 解析 / 翻译」三签；阅读签是「PDF 阅读」（明暗三档 + 纸色）与
   「阅读器」（右侧栏按篇留页签）两组。解析签放着「解析」（文档语言 / 扫描件 OCR / arXiv 源码），
   翻译签放着「翻译 / 范围 / 模型」——一组只出现在自己那一签里（用户报过「解析与阅读器的设置
   长在翻译签上」，那是三组挤在同一张卡、整张挂在翻译签下的结果）。
   门面卡常驻页首，不进任何一签。
2. **明暗三档**：`light` 浅色 / `auto` 跟随 / `dark` 深色。`auto` 按宿主实际明暗（`body`/`documentElement` 的背景亮度，
   阈值 140）解析成 light 或 dark；探测不到按 light。
3. **纸色逐档独立**：三档各自记一份「开纸色 + 用哪张纸」，互不覆盖；切档只是把纸色开关与六张纸切到那一档的值。
4. **六张纸完全照上游**：`cotton` / `laid` / `linen` / `onionskin` / `parchment` / `night`，每张纸的亮/暗变体纸色、
   墨色（`ink` / `inkMuted` / `inkFaint`）与 `surface` 材质参数逐字取自 nocturne，不做调色。夜纸是唯一原生暗的一张。
5. **纸面 = 上游 dsh-nocturne 的两趟管线，画布是乘法层**：SURFACE 趟把纸样与法线画进 MRT 的两张 RGBA8 纹理
   （`layout(location=0/1)`），LIGHT 趟采样它们合成到一张全屏 canvas；canvas 以 `mix-blend-mode:multiply` 盖在
   `.paper-reader` 的 `background:var(--paper-bg)` 上 —— **纸色由 CSS 出、材质由 canvas 出**，与上游同一分工。
   着色器逐字照抄上游 `src/core/shaders.js`，**灯固定关闭**（`uLamp=0`）：没有灯位、没有指针光、没有三档光源。
6. **PDF 页由服务端按纸色重渲染**：`/page-image` 收 `paper=<纸样>-<light|dark>`，服务端把纸底色以 `#rrggbb` 透传给
   pypdfium2 helper 做乘算合成，换纸即换一套缓存文件。
7. **整个阅读器界面换色**：`readerSheetCss()` 按「纸色关的浅/深两条 + 六张纸 × 亮暗十二条」生成 `--paper-*` 覆盖规则，
   落在 `.paper-reader[data-reader-paper=…][data-reader-appearance=…]` 上，正文、译文、顶栏、侧栏、卡片、边框一起换。
8. **偏好存 localStorage**：`dsh-paper:reader-scheme`（三档各自的开关 + 纸样）与 `dsh-paper:reader-scheme-active`
   （当前档）。全局一份、不按论文分，不进插件运行数据，换机器不跟走。
9. **排版控件不搬**：字号 / 行距 / 字体族（D195）那套排版控件留原处，不与明暗 / 纸色混在一起。

## 2. 实现架构

### 单一来源 + 同步闸门

纸样的唯一来源是 `lib/paper-sheets.js`（纯表 + 纯函数），`scripts/sync-paper-sheets.mjs` 把它原样嵌进
`lib/client.js` 的 `// BEGIN PAPER SHEETS` 标记块（拼接时剥行首 `export `），宿主半边与浏览器半边共用同一份源码。
`--check` 挂在 `npm run check` 里，源与产物不同步即失败。

### 05 分片：渲染层与回退

`lib/client-parts/05-paper-surface.js`（同步进 client.js）承载全部渲染逻辑：

- `resolveReaderTheme(scheme, groups, hostAppearance)`：纯函数，把「当前档 + 三档设置 + 宿主明暗」解析成
  `{ scheme, appearance, paperOn, paperSheet, paperKey, variant, vars }`。非法 scheme 夹回 auto（跟随宿主）、非法纸样夹回首张纸。
- `readerSheetCss()`：生成 14 条 `.paper-reader[data-reader-paper=…][data-reader-appearance=…]` 覆盖规则。
- `createPaperSurface(options)`：建 WebGL2 纸面渲染器（上游 `PaperLight` 的两趟管线 + MRT）。**四条回退路径，
  任何一条都返回 null、不挂画布、不抛错**，调用方退回 CSS 平色纸底（`background:var(--paper-bg)`，纸与墨都可读）：
  1. 没有 `document` / 建不出 canvas / canvas 没有 `getContext`；
  2. 拿不到 WebGL2 —— MRT 的 `drawBuffers` 只有 WebGL2 有，**不写 100 es 的第二套着色器**，直接回退；
  3. 着色器编译或链接失败；
  4. 上下文在创建时就已丢失；运行期丢失时 `render()` 直接早退，画面停在最后一帧、界面不崩。

  MRT 资源：FBO + 两张 `RGBA8` 纹理（`texStorage2D`，挂 `COLOR_ATTACHMENT0/1`）+ `drawBuffers` 点名两个附件。
  尺寸一变必须整组重建（`texStorage2D` 是不可变存储），所以 `resize()` 里重建 FBO 与纹理。

  uniform 取值（**材质一律不动**）：`uSize`=CSS 宽高、`uScale`=devicePixelRatio、`uSeed`=3.7、`uFold`=height×0.38、
  `uPaper`=`clamp(sqrt(w*h)/700, 0.9, 1.9)`、`uTexture`=1，surface 六参数取自纸样。LIGHT 趟灯相关的位全部固定：
  `uLamp=0`、`uAmbient=1`、`uTint=(1,1,1)`、`uSource=0`、`uSoft=0`、`uExposure=1`、`uRelief=1.44`
  （=2×`SETTINGS.paperIllumination`）、`uGrain=0.1`（`prefers-reduced-motion` 时 0）、`uTime`=秒；另有防 NaN 的
  `uLightPos=(0,0,1)`、`uLightDir=(0,0,-1)`、`uCone=(0,1)`、`uWindow=(0,0,0,0)`、`uPanes=(1,1,0,0)`。
  `uAmbientTint` 取上游默认房间色 `#241a14`：`tintChannel(c) = 1+((0.6+c*1.5)-1)*0.4 = 0.84+0.6c` →
  `(0.924706, 0.901176, 0.887059)`。

  重绘：SURFACE 趟只在尺寸/纸样/明暗变化后重建，LIGHT 趟在这些变化时重画；**不常驻 rAF 循环**，每次重绘经
  `requestAnimationFrame` 合帧，`uTime` 只抖颗粒（`prefers-reduced-motion` 时与 `uGrain` 一起归零）。

画布层级：`.paper-surface{position:absolute;inset:0;z-index:2;pointer-events:none;mix-blend-mode:multiply}` 是
**纹理层** —— 压在页图与底色之上、文字之下。顶栏、正文块、页注与翻页栏显式 `position:relative;z-index:3`，
所以纸纹盖得住页图与顶栏，却压不暗文字（浅色纯黑、深色纯白）。直系子节点只保留 `position:relative`、
**不给 z-index**：一旦它们成了层叠上下文，里面的页图就再也压不到画布之下。

纸色底：`.paper-reader[data-reader-paper]:not([data-reader-paper="none"]){background:var(--paper-bg)}` ——
**只在开了纸色时**给阅读器上纸色（纸色关时保持原来的透明，交给宿主的底）。它同时是 GL 不可用时的平色纸底，
也是 canvas 乘的那一层；两者是同一条契约的两半，谁都不能单独删。

深色档：PDF 页图按白纸取（**不带** `paper=`），CSS `filter:invert(1)` + `mix-blend-mode:screen` 落到深色纸底上 ——
multiply 会把白字压成纸色，screen 才是「黑底变纸色、白字留白」的那一条。页框底色是 `var(--paper-bg)`，
深色纸下不再露出白框。

### 设置面与阅读器之间只经 localStorage 传值

设置卡（`ReaderSchemeCard`）写 `dsh-paper:reader-scheme` / `dsh-paper:reader-scheme-active`；阅读器读同一对键
（`readReaderScheme` / `readReaderSchemeActive`）后算 `readerTheme`。两者之间没有桥、没有事件、没有共享 React 状态。
代价：改完设置，已挂载的阅读器要重新挂载（重新打开一篇）才重新读键 —— 见第 4 节风险。

### /page-image 的 paper 参数与缓存身份

`/page-image?documentId=&page=&width=&paper=&crop=`。`paper` 缺省不带（与接入前逐字节一致）；带了必须是
`<纸样>-<light|dark>`，三段各自过白名单，任一不过回 400。纸色段只进**缓存文件名**、不进缓存目录：目录仍按
内容标识（`documentId` 或 PDF 的 sha256）分，文件名是 `<页码>@<宽度>-p-<纸样>-<外观>[-crop].webp`。纸底色（`#rrggbb`）
透传给 helper 做乘算合成，同一页不同纸色是两套像素，换纸不能命中旧图。

## 3. 验收清单

实际跑过（m9 换成两趟管线后重跑）：

- `node --check lib/paper-sheets.js` / `lib/client-parts/05-paper-surface.js` / `lib/client.js` → 全部通过（语法）。
- `node scripts/sync-client-parts.mjs` 生成 `lib/client.js`，`--check` 通过（分片与产物同步）。
- `node test/reader-theme.test.js` → **10 passed**（含两趟接线的替身 WebGL2 用例）。
- 回归：`reader-render` 22、`reader-pdf-flip` 2、`reader-page` 19、`reader-view` 70、`client-css` 38、`settings-card` 12，全绿。
  🔴 本沙箱里 `node --test <file>` 会因 `spawn EPERM` 直接失败（受限档拒绝带管道 stdio 的子进程），
  所以逐个文件用 `node test/<file>.test.js` 在进程内跑 —— 等价于单文件跑，不是跳过。
- `node scripts/check-doc-refs.mjs` → 通过（代码引用的 89 个决策编号都有交代；新增 D219 已落进 DECISIONS.md）。
- `pnpm docs:check` → 未在本工作树跑（需要 dsh-compatibility-check 的依赖）。

## 4. 风险与未验证边界

- **GLSL 未真机编译、像素未比对**：测试用一个只记账的 WebGL2 替身验 **JS 侧接线**（两张 RGBA8 纹理、
  `drawBuffers([COLOR_ATTACHMENT0, COLOR_ATTACHMENT1])`、SURFACE 画进 FBO 而 LIGHT 画到画布、`uLamp=0` 等固定值），
  但真实编译与像素不在本沙箱能力内 —— 着色器只在真浏览器里第一次 `createPaperSurface` 成功时才被编译。
  代码层面已做的核对：三段 GLSL 与上游 `src/core/shaders.js` **逐字节一致**（SURFACE 4268 字符、LIGHT 2745 字符，
  NOISE 按上游的 `${NOISE}` 内联）。
- **WebGL1 不移植**：上游管线要 MRT（`drawBuffers` 是 WebGL2 专有），所以只取 `webgl2` 上下文，拿不到就回退，
  不给 WebGL1 另写一套 100 es 着色器。
- **辉光层未移植**：上游还有一张 `mix-blend-mode:screen` 的 glow canvas（`lighting/glow-layer.ts`）。它属于灯，
  灯关着时它没有可画的东西，所以这里不建第二张画布。
- **乘法底要靠 `.paper-reader` 自己出**：canvas 是 `mix-blend-mode:multiply`，乘的就是它下面那层
  `background:var(--paper-bg)`。若哪天有人把这条底色从 `.paper-reader` 上移走，纸面会变成「乘到宿主面板上」；
  两者是同一条契约的两半。
- **深色档页图的 screen 承接底是 `.paper-pdf-page` 的 `background:var(--paper-bg)`**：纸色关时它等于浅/深 token。
  若有人把它改回固定白色，深色纸下页框会重新变白，screen 的黑底也会落到白上。
- **设置页改动需阅读器重挂载才生效**：阅读器在渲染期读一次 localStorage，没有 `storage` 事件监听，改设置不会让已挂载的
  阅读器即时换色；重新打开一篇才生效。
- **pypdfium2 端到端未跑**：`paper` 的乘算合成走 `pypdfium2==5.13.0` / `pillow==12.3.0` 的 helper，本工作树没跑过
  真实渲染（需 uvx 联网下载依赖），服务端合成与 `--paper-pdf-paper` 那条只核对过代码路径、没看过真像素。
