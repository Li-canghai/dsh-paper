# Storage Next：万篇本地存储可行性报告

分支 `storage-next`，基线 `79065a2`。这是可选的真实存储后端与三个工具的独立工作模式，不是默认库的透明升级。结论：检索、条目更新和恢复值得保留；首次导入、旧库覆盖和桌面接线尚不满足替换条件。没有部署、改动实际库或推送。

## 1. 最终架构与操作语义

- `lib/next-store.js` 是同步读写入口；`addBatch` 异步等有界并行刷盘完成后才提交一批引用。`lib/next-state.js` 复用旧目录表、筛选、条目动作；原件按 SHA-256 命名，显示改名不搬动文件。`item` 在事务内取当前条目，`edit/rename` 检查期望版本，`setLibrary` 校验库级版本。批注数组按篇更新，译文按块覆盖不可变基线，失败译文不替换已有成功内容。
- `db/main.sqlite` 为主库；`db/recovery.sqlite` 单独保存有序事件及摘要链。主库 `BEGIN IMMEDIATE` 串行化，先在主库未提交事务内验证及应用，再提交独立日志，最后提交主库才确认。两库 WAL + FULL，不假设跨库原子。日志落盘后主库失败会报告 `JOURNAL_COMMIT_PENDING`；先重开核对序号和业务状态，不盲重发。快照用 `VACUUM INTO`，独立恢复验证全链，从快照回放尾部，不依赖损坏的源主库。完整性检查不等于防篡改。
- `blobs/` 存独立原件和资源；`packs/` 用独立 Zstd 3 帧保存修复后的检索段及节定位，目标 64 KiB，超大行单帧，尾表按帧校验。完整解析数组、Markdown、目录、基础译文与图片引用是最后一条独立载荷。`block(id, ordinal)` 只读命中帧；工具的结构化 blocks/section/notes 仍经 `read(id)` 解整篇尾部。分开保留两种正文，避免丢标记和结构。
- `search.sqlite` 是可重建的无正文 FTS5：按段分配连续 rowid，索引编码词频，中文单字与双字、普通英文走倒排，精确词组和复杂混排缩小候选后用原匹配规则校验。沿用旧评分与降级策略。内容提交水位控制补索引；元数据星标、译文与边注不动索引；显示改名仅重建该篇。主库、搜索库读取快照水位一致才返回；损坏或不匹配应显式报错，不能拿零命中代替。索引不做自动破坏性修复，可恢复到新目录重建。
- 插图按字节识别；限定范围的 PNG 仅重压 IDAT，校验解压扫描行一致且更小才采用，不支持的格式不改。旧渲染入口可通过 `DSH_PAPER_PAGE_CACHE_MAX_BYTES` 正整数开启登记式 WebP LRU，默认关闭。仅处理新登记的自身产物，在途、当前批和近期使用受保护，软上限，不清理旧缓存或文字层。独立工具模式尚无页图入口。

## 2. 使用与验证

实测环境为 Windows 内嵌 Node 24.22.3、SQLite 3.54.1，需有 `node:sqlite`、FTS5 contentless_delete / fts5vocab、原生 Zstd、支持硬链接的本机文件系统和仓库依赖。不支持网络共享目录并发写。旧版 Node 或桌面安装版能力需另外核验。

```bash
node scripts/bench-storage.mjs 10000 5
node --test test/next-store.test.js
node --test test/next-tools.test.js
node --test test/next-import.test.js
node --test test/next-search.test.js
node --test test/next-pack.test.js
node --test test/next-journal.test.js
node --test test/next-image.test.js
node --test test/next-page-budget.test.js
```

基准在仓库 `.tmp/` 新建独立批次并保留，不自动清理。管理命令只用于明确的离线副本和独立、绝对路径；先停写并自行备份，不直接在现用库试迁移。下列字符串均为占位符。

```bash
node scripts/storage-next.mjs import ABS_OFFLINE_LEGACY ABS_NEW_LIBRARY
node scripts/storage-next.mjs verify ABS_NEW_LIBRARY
node scripts/storage-next.mjs sync ABS_NEW_LIBRARY
node scripts/storage-next.mjs snapshot ABS_NEW_LIBRARY
node scripts/storage-next.mjs restore ABS_NEW_LIBRARY ABS_FRESH_RECOVERED
```

命令行导入预检后逐篇提交，验证和建索引成功才写激活标记。中断后不复用半成品；请另选新目标。`importLegacy` 低层接口本身不跨篇原子，必须专用空目标。只支持已登记、同主名、含完整原件与清单的 sidecar；旧版、歧义、多主名、链接、孤儿、未知字段或冲突会保守拒绝。任务、会话、设置、凭据、术语表、用量、回收账本和缓存不迁移。

插件开发入口 `await apply(ctx, { storageNextDir: ABS_NEW_LIBRARY })` 只注册 `Paper_library`、`Paper_read`、`Paper_annotate` 支持的动作，不开启旧 HTTP/任务/解析，也不允许一个工具写两个库。未配置沿用旧入口。可用 `openStore(abs)`、`add(input)`、`await addBatch(inputs)`、`item(ids, request)`、`edit(id, expectedVersion, changes)`、`list`、`search`、`read`、`verify`、`close`；见 `test/next-store.test.js`。低层 API 假设已解析、可信的 JSON 数据；真实 PDF 签名与旧清单校验由离线导入器承担。

## 3. 实测与未解决问题

