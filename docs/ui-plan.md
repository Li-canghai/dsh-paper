# dsh-paper 界面优化方案

> 状态：**历史方案（2026-10-25 快照）**。文中行号与 CSS 规则数已随代码漂移，只作设计意图与取舍记录；现行样式以 `lib/client.js` 里的 `css` 模板字符串为准。

> 参照 `Plugins/dsh-claude-style/` 的设计纪律（该插件 `docs/STYLE.md` 的令牌阶梯、形状与分隔线、动效角色、层级分档、弹层配方）。借它的语义与数值，不借它的代码：dsh-paper 的客户端半继续保持无构建、单一产物、只从宿主的 `--dsw-alias-*` 取色。
>
> 行号取自 2026-10-25 的快照。U11 已落地后 `client.js` 从 8040 行增至 8179 行，行号随之漂移；改代码时以类名与函数名为准。

## 1. 盘点的数据

`.runtime/ui-audit/audit.mjs` 把 `lib/client.js` 里的内联样式表按 `}` 切成 416 条规则再统计。复跑：`node .runtime/ui-audit/audit.mjs`。

| 指标 | 数值 | 说明 |
| --- | --- | --- |
| CSS 规则 / 类名 | 416 / 231 | 全部写在一条模板字符串里（`const css =` 到 `client.js:2958`） |
| 「卡片形状」规则 | 30 | 同时声明边框、圆角、底色；其中 16 条用 `--paper-border-soft` |
| `--paper-muted` 出现 | 56 | 次级文字无处不在，字号却分三档 |
| `font-size` 取值 | 6 档：11 / 12 / 12.5 / 13 / 15 / 16px | 12px 占 49 处，13px 只有 5 处 |
| `border-radius` 取值 | 14 档：2 / 3 / 4 / 6 / 7 / 8 / 10 / 12 / 14 / 50% / 999px / 三个变量 | 6px 占 12 处 |
| 不同的 `padding` 组合 | 68 种 | 四向值换着写，读不出间距阶梯 |
| 不同的 `gap` | 12 种：0 / 1 / 2 / 3 / 4 / 5 / 6 / 7 / 8 / 10 / 12px | 6px 占 34 处、8px 占 23 处，事实标准是 6 与 8 |
| `transition` 写法 | 7 种 | 全部内联 `.12s ease` / `.3s`，无一处读变量 |
| `@keyframes` / `animation` | 0 / 0 | 整个客户端半没有一处动画 |
| `prefers-reduced-motion` | 0 | 系统请求减少动画时无回应 |
| `z-index` 硬写 | 7 处：4 / 20 / 30 / 31 / 50 / 60 / 70 | 宿主菜单在 1100，claude-style 的浮层在 99999 |
| 字面量颜色 | `#fff` 11 处、`#d92d20` 6 处、`#f6f7f8` 4 处、`#1677ff` 3 处… | 多数是「设置页拿不到 `--paper-*` 时自带的宿主回退」 |

## 2. 五类结构性问题

### 2.1 同一种语义有两到五套实现

| 语义 | 实现 | 位置 | 后果 |
| --- | --- | --- | --- |
| 三选一控件 | `.paper-seg`（accent 实底 + 白字） | `:2881-2884`，用在主栏详情栏 `:7555` | 同一份「阅读状态」在右栏详情页又是另一套 |
| | `.paper-detail-status`（透明底，选中 accent 淡底） | `:2691-2693`，用在右栏详情页 `:5118` | 两处都能改，长相与位置全不同 |
| | `pickSelect` 自绘下拉 | `:6003`，用在阅读视图 `:5254` | 三档互斥选项藏进下拉，300px 侧栏里要两次点击 |
| 按钮 | `.paper-btn` | `:2413` | 基准一套 |
| | `.paper-mineru .paper-btn` | `:2430,2438-2441` | 设置页重写一遍边框、圆角、内边距、字体 |
| | `.paper-lib .paper-btn` | `:2729,2734` | 主栏再缩一遍尺寸 |
| | `.paper-menu button` | `:2893-2895` | 浮层行自己一套 hover / active |
| | `.paper-drawer-item` | `:2549-2554` | 抽屉行又一套 |
| 输入框 | `.paper-input` / `.paper-mineru .paper-input` / `.paper-lib .paper-input` | `:2407,2430,2729` | 三处各自声明边框与圆角 |
| 通知 | `.paper-notice` / `.paper-error` / `.paper-lib-msg` / `.paper-tasks-note` | `:2413`（前两者）、`:2843`、`:2848` | 四种长相 |
| 通知（覆盖补丁） | `.paper-mineru .paper-notice` / `.paper-parse .paper-notice` | `:2443,2953-2954` | 靠「同优先级后写胜」把上面那套压回原样，`:2950` 的注释自己写着这件事 |
| 卡片 | `.paper-card` / `.paper-mineru` / `.paper-reader-drawer` / `.paper-type-panel` / `.paper-tasks` / `.paper-exported` / `.paper-mark-draft` / `.paper-reference-queue` / `.paper-dialog` | 分散在 2400-2958 | 九个面各写一次「边框 + 圆角 + 底色 + 内边距」 |

