# dsh-paper 交接

## 当前状态

2026-12-23 起本插件拆分为独立公开仓库 `Li-canghai/dsh-paper`，在外层 DSH 仓库中以 Git 子模块挂在 `Plugins/dsh-paper`，初始 commit 只含当前代码快照，历史提交留在 DSH 旧历史。内层自带 `.github/workflows/dsh-paper-ci.yml` 与 `dsh-paper-release.yml`（路径改为仓库根）；npm OIDC Trusted Publisher 改绑 `Li-canghai/dsh-paper`。新增 `.gitignore` 忽略 `node_modules/`、`.agents/worktrees/` 等；部署脚本 `scripts/sync-deploy.mjs` 改为固定副本目录名 `dsh-paper`（不再取工作树目录 basename），`npm run deploy` 可从任意工作树运行。日常开发以本仓库根为工作目录调用 DSH `enter_worktree`。

DSH 支持范围为 `>=0.4.0-rc.1 <=0.9.0-rc.1`，由宿主按预发布版本一并比较；未发布宿主仅预留。后续版本沿用 0.4.1-alpha.2 契约，按能力接线。门禁使用四组发布包：0.4.0-rc.1、0.4.0-rc.2、0.4.1-alpha.1、0.4.1-alpha.2，正式目标的 Cordis / loader 与 include / Schemastery 分别为 `4.3.1-alpha.3`、`1.3.1-alpha.3`、`3.21.1-alpha.3`。移除了 0.3 系列的宿主夹具、旧 Schema peer 和解析任务启动编号。任务保持 `pdf` 类型，以宿主返回的 JobId 为准；历史 taskId 与库数据不迁移。npm 0.9.0-alpha.2 已发布，本次兼容 PR 保留版本号；按独立发版流程更新至下一预发布版本时才发布本批适配。

路由使用 connection.fetch.register，库切换交给 Loader 和 ConfigEditor，翻译与释义复用 prepared.config。分析中止仍通过 deferContext 交回提交回执。文献设置用同一目录供 Claude Style 控件或原生 ModelSelect；原生选择器在 Profile 设置使用缺省 Team 投影，而不是建立会话服务。右栏优先按 workingDirectory 投影选择本机文件与目录。宿主辅助翻译只处理会话内容，文献模型设置保持独立。

完整新库监听 Workspace 的永久删除回执，只核对列出的会话。仅在存储确认会话已不存在且选择版本未变时，移除该会话关联；单纯停止、归档或释放不清理选择。论文资产与其他会话关联保留。删除名单在一次读取事务内逐会话按索引点查版本，历史选择按存在性点查返回版本 0，不读取论文关联列表。旧宿主与进程退出后漏收回执的情况，仍由启动及按需核对恢复。不重建宿主缓存，不改变格式 7、正文分包、索引、分页及按窗读取。

本地论文库把 PDF 解析成可检索、引用和对照阅读的内容。排查译文缺失时，依次核对所选内容块、论文租约和译文落盘。

文献库任务入口已按 D223 移到中栏工具条「一键翻译」右侧：有未完成任务时按钮显示一位小数「X.X%未完成」（按 finished/total 合计口径算），无未完成任务时显示「任务」；鼠标悬停或聚焦弹出浮层，鼠标或焦点移出即自动收起（纯 :hover/:focus-within，无锁定、无强制常驻，Esc 释放焦点收起；上膛时工具条「确认重新解析」按钮与失败红字兜底），浮层固定「翻译 / 解析」两行各带进度条、「未完成 N」与明细，全局翻译刹车与翻译「重试失败」在翻译行下。左栏旧 `paper-task-summary` 折叠条已删除。任务右侧按需出现「重新解析」（选中非回收站 PDF 论文或已有待确认指令时），走 `reparsePaper` 两段确认（`/reparse`）。

`lib/translate-task.js` 按范围选择内容块并保存译文，`lib/translate-queue.js` 负责排队，`lib/file-lock.js` 仲裁跨宿主写入权。恢复任务时沿用记录中的范围；旧记录缺少范围时请用户重新选择。

选中 `local-model` 的任意模型即使用本地策略，只认提供方，不依赖模型 ID 或名称。整篇按块并发提交，最多 32 路，由 dsh-model 按槽和 KV 预算放行。每次翻译有独立的任务信号，仅在任务内复用公共前缀。非表格正文首次用精简纯文本指令；表格或重试保留完整提示和数值校验。云端并发、协议保存值和选区释义协议不变。

