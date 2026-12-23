# 阅读页排版设置规格

> 状态：已实施。裁定见 [DECISIONS D195](DECISIONS.md)，踩过的坑见 [PITFALLS 126](PITFALLS.md)，
> 存储契约见 [SPEC 的「客户端偏好」](SPEC.md#客户端偏好localstorage)。
> 本页保留当初的验收口径，供日后回看「当初承诺了什么」。

## 0. 要解决的现状

| 事实 | 位置 | 状态 |
| --- | --- | --- |
| 顶栏五档 PDF / 原文 / 译文 / 双语 / 笔记 | `lib/client-parts/01-pure-helpers.js` 的 `PANE_VIEWS` | 正常 |
| 字号 / 行距 state 没有 setter | `lib/client.js` | 改造前**只能读 localStorage** |
| `writeTypePref()` | 定义在 `01-pure-helpers.js` | 改造前**零调用的死代码** |
| `.paper-type-*` 六条样式与面板渲染 | — | 改造前**不存在** |

## 1. 目标

三个按钮（字号 / 行距 / 字体族）排在顶栏「笔记」右边，各自弹一个小层；
**原文与译文各一套**值，跟着当前档位显示。

**成功标准**：读者能在不打开设置页、不刷新页面的前提下，把译文调成「20px / 2.0 / 宋体」、
原文留在「18px / 1.7 / Source Serif」，切到双语档时两栏各按自己的值渲染，刷新后仍在。

## 2. 面板

- 位置：`paper-reader-head` 里 `paneSegmented()` 与「并排」「注入」之后。
- 形态：三个按钮各自带一个弹层，**互斥**；点空白或 Esc 关闭；再点同一个收起。
- 按钮上直接显示当前值。
- 双语档在三个按钮前多一个「原 / 译」小切换；原文档与译文档不给这个切换。
- PDF 与笔记档沿用上一次的单语言档，不跳变。

## 3. 字体族

固定三档：宋体（`serif`）/ 黑体（`sans`）/ 楷体（`kai`）。`serif` 的字体栈与改造前逐字一致。

## 4. 下发方式

六个 CSS 变量落在 `.paper-reader-layout` 的 inline style 上：

```text
--reader-src-font-size / --reader-src-line-height / --reader-src-font-family
--reader-zh-font-size  / --reader-zh-line-height  / --reader-zh-font-family
```

按 `[data-pane]` 分派：`src` 档整档用原文那套、`zh` 档整档用译文那套、
双语档默认译文那套再按 `.paper-reader-raw` 把原文段分派回原文那套。

🔴 三条既有硬约束不能顺手删：`block > * { font-size: inherit }`、
双语档相对的 `-3px` / 单栏的 `-2px`、`.paper-reader-body-zh .paper-reader-raw` 的左对齐。

## 5. 存储

见 [SPEC 的「客户端偏好」](SPEC.md#客户端偏好localstorage)。键名不变、旧格式可读、每次写全两组。

## 6. 边界

**Always** — 面板改动必须同时更新 state 与 localStorage；改 `lib/client-parts/*` 后跑
`node scripts/sync-client-parts.mjs`；新增用例必须做反向验证。

**Ask first** — 增加第四种字体、或把字体族改成自由输入；把偏好改成按论文分。

**Never** — 不碰 PDF 档的缩放与裁边；不改宿主的 `.markdown`；不把排版偏好写进插件运行数据。

## 7. 测试

`test/reader-p6.test.js` 的「排版:」六条 + `test/client-css.test.js` 的分派与兜底断言。
反向验证结果：去掉顶栏按钮红 5 条、不落盘红 2 条、双语档不分派红 1 条、旧格式不迁移红 2 条。

## 8. 验收

1. 「笔记」右边出现三个排版按钮，各自弹层互斥。
2. 双语档多出「原 / 译」切换，切了改的是另一套。
3. 刷新后设置仍在；旧的 `{size,height}` 存储升级不丢。
4. 上述用例全绿且反向验证留档。
5. `node --check`、`sync-client-parts --check`、全量测试全过。