### 2.2 取值没有阶梯

字号六档里 12px 占 49 处、11px 占 18 处，13px 只有 5 处 —— 层级读不出来，因为三档之间的差只有 1px，而真正需要分层的地方（标题、正文、注解）用的是同样的 12px。间距有 68 种 padding 组合，其中 4 / 5 / 6 / 7 / 8px 混用。圆角十四档，6px 出现十二次。这些都是「每个面自己决定」的痕迹，改一次统一要改几十处。

### 2.3 动效为零

`@keyframes` 与 `animation` 各 0 处。`transition` 只有七种写法、八处使用，全部内联时长。系统请求减少动画时没有任何回应 —— 这是无障碍缺口，不只是观感。

### 2.4 层级硬写，浮层压在宿主菜单之下

`.paper-menu` 是 `z-index:60`（`:2892`），宿主自己的下拉菜单在 1100，claude-style 的浮层取 99999（`docs/STYLE.md` 的 Layers 表）。dsh-paper 的自绘下拉在宿主菜单展开时会被遮住 —— 这是界面上会发生的事，不只是风格问题。

### 2.5 浮层关闭有三套模型

| 浮层 | 关闭方式 | 位置 |
| --- | --- | --- |
| 主栏下拉 | 全局 `click` / `contextmenu` 监听 | `:6543-6553` |
| 右栏下拉（阅读视图、目标语言、输出协议、模型） | 再点一次触发器，或选中一项 | 无全局监听 |
| 「添加论文」菜单 | 只在自己容器上监听 `Escape` | `:7286` |
| Aa 字号浮层 | `position:fixed` 遮罩 | `:2570-2575` |

同一个界面里，点空白处关浮层这件事在三处行为不同，且不互斥 —— 三张浮层可以同时展开。

## 3. 目标形态

### 3.1 令牌层：一条规则定义全部私有量

`--paper-*` 现在只声明在 `[data-dsh-paper]` 上（`:2401`），而设置页的四张卡渲染在插件详情页、不在这棵子树里，于是 `.paper-mineru` 系列每条规则都要自带 `var(--dsw-alias-…, #回退)`（`:2426-2443`）。这就是 11 处 `#fff`、6 处 `#d92d20` 的来源。

做法：把变量段扩成两处选择器，设置页外壳一起拿到同一套私有量。

```css
/* 变量段：面板与设置页共用 */
:is([data-dsh-paper], .paper-config) {
  --paper-bg: var(--dsw-alias-bg-base, #fff);
  /* …现有十余个变量原样保留… */
  --paper-on-accent: var(--dsw-alias-brand-text, #fff);
  /* 动效：角色命名，样式表只读 shorthand */
  --paper-t-feedback: var(--dsh-claude-duration-feedback, 120ms) var(--dsh-claude-ease-standard, ease);
  --paper-t-surface:  var(--dsh-claude-duration-surface, 150ms) var(--dsh-claude-ease-standard, ease);
  --paper-t-open:     var(--dsh-claude-duration-open, 250ms) var(--dsh-claude-ease-settle, cubic-bezier(.22,1,.36,1));
  --paper-t-exit:     var(--dsh-claude-duration-exit, 120ms) var(--dsh-claude-ease-standard, ease);
  --paper-t-slide:    var(--dsh-claude-duration-slide, 240ms) var(--dsh-claude-ease-glide, cubic-bezier(.22,.61,.36,1));
  /* 层级：与 claude-style 同档，因为要竞争的对手是宿主菜单 */
  --paper-layer-control: 10;
  --paper-layer-chrome: 30;
  --paper-layer-float: 99999;
  /* 只起分割作用的线 */
  --paper-divider: var(--dsh-claude-divider, var(--paper-border));
}
```