划词入口是 `lib/client.js` 的 `scheduleGloss` → `POST /gloss` → `lib/gloss.js` 的 `translateSelection`。本地松手立即请求，普通拉丁字母正文译中可在段内并行，完整结果合齐才回显。对齐与云端不拆句。排查术语漂移时先核对词表；调节冷启动频率请用本地模型页的「空闲自动卸载」。

## 验证

- 2027-01-01，初次适配源码 `f866710`：Linux x64 / Node 24.24.0，四组发布宿主各跑 `npm run check`，均 2599 通过、4 项 Windows 专属跳过、0 失败；发布包定向各 4/4。
- 版本点查修订源码 [`8e8945f`](https://github.com/Li-canghai/dsh-paper/commit/8e8945f65fa7ddb4aca3cdd15d85a3e8a61963ea)：Linux 上精确宿主 0.4.1-alpha.2 的 `npm run check` 2600 通过、4 项 Windows 专属跳过、0 失败；发布包定向 4/4，含新旧选择点查的定向 16/16。删除夹具覆盖多项命中、全未命中、重复、存储读取失败、版本竞争、旧记录版本 0 与重放。在旧草稿源码跑新夹具，因读取了论文关联列表而失败。该源码的 [六项 CI](https://github.com/Li-canghai/dsh-paper/actions/runs/53137332482) 全部通过，包含四个精确发布宿主的 Windows 全量与集成、Windows Node 26 翻译锁和并发请求、Ubuntu 真实 PDF 字形及选择像素回归。本次性能证据补录不改变运行时代码、配置或门禁；未部署 Desktop 或调用在线模型、MinerU。
- 性能基线 `40cb9e06`；两个规模各 17 轮 A/A/B，每轮换序、前两轮不计，精确宿主 0.4.1-alpha.2、Node 24.24.0、SQLite 3.54.1、Linux x64，Intel Xeon Platinum 8573C（9 个可用 CPU）。两个工作树装同一宿主测试夹具后运行 `node scripts/bench-host-compat.mjs <基线工作树> 1024 17` 与 `2048 17`。每库另含一篇 9411 段长文；首屏计入插件加载和实际 Fetch 目录页，随后首窗及同进程 15 次热读。不清操作系统缓存，不测 UI 绘制。Linux 峰值 RSS 取子进程自身 `/proc/self/status` 的 VmHWM，截止热读和 GC 后、未卸载时；其他系统不填峰值。目录页、首窗的 RSS 分别记录。
- 1025 / 2049 篇配对库容量分别为 13,861,980 / 16,742,655 B，基线、对照、新版一致；首窗 24 块均读取 49,973 B（JS 同步读取，不含 SQLite 内部 I/O），响应摘要一致。同轮候选减去两次基线平均值的差值中位数（小库 / 大库）：首次目录页 −3.118 / −9.531 ms，首窗 −0.797 / −1.045 ms，热目录页 −0.008 / −0.113 ms，热窗 −0.244 / −0.404 ms。
- 两库首次目录页瞬时 RSS 差 +296 / +134 KiB，扣掉宿主启动后 +366 / +236 KiB（对应 A/A 绝对差中位 308 / 392 KiB、最大 900 / 1004 KiB），同期堆已用量差 −349 / −379 KiB；首窗瞬时 RSS 差 +324 / +86 KiB。热读 GC 后 RSS −314 / −170 KiB、堆 −25 / −25 KiB；子进程峰值 RSS −386 / −276 KiB（对应 A/A 绝对差中位 588 / 404 KiB）。首读的瞬时 RSS 差没有随库规模增长，热读与峰值未观察到增加。[原始逐轮数据](benchmarks/dsh-0.4.1-alpha.2.csv)。
- 删除回执只读查询：`node scripts/bench-session-receipts.mjs`，同一个内存 SQLite 库 20 会话 × 4 组 × 每组 2500 关联，两种查询轮流测 17 次，前两次预热，输出逐项一致。命中时读取全部关联再取版本的中位耗时 121.420 ms，直接索引点查 0.082 ms；20 个全未命中 0.366 → 0.026 ms。不计宿主存在性查询及持久化删除操作。[原始数据](benchmarks/dsh-0.4.1-alpha.2-receipts.json)。

- 在插件目录分别运行 `node --test test/gloss.test.js` 和 `node --test test/reader-view.test.js`，验证分句顺序、时长无关的即时派发、迟到回复和取消。仓库根的 `node Plugins/dsh-model/scripts/benchmark-hymt.mjs --suite GA` 实测本机单次翻译及整篇回归。

- 运行 `node --test test/translate.test.js` 验证单块补译与其他提供方的闸门。Windows CUDA 安装完整后可从仓库根运行 `node Plugins/dsh-model/scripts/benchmark-hymt.mjs` 检查合成整篇、取消与恢复。Desktop 的 `/api/dsh-paper/translate-models` 按客户端约定带 JSON 内容类型，可检查 `local-model` 是否发布。未代用户选择模型或写入真实论文。

- 阅读区滚动条：在深色宿主选浅色纸张，检查长正文、笔记和边注的轨道透出纸纹，滑块能拖动；切换深色纸张或关闭纸色，检查滑块对比度和原生配色。
- 阅读区纸面：运行 `node test/client-css.test.js`。启用纸色，在固定面板内轮换 PDF、原文、译文、双语和笔记，检查四边纸纹连续，顶栏距上、左各 12 px。再缩放主格和副格，核对短内容仍铺满、长内容滚动时顶栏固定、边注可展开。
- 设置页纸色示例：打开设置 → 阅读 → PDF 阅读，确认六张色卡已加高，纸纹和颗粒与阅读区同一张纸的无文字处一致（夜纸为暗底）；切档、切页签再回来仍正常，无 WebGL 时退回原平色。
- PDF 首屏：在插件目录逐文件运行 `node test/page-image.test.js`、`node test/pdf-page-runtime.test.js` 和 `node test/reader-view.test.js`。核对同一裁边图只生成一次、首图失败仍能重试、缩放复用文字节点、切换论文清理旧请求。
- 页图编码：在插件目录运行 `uvx --from pypdfium2==5.13.0 --with pillow==12.3.0 python test/page_image_helper_test.py`。用合成 PDF 检查文字页解码后与纸色合成像素相等、灰度渐变及多色图表仍用原有编码。
- 浏览器复测时分别记录空页缓存和复开两种情况：从打开事件到目标页图片首次绘制，另记选字节点挂载时间。续读到中间页时检查视口内是目标页，不要把上一页出图或网络返回当成完成。

- `node scripts/smoke.mjs` 验证页面和图标分别注册，分区 id 配对、尺寸由宿主提供。

- 在插件目录运行 `pnpm run check` 和 `pnpm test`。`test/translate-task.test.js` 覆盖页码和正文范围，`test/translate-queue.test.js` 覆盖在途批次取消与已完成结果保留。
- 验证原生文件选择器时，在 Windows 从插件界面导入一份测试 PDF。验证租约时，用两个宿主共用一个临时论文库，同时提交该论文的局部翻译，确认只派发一次，重启后仍沿用所选范围。
- 文档语言设置：在设置 → 文献库 → 解析，确认「文档语言」是下拉选择；中文界面默认「中文（中英混排）」，英文界面默认「英文」。运行 `node --test test/settings-card.test.js`。
- 翻译术语表：在设置 → 文献库 → 翻译，确认输入是单个多行框（最高 4 行、可滚动，与上方状态行留 8px）且「添加」在右下角；每行 `原词: 指定译法` 可一次录入多条，重复原词更新已有译法。确认「范围」小标题已删，「模型选择」与选择器同一行靠右，且与「并发与输出」同字号颜色；MinerU Key 替换输入框与上方卡片留 8px。运行 `node --test test/settings-card.test.js`。
- 任务入口与浮层（D223）：运行 `node --test test/library-view.test.js`（94 项）与 `node --test test/client-css.test.js`（45 项）核对按钮位于「一键翻译」右侧、85.7% / 42.9% 一位小数口径、翻译/解析两行与剩余量、无锁定/Esc释放焦点/上膛不强制展开、按需「重新解析」及 hover/focus-within/open 浮层 CSS。全量 `test/*.test.js` 中另有 HEAD 既有或宿主 peer 缺链导致的失败（`model-selector-slots`、`analysis-abort`、`mineru-entry`、`smoke.mjs` 设置页断言），与本次改动无关。

## 显式兼容契约

新增 [`dsh.compat.yml`](../dsh.compat.yml)：`minDsComponents` 逐项取自本插件 `package.json` 的官方 DSH peer/直接依赖声明和 `engines.dsh` 宿主范围，`requiredLayers` 显式要求 `declared`、`structural`、`contract`、`docs` 四层检查。后续升级官方组件或调整支持区间时同步更新契约，不声明未验证的额外兼容承诺。