新增 8 个文件共 46 项测试通过。用内嵌 `node:test` 按文件收集逐例结果；同进程反复建测试流出现监听器数量警告。另有旧工具 69 项、旧页图相关 31 项断言通过（后者使用重定向临时路径、移除旧递归清理挂钩的隔离副本）。受限 Bash 无法启动外部 Node，未跑标准 CLI 全套、完整打包及实际桌面部署；管理命令测其 `manage` 函数，插件工具用模拟 ctx + 真实本地存储。双连接、冲突、日志尾部补齐、移走主库后恢复和损坏检查已测，不等于跨 OS 进程或真实断电。

真实库只读、仅内存：209 篇 59,022 段。固定词 retrieval、attention、"long term"、memory model、0.05、学习、神经、GPT-4、context neural unlikelyterm、"language model"、模型、人工智能、2022、café、memory 注意力。逐项对比旧 scanMatches + pageOf：总数与首页至多 20 条文档 ID、块 ID、篇排名、得分、部分命中标记和片段均一致。使用匿名 ID 作为两侧同分题名，非真实前端排序。内存检索库 7,532,544 字节；与既有磁盘库的历史占用不作直接加速比。206 份同主名四件套（另 3 份未配齐跳过）的正文 JSON、Markdown、目录和译文 90,831,480 字节，按正式分帧规则在内存重算 27,416,602 字节（含检索段和节引用，图片引用列表设空），减少 69.8%。不含 PDF、图像、SQLite、日志或备份，不能当作全库节省率。

未闭环：首次持久导入比简化旧写入慢；高频长词组候选可逼近全库；显式小范围仍需过滤全局词项倒排；标签/集合完整写有改进空间，事件日志、快照、孤儿对象尚无安全回收；快照和日志依赖原件及压缩包，不防整盘损失。未覆盖完整 GUI、解析队列、重解析与锚点迁移、原页、完整书目导出等。严格导入器对历史异常未做自动修复，未将真实库复制到磁盘。真实万篇长文、中文密集语料、实际图片收益和高并发尾延迟均待测。

## 4. 万篇同轮比较

10,000 篇 × 12 段，英文短句和中文，104 篇含目标短语。固定合成字节，不是真 PDF；数据写盘。旧端保留内存记录清单，目录走 lite 查询，检索使用旧 runIndexedSearch（英文）或 scanMatches（中文、词组，所有文档都有中文）；新端使用 openStore。比较命中、第一页完整字段、分页 ID。每组固定先旧后新，热缓存与顺序有影响。写入、建库各一次，其他五次取中位数，不推断 p95。首次旧端只写简化的 5 个文件，不做同等 fsync、校验和独立恢复，更不是完整旧解析入库；新端每批 100 篇、每份对象强制刷盘。

| 指标（ms） | 原始读数 | 中位数或单次 |
|---|---|---:|
| oldSource | 16789.56 | 16789.56 |
| newSource | 135238.23 | 135238.23 |
| oldCatalogBuild | 1039.31 | 1039.31 |
| oldSearchBuild | 8491.68 | 8491.68 |
| newSearchBuild | 4253.21 | 4253.21 |
| oldPage | 3.19 / 1.61 / 1.87 / 1.37 / 1.54 | 1.61 |
| newPage | 0.84 / 0.44 / 0.49 / 0.4 / 0.4 | 0.44 |
| oldFiltered | 6.75 / 6.77 / 7.64 / 7.23 / 6.81 | 6.81 |
| newFiltered | 5.44 / 5.46 / 5.91 / 5.15 / 5.45 | 5.45 |
| oldDeep | 5.05 / 5.57 / 5.39 / 5.12 / 6.68 | 5.39 |
| newDeep | 1.04 / 1.21 / 1.37 / 1.11 / 1.09 | 1.11 |
| oldStarPage | 252.94 / 323.3 / 276.06 / 263.7 / 247.98 | 263.7 |
| newStarPage | 8.43 / 9.54 / 5.88 / 5.59 / 5.75 | 5.88 |
| oldWord | 448.51 / 384.34 / 399.68 / 413.27 / 356.25 | 399.68 |
| newWord | 5.44 / 5.13 / 3.91 / 4.31 / 4.55 | 4.55 |
| oldFrequent | 672.92 / 696.57 / 723.1 / 735.84 / 751.33 | 723.1 |
| newFrequent | 108.54 / 112.27 / 101.09 / 104.13 / 112.75 | 108.54 |
| oldCJK | 5214.86 / 3955.39 / 3497.84 / 4072.09 / 4176.25 | 4072.09 |
| newCJK | 7.21 / 3.99 / 3.83 / 4.34 / 6.08 | 4.34 |
| oldPhrase | 3687.34 / 4285.72 / 4209.41 / 3629.05 / 3646.25 | 3687.34 |
| newPhrase | 17.98 / 22.21 / 18.81 / 17.83 / 22.08 | 18.81 |

Word / Frequent / CJK / Phrase 依次为 cortex、attention、记忆、"cortex episodic"；命中 104 / 46664 / 104 / 104 段，回读 20 / 20 / 20 / 124 次。StarPage 含写星标与刷新；Deep 为 offset 5000；Filtered 为标签加状态。

逻辑字节（关闭后，含新日志，不含历史快照、文件系统分配簇及页图；旧基准简化了真实目录形态）：

```json
{"legacy":69668791,"next":35078545,"oldSearch":38912000,"newSearch":5865472,"main":14544896,"journal":6238208,"packs":8221063}
```

首轮负结果：深翻旧 5.62 ms、新 12.70 ms，计划有末排序键临时 B 树；改用排序方向一致、含文档 ID 的索引及延迟查版本后第二轮新 1.11 ms。首版串行持久写 164.40 s，有界异步刷盘后 135.24 s（不同轮次，不是严格单变量对照）。搜索段与正文尾部分帧后包体由 5.92 MB 增至 8.22 MB，换取命中不解整篇。保留负结果，不把牺牲持久性当优化。