claude-style 的令牌声明在 `body[data-dsh-claude-style][data-dsh-claude-palette="claude"]` 上（该插件 `packages/client/src/theme/tokens.css:5`），dsh-paper 的面板与浮层都在它的子树内，继承得到；未装主题时回退值生效。两种状态都成立，因此每处引用都带 fallback。

配套约束（由测试扫描固定，见 §5）：任何 `z-index` 必须取 `var(--paper-layer-*)`；任何 `transition` 时长必须取 `var(--paper-t-*)`；样式表里不出现字面量 `#fff`。

为什么值得：现在改一次浮层层级要改七处、改一次手感要改八处，且漏一处不会被任何测试发现。收敛后，主题换了、节奏要调了，都只有一处。

### 3.2 表面层：六种 shell，其余都是修饰

不新建类名（新建就要改 JSX，收益不抵风险），用选择器组把公共声明写一次：

| shell | 成员 | 公共声明 | 各自保留 |
| --- | --- | --- | --- |
| 卡片 | `.paper-card`、`.paper-tasks`、`.paper-exported`、`.paper-reader-drawer`、`.paper-type-panel`、`.paper-reference-queue`、`.paper-mark-draft` | `border:1px solid var(--paper-border-soft); border-radius:var(--paper-radius); background:var(--paper-card)` | `gap`、`max-height`、`flex`、强调色的边框 |
| 浮层卡 | `.paper-menu`、`.paper-type-pop`、`.paper-import-menu` | `border:1px solid var(--paper-border-soft); border-radius:12px; background:var(--paper-bg); box-shadow:var(--paper-shadow-pop); padding:6px; z-index:var(--paper-layer-float)` | 定位、最小宽度 |
| 对话框 | `.paper-dialog` | 同上，圆角 14px 保留（与宿主对话框一致） | 宽度、最大高度 |
| 按钮 | `.paper-btn` | 边框、圆角、内边距、字体、三类状态 | 见 U3 |
| 输入 | `.paper-input` | 边框、圆角、底色、焦点环 | 宽度由父级决定 |
| 通知 | `.paper-notice`、`.paper-error` | 字号、行高、断词、保留换行（`pre-wrap`） | tone 颜色（走变量，不走覆盖规则）；底色不给，界面里十余处用法都是一行状态文字 |

### 3.3 行为层：一套浮层状态机

四项行为，所有浮层共用：

| 事件 | 当前状态 | 结果 |
| --- | --- | --- |
| 指针进入触发器 | 关闭 | 120ms 后展开（指针设备） |
| 指针离开触发器（未进卡片） | 待展开 | 取消 |
| 指针离开卡片 | 已展开 | 120ms 后收起 |
| 点击触发器 | 已展开 | 收起 |
| 点击浮层内一项 | 已展开 | 收起 |
| `pointerdown` 落在浮层与触发器之外 | 已展开 | 立即收起 |
| `Escape` | 已展开 | 收起，焦点回触发器 |
| 打开 B | A 已展开 | 立即收起 A |

## 4. 改动单元

每个单元可以独立合入。U1 是其余单元的前提。

### U1 令牌层

见 §3.1。改动落在 `client.js:2400-2401` 的变量段。

判据：`test/client-css.test.js` 增加三条扫描 —— `z-index` 取值必须是变量、`transition` 时长必须是变量、样式表不得出现 `color:#fff`。

风险：低。变量名与回退值都是现有取值的等价改写，渲染结果不变。

### U2 卡片与浮层 shell 收敛

现状：九个面各写一次「边框 + 圆角 + 底色 + 内边距」，浮层三套各自声明阴影。

做法：把公共声明提到选择器组（`:2400` 之前的变量段之后），各成员只留差异。浮层的 `z-index` 一并改成 `var(--paper-layer-float)`。

```css
/* 卡片：公共四项写一次，成员只补自己的排版 */
:is(.paper-card,.paper-tasks,.paper-exported,.paper-reader-drawer,.paper-type-panel,.paper-reference-queue,.paper-mark-draft){
  border:1px solid var(--paper-border-soft);border-radius:var(--paper-radius);background:var(--paper-card)}
/* 浮层：一张卡、一道边、一层影，与宿主弹层同一个圆角 */
:is(.paper-menu,.paper-import-menu,.paper-type-pop){
  border:1px solid var(--paper-border-soft);border-radius:12px;background:var(--paper-bg);
  box-shadow:var(--paper-shadow-pop);padding:6px;z-index:var(--paper-layer-float)}
```

