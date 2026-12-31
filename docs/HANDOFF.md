# dsh-paper 交接

## 当前状态

2026-12-23 起本插件拆分为独立公开仓库 `Li-canghai/dsh-paper`，在外层 DSH 仓库中以 Git 子模块挂在 `Plugins/dsh-paper`，初始 commit 只含当前代码快照，历史提交留在 DSH 旧历史。内层自带 `.github/workflows/dsh-paper-ci.yml` 与 `dsh-paper-release.yml`（路径改为仓库根）；npm OIDC Trusted Publisher 改绑 `Li-canghai/dsh-paper`。新增 `.gitignore` 忽略 `node_modules/`、`.agents/worktrees/` 等；部署脚本 `scripts/sync-deploy.mjs` 改为固定副本目录名 `dsh-paper`（不再取工作树目录 basename），`npm run deploy` 可从任意工作树运行。日常开发以本仓库根为工作目录调用 DSH `enter_worktree`。

DSH 支持范围为 `>=0.3.0-rc.1 <=0.9.0-rc.1 || ^0.4.0-rc.1 || ^0.4.1-alpha.1`，上限仅预留。路由使用 connection.fetch.register，翻译与释义复用 prepared.config。分析中止回执通过 deferContext 交回宿主；翻译设置优先使用 Claude Style 控件，否则复用原生 ModelSelect 并透传设置插槽的响应式与 portal hooks。导航用 `settings.section.icon` 按分区 id 注册。既有论文、译文和标注记录继续可读。