成员里重复的 `border` / `border-radius` / `background` 删掉，只留 `gap`、`padding` 差异、`max-height`、`box-shadow` 强调条。

判据：`client-css.test.js` 断言这九条规则里不再各自出现 `border-radius` 与 `background:var(--paper-card)`；`.paper-menu` 的 `z-index` 为变量。

风险：低到中。卡片背景在个别面是 `--paper-sidebar`（`.paper-card`、`.paper-tasks`），以 `--paper-card` 统一后这两处的底色会变一档。这一档差异要靠真机确认。

### U3 按钮与输入：五套合一套

现状见 §2.1。设置页那套（`.paper-mineru .paper-btn`）存在的原因是它拿不到 `--paper-*` —— U1 把变量段扩到 `.paper-config` 之后，这个理由消失了。

做法：

1. `.paper-mineru .paper-input`、`.paper-mineru .paper-btn`、`.paper-mineru .paper-btn.primary/danger/disabled` 五条规则删除，只留 `.paper-mineru .paper-input{width:100%}`；
2. `.paper-mineru` 自身的 `border / border-radius / background / color / font` 删除，改由 U2 的卡片组提供，只留 `display:flex;flex-direction:column;gap:10px;padding:14px`；
3. `.paper-lib .paper-btn` 保留但只留差异：`padding:4px 8px;font-size:12px;min-height:28px`（尺寸档），边框与状态交给基准规则；
4. `renderSelectMenu`（`:6047`）生成的 `button` 加 `className: 'paper-btn'` + `'data-variant': 'row'`，让浮层行复用按钮的 hover / focus 规则，`.paper-menu button` 三条规则收敛成一条尺寸修饰；
5. `.paper-drawer-item` 同样改为 `paper-btn` + `data-variant="row"`，只保留行高与缩进。

设置页外壳同时补一条变量域（若 U1 采用 `:is([data-dsh-paper], .paper-config)` 已覆盖，则无需额外动作）。

判据：`client-css.test.js` 断言 `.paper-mineru .paper-btn` 不再存在；界面里按钮的边框色与圆角只有一处来源。

风险：中。设置页四卡的外观会随基准规则微调（内边距 6px 9px → 6px 10px 之类），需要在插件详情页真机看一遍。

### U4 分段控件：三处用一套，带滑动高亮

现状三套（见 §2.1）。目标是一套 `.paper-seg`：中性底 + 一个滑动的高亮块 + 选中项只改字色与字重，accent 不铺实底（claude-style 的强调色纪律是占比低于一成，实心橙块在 Claude 卡下会过分抢眼）。

不依赖测量的做法：三项等宽，高亮块的位置由索引变量决定。dsh-paper 的测试替身不跑 effect，测量式写法在替身里没有证据；等宽式只要 `flex:1 1 0` 成立就恒正确。

```css
.paper-seg{position:relative;display:flex;gap:2px;padding:2px;border-radius:8px;
  background:color-mix(in srgb,var(--paper-text) 6%,transparent)}
.paper-seg::before{content:"";position:absolute;top:2px;bottom:2px;left:2px;pointer-events:none;
  border-radius:6px;background:var(--paper-card);box-shadow:0 1px 2px rgba(0,0,0,.10);
  width:calc((100% - 4px - 2px * (var(--paper-seg-count) - 1)) / var(--paper-seg-count));
  transform:translateX(calc(var(--paper-seg-index) * (100% + 2px)));
  transition:transform var(--paper-t-slide)}
.paper-seg>button{position:relative;z-index:1;flex:1 1 0;min-width:0;border:0;background:transparent;
  color:var(--paper-muted);padding:5px 8px;border-radius:6px;cursor:pointer;font:inherit;
  transition:color var(--paper-t-feedback)}
.paper-seg>button:hover{color:var(--paper-text)}
.paper-seg>button[aria-selected="true"]{color:var(--paper-text);font-weight:600}
```

组件侧：容器写两个自定义属性，选中态用 `aria-selected` 而不是 `.active` 类名（语义与样式同源）：

```js
h('div', {
  className: 'paper-seg', role: 'tablist', 'aria-label': '阅读视图',
  style: { '--paper-seg-count': String(PANE_VIEWS.length), '--paper-seg-index': String(indexOfPane) },
  onKeyDown: event => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const next = PANE_VIEWS[(indexOfPane + step + PANE_VIEWS.length) % PANE_VIEWS.length]
    choosePaneView(next.value)
    event.currentTarget.querySelector('[aria-selected="true"]')?.focus()
  },
}, PANE_VIEWS.map(view_ => h('button', {
  type: 'button', role: 'tab', key: view_.value,
  'aria-selected': view_.value === paneView,
  onClick: () => choosePaneView(view_.value),
}, view_.label)))
```

三处接入：

| 位置 | 现在 | 改为 |
| --- | --- | --- |
| 阅读视图（顶栏） | `pickSelect` 下拉（`:5254`） | 上面的分段控件，顶栏保持一行 |
| 主栏详情栏阅读状态（`:7555`） | `.paper-seg` + `.active` + accent 实底 | 同一控件，`aria-selected` 表达选中 |
| 右栏详情页阅读状态（`:5118`） | `.paper-detail-status` 另一套 | 同一控件，`.paper-detail-status` 与它的三条规则删除 |
| 目录抽屉两页签（`:5329`） | 两个 `.paper-btn` 各占一半 | 同一控件（两档），`role=tablist` |

判据：`test/reader-view.test.js` 断言选中项唯一、`--paper-seg-index` 随档位变化、方向键切换走 `choosePaneView`；`client-css.test.js` 断言 `.paper-detail-status` 已不存在、`.paper-seg button.active` 不再有 accent 实底。

风险：中。阅读视图从「两步下拉」变成「一次点击」，是行为变化；键盘左右键与 TOC 的 Home/End 需要和宿主的全局快捷键不冲突（插件已在面板内拦键，不外泄）。

### U5 浮层状态机

现状三套关闭模型（见 §2.5），且三张浮层可以同时展开。

模块级状态（放在 `client.js` 的纯函数区，与 `openSelect` 相邻）：

```js
const popoverState = { open: '', listeners: new Set() }
const popoverNotify = () => { for (const listener of [...popoverState.listeners]) listener(popoverState.open) }
const openPopover = key => { if (popoverState.open === key) return; popoverState.open = key; popoverNotify() }
const closePopover = key => {
  if (popoverState.open === '' || (key !== undefined && popoverState.open !== key)) return
  popoverState.open = ''
  popoverNotify()
}
const subscribePopover = listener => { popoverState.listeners.add(listener); return () => popoverState.listeners.delete(listener) }
```

组件钩子负责四件事：订阅 `openPopover` 的当前键、120ms 悬停延时（`React.useRef` 存定时器，卸载时清）、`pointerdown` 外部关闭、`Escape` 关闭并把焦点还给触发器。四类浮层各接一次：`renderSelectMenu`、`.paper-import-menu`、`.paper-type-pop`、集合选择。

同时删除 `client.js:6543-6553` 的全局 `click` 监听与 `:2570` 的遮罩节点 —— 由状态机接管后它们会双触发。

判据：新增 `test/popover.test.js`，把状态机当纯函数驱动 —— 打开 B 时 A 已关、`closePopover('A')` 关不掉 B、订阅者收到空键、连续 set 不重复通知。dwell 的时序用可注入的定时器测（`client.js` 现有 `deps.wait` 的注入手法同样适用）。按现有 `exports.rangeIds` 的做法把 `openPopover` / `closePopover` / `popoverState` 挂到 client 导出上供断言。

风险：中高。四类浮层的关闭路径都要换，涉及三个组件；`pointerdown` 与触发器自身的 `onClick` 之间存在顺序耦合（先 pointerdown 再 click），需要「触发器点击」在 pointerdown 阶段就被标记，否则会「开了立刻关」。

### U6 动效

五处，全部读 U1 的变量：

| 位置 | 观感 | 取值 |
| --- | --- | --- |
| 浮层出入场 | `opacity 0→1`、`translateY(4px) scale(.98)→none`，方向从锚点那侧起，收起比展开快 | `--paper-t-surface` / `--paper-t-exit` |
| 分段高亮 | 高亮块从旧档滑到新档 | `--paper-t-slide` |
| 进度条 | 填充宽度缓入（现在 `width .3s` 裸写） | `--paper-t-slide` |
| 任务卡片进行中 | 左侧色条 1.5s 呼吸 | `var(--dsh-claude-period-host-sweep, 1500ms)` |
| 段落跳转闪烁 | 现在到点硬切（`FLASH_MS = 600`，`:2073`） | 给 `box-shadow` 补 `--paper-t-feedback` 过渡，时长仍由 `FLASH_MS` 决定 |

减少动画：