2026-12-23 双版本兼容：实际发布宿主 `0.3.0-rc.5`（`42235f1263a2e7bd2e07617d27f498dcbb77a261`）、`0.4.0-alpha.1`（`e018ed8b99eca2bef24dcd5299146e4e9ab002c4`）。Alpha 原生 ModelSelect 添加 `useProjection('agentTeam', selector)`，文献设置无会话，按该 hook 契约向 selector 提供缺省值。相关主题 [e15a570](https://github.com/Nwflower/dsh-claude-style/commit/e15a570dedd863dbbd781b89a454037ad1698625) 的外部 model-picker 仍接受同一 directory/store/select；独立模式保持不变。右栏本机选文件/目录以 workingDirectory 投影为先，原始 cwd 为后，不使用远端 cwd。Schemastery peer/显式契约补上 Alpha 的 3.20.2-alpha.3，宿主兼容区间未变、npm 包版本未递增。

2026-12-31 适配 DSH 0.4.1-alpha.1：发布包配套 Cordis `4.3.1-alpha.1`、loader/include `1.3.1-alpha.1`、Schemastery `3.21.1-alpha.1`。旧 SemVer 范围会拒绝这两个目标预发布版本；清单与兼容契约显式追加 `^0.4.1-alpha.1` 与 `^3.21.1-alpha.1`，并补录 CI 已覆盖的 `^0.4.0-rc.1`，保留旧区间。目标原生 ModelSelect 的 `apply` 用 `ctx.use(ModelDirectoryResolver)` 挂载内部目录服务；插件的组件捕获桩增加无副作用 `ctx.use`，仍只截取组件并由设置适配层直接提供目录、选择、响应式与 portal 能力。CI 宿主矩阵增加精确目标版本，npm 包版本未递增。

Alpha 的原生会话删除由宿主（或调用宿主预留 API 的主题/管理插件）拥有；本插件现有 `pruneStaleSelections` 根据 `sessionPersistence.stat(id)` 清理已不存在会话的选择条目，读取失败保留，论文资产与其他会话关联保留。上游预留删除期间 stat 仍可查，删除提交后才返回 undefined；这里不实现另一套删除或清理宿主投影文件。Alpha 新辅助翻译任务处理会话内容，文献设置、术语表、整篇/选区翻译队列继续独立；订阅上游的新 request-finish/compactRange/pruner/队列唤醒与论文自己的 prepared LLM/解析 job 不是同一层，本插件未挂这些旧事件，也不接管该功能。两版 jobs-local 均以 kind 加 randomUUID 派生后缀生成 JobId；门面保留每次插件启动固定的 bootNonce 命名空间，以兼容旧宿主和历史编号。

本地论文库把 PDF 解析成可检索、引用和对照阅读的内容。排查译文缺失时，依次核对所选内容块、论文租约和译文落盘。

文献库任务入口已按 D223 移到中栏工具条「一键翻译」右侧：有未完成任务时按钮显示一位小数「X.X%未完成」（按 finished/total 合计口径算），无未完成任务时显示「任务」；鼠标悬停或聚焦弹出浮层，鼠标或焦点移出即自动收起（纯 :hover/:focus-within，无锁定、无强制常驻，Esc 释放焦点收起；上膛时工具条「确认重新解析」按钮与失败红字兜底），浮层固定「翻译 / 解析」两行各带进度条、「未完成 N」与明细，全局翻译刹车与翻译「重试失败」在翻译行下。左栏旧 `paper-task-summary` 折叠条已删除。任务右侧按需出现「重新解析」（选中非回收站 PDF 论文或已有待确认指令时），走 `reparsePaper` 两段确认（`/reparse`）。

`lib/translate-task.js` 按范围选择内容块并保存译文，`lib/translate-queue.js` 负责排队，`lib/file-lock.js` 仲裁跨宿主写入权。恢复任务时沿用记录中的范围；旧记录缺少范围时请用户重新选择。

选中 `local-model` 的任意模型即使用本地策略，只认提供方，不依赖模型 ID 或名称。整篇按块并发提交，最多 32 路，由 dsh-model 按槽和 KV 预算放行。每次翻译有独立的任务信号，仅在任务内复用公共前缀。非表格正文首次用精简纯文本指令；表格或重试保留完整提示和数值校验。云端并发、协议保存值和选区释义协议不变。

划词入口是 `lib/client.js` 的 `scheduleGloss` → `POST /gloss` → `lib/gloss.js` 的 `translateSelection`。本地松手立即请求，普通拉丁字母正文译中可在段内并行，完整结果合齐才回显。对齐与云端不拆句。排查术语漂移时先核对词表；调节冷启动频率请用本地模型页的「空闲自动卸载」。

## 验证

- 2026-12-31 目标宿主适配：Node 26.13.1 上以精确发布包 `dsh-tools`/registry/system-prompt/session/session-data/session-projection/ptc-runtime/client-ui-model-selection/client-store `0.4.1-alpha.1`、Cordis `4.3.1-alpha.1`、loader/include `1.3.1-alpha.1`、Schemastery `3.21.1-alpha.1`、React `19.3.1`、JSDOM `29.1.1` 在隔离副本验收。`scripts/smoke.mjs` 通过；目标原生 ModelSelect 经文献设置适配层渲染、选模型并选推理强度通过；宿主/客户端定向套件均通过（含原生与 PTC 中止回执、解析、来源、完整模式、渲染、设置、PDF 运行时与分析工具）。Windows 沙箱下 `TEMP/TMP` 改到工作区、硬链接与文件替换使用完整本地权限，避免把环境 EPERM 当作代码失败。完整 `npm run check` 日志为 2579 项、2570 通过、7 失败、2 取消；并发文件锁三项单独复跑全过，余 `cite-dom` 的 effect 依赖断言、`reader-performance` 的调用次数断言与 `tool-runtime` 的输出文案快照差异也在未改动 HEAD 的同一目标夹具复现，属于既有失败，不在本次改动范围。

- 双版本兼容本地实测（Linux、Node 24.24.0）：各自安装精确发布的 host 工具/会话/投影/native + PTC 闭包，运行 `npm run check`，两组各 2171 项、2167 通过、4 跳过、0 失败；含源与产物同步、语法、冒烟及原生/PTC 中止回执。两组真实发布的原生 ModelSelect 与 React 19.3.1/JSDOM 29.1.1 运行 `node --test test/native-model-selector.integration.mjs`，点击打开菜单选择另一模型、选择明确推理力度、路由写入及回显通过。原客户端接 Alpha 同一测试因 useProjection 缺失报 TypeError。双版本静态预检 declared / structural / contract / docs 均 pass；普通 npm semver 核对两版 Schemastery peer 均满足。Provider 和设计系统展示使用测试夹具；未部署真实 Desktop。新增 Windows Node 24 双宿主 CI 门禁，旧 rc.1 与原平台 PDF 车道保留。空壳锁回归以真实目录 mtime 和受控判定时钟确认 249ms 拒绝、251ms 接管，不使用 CI 实际耗时推断租约判据。

- 在插件目录分别运行 `node --test test/gloss.test.js` 和 `node --test test/reader-view.test.js`，验证分句顺序、时长无关的即时派发、迟到回复和取消。仓库根的 `node Plugins/dsh-model/scripts/benchmark-hymt.mjs --suite GA` 实测本机单次翻译及整篇回归。

- 运行 `node --test test/translate.test.js` 验证单块补译与其他提供方的闸门。Windows CUDA 安装完整后可从仓库根运行 `node Plugins/dsh-model/scripts/benchmark-hymt.mjs` 检查合成整篇、取消与恢复。Desktop 的 `/api/dsh-paper/translate-models` 按客户端约定带 JSON 内容类型，可检查 `local-model` 是否发布。未代用户选择模型或写入真实论文。

- 阅读区滚动条：在深色宿主选浅色纸张，检查长正文、笔记和边注的轨道透出纸纹，滑块能拖动；切换深色纸张或关闭纸色，检查滑块对比度和原生配色。
- 阅读区纸面：运行 `node test/client-css.test.js`。启用纸色，在固定面板内轮换 PDF、原文、译文、双语和笔记，检查四边纸纹连续，顶栏距上、左各 12 px。再缩放主格和副格，核对短内容仍铺满、长内容滚动时顶栏固定、边注可展开。
- 设置页纸色示例：打开设置 → 阅读 → PDF 阅读，确认六张色卡已加高，纸纹和颗粒与阅读区同一张纸的无文字处一致（夜纸为暗底）；切档、切页签再回来仍正常，无 WebGL 时退回原平色。
- PDF 首屏：在插件目录逐文件运行 `node test/page-image.test.js`、`node test/pdf-page-runtime.test.js` 和 `node test/reader-view.test.js`。核对同一裁边图只生成一次、首图失败仍能重试、缩放复用文字节点、切换论文清理旧请求。
- 页图编码：在插件目录运行 `uvx --from pypdfium2==5.13.0 --with pillow==12.3.0 python test/page_image_helper_test.py`。用合成 PDF 检查文字页解码后与纸色合成像素相等、灰度渐变及多色图表仍用原有编码。
- 浏览器复测时分别记录空页缓存和复开两种情况：从打开事件到目标页图片首次绘制，另记选字节点挂载时间。续读到中间页时检查视口内是目标页，不要把上一页出图或网络返回当成完成。

- 设置页、翻译模型与插槽定向测试 14 项通过。新增用例核对 hooks 与嵌套槽 fallback、图标 id 和尺寸；在 JSDOM 中另用正式 DSH 0.3.0-rc.1 ModelSelect 和 React 验证桌面与窄屏两种模式。未部署 Desktop。
- `node scripts/smoke.mjs` 验证页面和图标分别注册，分区 id 配对、尺寸由宿主提供。

- 在 DSH 0.3.0-rc.1 的工具注册表、会话投影与 Cordis 4.2.0 组合上运行 npm run check，核对原生与 PTC 中止回执、注册表热重载、翻译请求及侧栏关闭。未发布版本不纳入验证。

- 在插件目录运行 `pnpm run check` 和 `pnpm test`。`test/translate-task.test.js` 覆盖页码和正文范围，`test/translate-queue.test.js` 覆盖在途批次取消与已完成结果保留。
- 验证原生文件选择器时，在 Windows 从插件界面导入一份测试 PDF。验证租约时，用两个宿主共用一个临时论文库，同时提交该论文的局部翻译，确认只派发一次，重启后仍沿用所选范围。
- 文档语言设置：在设置 → 文献库 → 解析，确认「文档语言」是下拉选择；中文界面默认「中文（中英混排）」，英文界面默认「英文」。运行 `node --test test/settings-card.test.js`。
- 翻译术语表：在设置 → 文献库 → 翻译，确认输入是单个多行框（最高 4 行、可滚动，与上方状态行留 8px）且「添加」在右下角；每行 `原词: 指定译法` 可一次录入多条，重复原词更新已有译法。确认「范围」小标题已删，「模型选择」与选择器同一行靠右，且与「并发与输出」同字号颜色；MinerU Key 替换输入框与上方卡片留 8px。运行 `node --test test/settings-card.test.js`。
- 任务入口与浮层（D223）：运行 `node --test test/library-view.test.js`（94 项）与 `node --test test/client-css.test.js`（45 项）核对按钮位于「一键翻译」右侧、85.7% / 42.9% 一位小数口径、翻译/解析两行与剩余量、无锁定/Esc释放焦点/上膛不强制展开、按需「重新解析」及 hover/focus-within/open 浮层 CSS。全量 `test/*.test.js` 中另有 HEAD 既有或宿主 peer 缺链导致的失败（`model-selector-slots`、`analysis-abort`、`mineru-entry`、`smoke.mjs` 设置页断言），与本次改动无关。

## 显式兼容契约

新增 [`dsh.compat.yml`](../dsh.compat.yml)：`minDsComponents` 逐项取自本插件 `package.json` 的官方 DSH peer/直接依赖声明和 `engines.dsh` 宿主范围，`requiredLayers` 显式要求 `declared`、`structural`、`contract`、`docs` 四层检查。后续升级官方组件或调整支持区间时同步更新契约，不声明未验证的额外兼容承诺。