```css
@media (prefers-reduced-motion: reduce) {
  :is([data-dsh-paper], .paper-config) {
    --paper-t-feedback: 0.01ms; --paper-t-surface: 0.01ms; --paper-t-open: 0.01ms;
    --paper-t-exit: 0.01ms; --paper-t-slide: 0.01ms;
  }
}
```

判据：`client-css.test.js` 断言这条规则存在且五个别名都被覆盖（漏一个就有一条动画在减少动画下照放）。

风险：低。

### U7 通知与状态文字

`.paper-notice` 与 `.paper-error` 的通用规则写在 `:2413` 那条长行末尾，各自只有颜色与字号。另有四处规则把它们改成别的样子：

| 规则 | 位置 | 它补的是什么 | 处置 |
| --- | --- | --- | --- |
| `.paper-mineru .paper-notice` | `:2443` | 设置页拿不到 `--paper-muted`，改取宿主 token 加回退 | U1 之后删除 |
| `.paper-parse .paper-notice` | `:2953` | 把裸文字变成带底色的块（解析面板的「已加入 3 篇」） | 保留，底色改读卡片变量 |
| `.paper-parse .paper-error` | `:2954` | 把 `pre-wrap` 改成 `normal` | 删除，统一 `pre-wrap` |
| `.paper-reader-head > .paper-notice` | `:2600` | 占满顶栏一整行（布局变体） | 保留 |

通用规则写全，底色不给：

```css
:is(.paper-notice,.paper-error){font-size:12px;line-height:1.5;word-break:break-word;white-space:pre-wrap}
.paper-notice{color:var(--paper-muted)}
.paper-error{color:var(--paper-danger)}
```

理由：`.paper-notice` 在界面上有十余处用法，全是一行状态文字（`:5154`、`:5367`、`:5512`、`:5561`、`:5665`、`:5858`、`:5930`、`:5940`、`:6341`、`:7216`、`:7597`）。给基础规则加底色会把它们一起变成色块。需要底色的两处各自声明：解析面板那条保留自己的规则，`.paper-lib-msg` 归 U2 的卡片组。

判据：`client-css.test.js` 断言 `.paper-mineru .paper-notice` 与 `.paper-parse .paper-error` 已不存在，`.paper-parse .paper-notice` 与 `.paper-reader-head > .paper-notice` 仍在。

风险：低。删掉的两条属重复声明与语义削弱（把保留换行改成折叠），渲染结果按预期变化；其余两处是真正的变体，保留。

### U8 颜色与形状清理

| 项 | 现在 | 改为 |
| --- | --- | --- |
| 主按钮文字 | `#fff` ×11 | `var(--paper-on-accent)` |
| 列表选中行 | `color-mix(accent 68%, #0b0f14)` + 白字（`:2859`） | 底色 `var(--dsw-alias-interactive-bg-active)`，文字 `var(--paper-text)`，左侧 2px `var(--paper-accent)` 竖条标识选中 |
| 分段选中 | accent 实底（`:2884`） | U4 的滑动高亮 |
| 圆角 | 14 档 | `--paper-radius:8px` / `--paper-radius-sm:4px` / 浮层 12px；2px 与 3px 的小圆点、跳转高亮保留自身几何 |
| 卡片阴影 | 卡片也带 `--paper-shadow` | 卡片只留 1px 边框，阴影只给浮层与对话框 |
| 分隔线 | 一律 1px | 只起分割作用的线（表头、设置行、抽屉分隔）用 `0.5px solid var(--paper-divider)` |
| 重复规则 | `.paper-reader-page img` 与 `.paper-reader-page-image` 逐字节相同（`:2925-2926`） | 合并为一条选择器组 |

判据：`client-css.test.js` 断言样式表无 `#fff` 字面量、`.paper-seg` 无 accent 实底、两条图片规则已合并。

风险：低到中。选中行改用宿主的 accent 淡底后，在深色的 DeepSeek 卡上对比度会低于现在的白字实底 —— 这是有意的（选中不该比正文更抢眼），但需要真机确认可读。

### U9 设置页四卡

`MineruCard` / `RendererCard` / `SettingsCard` / `GlossaryCard` 几张卡里的行结构是 `label.paper-translate-row`（7 处），样式表里没有这条规则，靠「label 是块级 + 输入框宽 100%」自然折行。补一条：

```css
.paper-translate-row{display:flex;align-items:center;gap:8px;font-size:12px}
.paper-translate-row>span:first-child{flex:0 0 auto;color:var(--paper-muted)}
.paper-translate-row .paper-input,.paper-translate-row .paper-select{flex:1 1 auto;min-width:0}
```

判据：设置页四卡的行内标签与控件垂直居中对齐（真机），`client-css.test.js` 断言这条规则存在。

风险：低。现状是「标签一行、控件一行」，改后是「同一行、标签定宽」，卡片高度会降低。

### U10 已定的界面决定

| 项 | 决定 | 依据 |
| --- | --- | --- |
| 右栏顶栏 | 不收进溢出菜单 | 阅读区实际宽约 590px，九个控件一行装得下；折行只在拖窄到 400px 以下时出现 |
| 批量注入 | 加进主栏批量条，六项落在两行内 | 界面原先只有阅读页顶栏的单篇「注入」；右栏那套批量按钮在不可达代码里 |
| 复制引用 | 不动 | 主栏详情栏已有（`paper-detail` 操作区） |
| 导出笔记 | 右键菜单加一项 | 原入口只在不可达代码里 |
| 文献库行 | 保持单行 | 作者与年份列在窄栏会整列隐藏，改为靠悬停看 `title` |
| 加载与空态 | 不做骨架、不给空态加图标 | 现状一行灰字保留 |

### U11 能力搬移与死代码删除

右栏的 `library` / `detail` 两段从阅读页进不去（`openLibrary` 只被 `detail` 里的按钮调用，`openDetail` 只被 `library` 的行调用，初始状态是 `reader`，三条路径构成闭环）。它们承载的批量注入与导出笔记先搬到主栏，再整段删除。

| 步骤 | 改动 | 状态 |
| --- | --- | --- |
| 导出与旁挂的实现移到模块级 | `exportDocumentWith` / `mirrorToSourceWith` 收进模块级，两个面板各包一层薄封装。原先只写在 PaperPanel 里，主栏右键菜单引用不到这两个名字，点了抛 `ReferenceError`（界面表现为没反应） | 已完成 |
| 库响应带上注入集合 | `GET /library` 接受 `?sessionId=` 并附上 `injectedIds`；客户端不再额外打一次 `/state`（那条路由承担轮询取快照的语义，多一次调用会打乱序列） | 已完成 |
| 主栏批量条 | 注入按钮两态合一（全已注入时变「取消注入」）；两个标签动作并成「标签 ⋯」；「移入回收站」缩成「回收站」；按钮紧凑一档，六项落在两行内 | 已完成 |
| 右键菜单 | 加「导出笔记」，与「导出 HTML」「存一份到论文文件夹」并列 | 已完成 |
| 删除右栏旧库 UI | `view === 'library'` 与 `view === 'detail'` 两个分支连同分支内的 `.paper-selection` 批量条：208 行 JSX；只服务它们的 33 行样式 | 已完成 |

删除的连带范围（比原估的 185 行大）：

| 一起删的节点 | 为什么也算死代码 | 连带工作 |
| --- | --- | --- |
| `view === 'library'`（约 165 行 JSX） | 从阅读页没有入口 | 无 |
| `view === 'detail'`（约 50 行 JSX） | 只能从 `library` 进 | 无 |
| `.paper-selection` 批量条 | 依赖 `picked`，而卡片只在 `library` 分支里渲染，删掉分支后它永不出现 | `batch-ui.test.js` 的相关用例 |
| `.paper-bulk` 任务刹车 | 是 `main` 的直接子节点，`[data-view="reader"]>:not(...)` 把它藏起来，阅读页看不到 | `queue.test.js` 四处断言 |
| `.paper-add` 添加对话框 | 触发器同被 CSS 藏起来，用户点不到 | `helpers.mjs` 的 `addPdfThroughForm` / `seedPaper`，二十余个测试靠它种数据 |

前四项可以在下一批一起删；`.paper-add` 建议留在最后 —— 它是测试种数据的唯一入口，删它要先把喂数据的路径换成主栏的导入菜单。

## 5. 测试设计

| 文件 | 断言 | 覆盖 |
| --- | --- | --- |
| `test/client-css.test.js` | 令牌段同时覆盖面板与设置页；z-index 与 transition 只取变量；减少动画覆盖五个别名；分段控件的选中态读 `aria-selected`、高亮块读两个变量；通知两条重复覆盖已删；无字面量白色；原页图两条规则已合并；`.paper-detail-title` 只剩一条 | 样式不变量 |
| `test/batch-ui.test.js` | 浮层注册表：打开第二张先关掉第一张、收起幂等 | 浮层行为 |
| `test/reader-view.test.js` | 切档走分段控件（不再先展开下拉） | 视图切换 |
| `test/library-view.test.js` | 批量注入两态、标签并成一项、导出 HTML 与导出笔记两条路径、导出与旁挂的实现住在模块级 | 主栏批量条与右键导出 |

样式断言沿用 `ruleOf`（锚在规则边界，不做前缀匹配）。「重复选择器只拿到第一条」的坑随 U2 / U7 的合并一起消失。

## 6. 验收矩阵

| 层 | 做法 | 能发现什么 |
| --- | --- | --- |
| 样式不变量 | `node --experimental-test-isolation=none --test "test/*.test.js"` | 取值来源、规则存在性、减少动画覆盖 |
| 浮层行为 | 同上 | 关闭与唯一展开 |
| 视图切换 | 同上 | 语义属性与键盘 |
| 源与产物同步 | `npm run check` | `client-parts/` 与 `client.js` 一致 |
| 真实观感 | 部署后在 Claude 与 DeepSeek 两张卡、明暗两套下逐一看：主栏三栏、右栏阅读器、Aa 浮层、下拉、添加论文菜单、任务卡片、设置页四卡 | 形状与对比。测试替身没有 CSSOM，这一层只能靠眼睛 |

## 7. 边界

- 不引入构建步骤、CSS 预处理器与第三方依赖。客户端半仍是单文件产物。
- 不复制 claude-style 的样式表与令牌生成器。它的 `--dsh-claude-*` 只在装了主题时存在，因此每处引用都带 fallback。
- 不覆盖宿主令牌；私有量继续用 `--paper-*` 前缀。
- 不动阅读器的测量、划线定位、续读、`content-visibility` —— 那里的每个数字都有实测结论，见 [reader-design.md](reader-design.md)。
- 不改 `docs/reader-design.md` 记录的任何行为。

## 8. 落地状态

| 单元 | 状态 | 实际做了什么、没做什么 |
| --- | --- | --- |
| U1 令牌层 | 完成 | 变量段扩到 `:is([data-dsh-paper],.paper-config)`；新增 `--paper-on-accent`、五个动效别名、三个层级、`--paper-divider`；七处 `z-index` 与十三处裸时长改读变量 |
| U2 卡片 shell | 完成 | 十一处重复的形状声明收进一条选择器组；浮层卡取 `--paper-layer-float` |
| U3 按钮与输入 | 完成 | 删掉设置页五条重复的 `.paper-mineru .paper-btn` / `.paper-input` 规则，改由基准规则提供 |
| U4 分段控件 | 完成 | 阅读视图从自绘下拉改成分段控件（三项等宽、滑动高亮、方向键）；主栏阅读状态改用 `aria-selected` |
| U5 浮层 | 简化完成 | 做了「同一时刻只有一张」与「点外收起」的注册表；**dwell（悬停 120ms 展开）没做** —— 这些触发器都是点击打开的，鼠标经过工具栏时不该弹出菜单 |
| U6 动效 | 完成 | 浮层入场 keyframes、进度条与跳转闪烁的过渡、减少动画一次归零 |
| U7 通知 | 完成 | 删两条重复或削弱语义的覆盖，保留两条真正的变体（解析面板的色块、阅读顶栏的整行） |
| U8 颜色与形状 | 完成 | 字面量白色归零（走 `--paper-on-accent`）；选中行改成宿主的强调淡底加 2px 竖条；圆角收到 8 / 6；原页图两条规则合并；`.paper-detail-title` 删掉重复的一条 |
| U9 设置页四卡 | 完成 | `.paper-translate-row` 改成一行式排版 |
| U10 界面决定 | 完成 | 六项按你的选择落地，见 U10 表 |
| U11 搬移与删除 | 完成 | 能力搬到主栏；右栏 `library` / `detail` 两段连同分支内的批量条一起删掉（208 行 JSX + 33 行样式）。`.paper-bulk` 与 `.paper-add` **保留**：前者由 `/state` 驱动、主栏也有对应实现，后者是测试种数据的唯一入口 |

## 9. 没做的与原因

| 项 | 原因 |
| --- | --- |
| dwell 悬停展开浮层 | 这些浮层都是点击打开的；加悬停会在鼠标经过工具栏时弹菜单。claude-style 只在小控件上用 dwell，场景不同 |
| 抽屉页签改分段控件 | 它只有两档，且已有 `role=tablist` 与按钮；改成滑动高亮收益不抵一次结构调整 |
| 加载骨架与空态图标 | 按你的决定不做 |
| 文献库两行式 | 按你的决定保持单行 |
