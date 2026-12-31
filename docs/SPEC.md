# dsh-paper 规格

本页给出对外稳定契约：工具面、配置项、HTTP 路由、存储布局、状态码与部署命令。
机制见 [ARCHITECTURE.md](ARCHITECTURE.md)，会坏的地方见 [PITFALLS.md](PITFALLS.md)。

## 独立库增量协议（格式 7）

- 完整模式只接受已初始化的 `dsh-paper-next/7`。低层工具仍可按旧协议打开 1–6；仅打开不会把旧库改成新格式。旧库向新库的正式切换仍需用户确认。
- 第 2 版恢复事件可以是原 JSON 或 `z1:` 加 Base64；新版译文编辑和分段评分目录可存原 JSON 或二进制。压缩体为 4 字节小端原长度加带校验的 Zstd 帧；原长 1 KiB 至 16 MiB 且含封装至少节省 1/8 才采用，解码限制窗口和原长。旧 JSON 仍可读，不就地重写历史。格式 7 尚在开发，不能用本轮以前的开发版回写新载荷。
- `/next-window` 和 `/reader` 返回 `pdfVersion`（当前 PDF 摘要）；`/page-image`、`/pdf-page` 可带该参数，过期返回 409。修订版不带版本的页图响应为 `no-store`。同一原件的并发校验共享读取，成功结果限 64 项、30 秒，并核对路径、期望摘要、设备、文件身份、时间及大小。
- `/reader-info` 不带 `context` 时不加载整篇批注或引用。带 `version` 可分别用 `context=annotations`、`context=references` 请求；`context=1` 兼容合并结果。`notes` 按 `offset` 返回最多 50 条。
- 新库受管 WebP 和文字层共用 `DSH_PAPER_PAGE_CACHE_MAX_BYTES`（默认 512 MiB）。预算是有在用保护、最小保留时间和分批驱逐的软限制；旧文件不自动纳入。查看副本另计。
- 迁移预检检查目标卷可用量。估计新增字节为去重 PDF 字节 + 其他已登记输入字节的三倍 + 每篇 16 KiB + 64 MiB 余量。报告 `capacity` 含 `inputBytes`、`pdfBytes`、`estimatedBytes`、`availableBytes`。这不是压缩后大小或磁盘预留；不足时阻止导入，保留旧库和本次失败目录。

## 插件清单

| 项 | 值 |
| --- | --- |
| 包名 / 副本名 | `dsh-paper`（两者相同） |
| 宿主入口 | `lib/index.js`，顶层 `name = 'dsh-paper'`、`inject = ['sessionPersistence']`；HTTP 面与工具都惰性取服务 |
| 客户端入口 | `./client` → `lib/client.js`（`dsh.client.platform = 'web'`） |
| bundle 激活 | `cordis.patch.yml` 一条 `insert`（id `dsh-paper`） |
| HTTP 前缀 | `/api/dsh-paper`（`API_BASE`） |
| Node 要求 | `engines.node >= 22.12.0` |
| 宿主区间 | `engines.dsh = >=0.3.0-rc.1 <=0.9.0-rc.1 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.1` |
| peer 依赖 | `@deepseek-ai/schemastery ^3.18.1 \|\| ^3.20.2-alpha.3 \|\| ^3.21.1-alpha.1` |

## 工具面

工具数量固定为四个，新能力使用已有工具的动作和参数。

| 工具 | 用途 | 写入范围 |
| --- | --- | --- |
| `Paper_analysis` | 解析 PDF、复用结果、后台排队 | 默认入库；`library:false` 只独立导出 |
| `Paper_library` | 查询、书目维护、分类、导出、重建、会话注入 | 对应库操作；无永久删除 |
| `Paper_read` | 章节、正文、块、笔记、译文、原页、检索、体检 | 只读 |
| `Paper_annotate` | 添加或撤销 AI 边注 | 边注文件 |

`paper` 共用同一指认规则：完整 `documentId`、唯一的 8 位及以上十六进制前缀、PDF 文件名（可省扩展名）、
Markdown 路径或标题片段。精确匹配优先，多个候选时返回错误，不猜测；只处理一篇的动作拒绝多个不同目标。
同一匹配层依次按原名、Unicode 规范等价写法和标点归一查找；完整题名优先于标题片段。原名的唯一命中优先保留，
技术符号与语言中的字形标记保留，`C++` / `C#` 和字形标记不同的题名分别匹配；仅有近似题名时仍可能返回歧义。
明确的 id、id 前缀和文件路径只按地址匹配，失败时不会退回其他论文的标题；标题片段只匹配包含该片段的已知标题。
四个工具拒绝未声明的顶层参数，避免拼错选择参数后静默读取全文或执行默认写入。集合优先匹配完整路径，短名须唯一。

**结果呈现**：DSH 原生工具消息包含完整结构化结果的 JSON 文本，原页图按模型能力附图。
成功回执包含可继续调用的论文 id、块 id、分页游标或下载链接；内部存储绝对路径不对模型展示。
用户自己的 `sourceDir` 与独立解析的导出路径仍可返回。`ok:false` 带机器可读 `code` 和说明，
歧义章节另带 `candidates`。批处理返回逐篇失败，不把部分失败报成全部成功。
异常回执与后台任务进度使用同一套路径过滤，兼容 Windows 两种路径分隔符。
关联工作文件夹可查询 `Paper_library get` 或 `Paper_read meta` 的 `sourceDir` 与 `sourcePdfPath`；
正文、笔记和译文通过工具读取。

### `Paper_analysis`

`source` 按行接受本地 PDF、文件夹、HTTP(S) 链接、**裸 arXiv 编号**（`1706.03762` /
`1706.03762v2` / 老式 `hep-th/9901001`）或 DOI。判别顺序里裸编号排在**相对路径之后** ——
cwd 里真有一个同名文件时路径优先；形似路径的输入仍按「文件不存在」报错，不会被编号分支吃掉。
已入库论文可传完整的 64 位 `documentId`，大小写均可；路径和编号支持成对引号。
入库与独立解析均接受 `LF`、`CRLF` 和 `CR` 换行；路径中的逗号与空格不拆分，单条无效输入单独列入失败。

arXiv 与 DOI 的元数据只从 HTTPS 官方端点取，并核对响应里的论文编号（arXiv 比到版本，DOI 比到大小写归一）；

🔴 **PDF 按带版本地址取**（`/pdf/<id>v2`）：`/pdf/<id>` 是可变地址，而下载缓存按 URL 永久命中 ——
用不带版本的地址，第二次导入会拿到第一版的字节却配上最新版的事实。记录里的 `archiveId` 仍是不带版本
的编号（版本会变，标识不该跟着变），`sourceUrl` 就记着这次取的是哪一版。元数据拿不到时只能沿用不带
版本的地址，这是明确的降级。下载的临时文件是 `<缓存主名>.<pid>-<uuid>.tmp.pdf` 且以 `wx` 独占打开 ——
同进程并发下载同一 URL 时不会互相踩文件。落地页里的 PDF 链接在解析 URL 之前先解**属性值**里的 HTML
实体（`&amp;token` → `&token`），整页文本不做替换。

arXiv 对不上就降级为「只下载 PDF、标题退回编号」，DOI 对不上则整条失败——这条路径的 PDF 链接完全由响应给出，
请求侧没有可锚定的地址，也就没有可降级的余地。伪造或不符的题名/作者/年份一律不入库。

| 参数 | 语义 |
| --- | --- |
| `library:false` | 仅接受本地 PDF，走独立解析通路，不写论文库；结果为 PDF 旁同名 `.md` |
| `wait_ms` | 默认 0，上限 120000；工具超时预算为 150000 毫秒 |
| `papers[]` | 批量结果，逐篇给 `sourceDir` / `sourcePdfPath` 与状态 |

结果已存在时同步返回 `mode:"result"`、`documentId` 和 `outlineText`；正文用 `Paper_read` 获取。
尚未完成时返回 `mode:"queued"`，可用宿主 `job_output` 查询 `jobId`。
通过 `run_code` 调用时，外层预算也须覆盖来源准备与等待时间。外层超时或调用取消不撤销已入队解析；
工具停止等待后，另向模型提供实际处理回执，包含可用的 `taskId`、`jobId` 和逐篇状态。
模型应按回执使用 `job_output` 查询，避免因 `tool call aborted` 重复提交；完成结果和输入失败会分别说明。
尚未执行的调用不会声称已提交后台任务。此回执通过工具执行上下文的 deferContext 附加到当前批次。

`taskId` 是持久任务编号，`jobId` 仅在宿主当前生命周期有效。没有后台任务服务时，
`jobUnavailableReason` 说明原因；稍后用同一批来源重调可复用结果。

`taskId` 有三条查询路径，回执里的编号在三种场合都能兑现：侧栏任务卡片显示「编号 …」；
`GET /task?id=<taskId>` 返回 `{ task, progress }`；`Paper_analysis` 只传 `taskId`
（不传 `source`）时直接回该任务的登记项与逐篇状态。宿主的任务清单不可用时，
查询降级成一句说明而不是抛错——查不到就说查不到，不编一份假进度。
后台进度文本对已入库论文引导使用 `Paper_read`，不展示内部 Markdown 路径。
`library:false` 只启动本次点名的条目，不启动面板中其他尚未确认的任务。

### `Paper_library`

- 查询：`list` / `get` / `collections` / `tags`；列表支持关键词、阅读状态、标签、集合、
  星标与回收站筛选，以及 `unbound` / `unfiled` / `compact` 和 `offset` / `limit`。
  关键词兼容 Unicode 规范等价写法，并保留原有子串命中。
  `order` 为 `added`（加入时间，新在前）/ `title`（篇名）/ `opened`（最后打开）/ `year-desc`（出版年份新→旧）/
  `year-asc`（旧→新），单次覆盖显示排序，置顶规则不变。年份取书目字段的第一段四位数字，
  **没有年份的论文在两个方向下都排最后**（它表达的是「没有这个事实」，不是「最早」）。
  同一串值也是排序偏好 `library.sort` 的取值域（`sort` 动作写入前按它校验，非法值 400）。
  `readable` 表示 Markdown 存在、非空且有块标记。
- 完整注入清单：`{action:"list", injected:true, offset:0}` 查询当前会话选中的论文，
  按 `total`、`offset`、`limit` 继续翻页；包含未能放入本轮注入消息的条目。
  `inject` / `uninject` 更新期望状态，下一轮投递，不自动发起模型请求。
- 书目：`{action:"metadata", paper:"…", fields:{doi:"…", volume:"…"}}`。
  仅更新指定字段；字符串空值清空，`authors:[]` 清空作者。支持题名、作者、年份及 DOI、
  出版方、卷期、页码、地点、日期等书目字段，不自动猜测缺失事实。
  自动补全使用 `{action:"metadata", paper:"…", enrich:true}`：默认先预览，`dryRun:false` 保存。
  详见 [书目信息补全](metadata-enrichment.md)。
- 书目互通：`import` 预览或保存 BibTeX/BibLaTeX、RIS、CSL-JSON，支持无 PDF 条目；`export` 批量生成书目文件。
  界面入口是「添加论文 → 导入书目文件」和工具栏「导出书目」。详见[书目导入、导出与引用样式](bibliography.md)。
- 引用样式：`styles` / `style-install` / `style-select` 列出、安装和选择 CSL 样式；界面入口是「引用样式」。
  内置 APA、GB/T 7714、IEEE、Nature、Vancouver、Harvard，支持本地期刊 `.csl` 及已安装父样式的依赖样式。
- 导出：`citation` 返回 BibTeX、RIS、CSL-JSON 或 CSL 文本；`apa`、`gb-t-7714` 指定对应样式，
  `csl` 使用所选样式。`notes` / `html` 返回下载 `url`。每篇每种格式复用一个导出文件，原子替换。
  离线 HTML 与阅读器**同一套正文口径**：表格按**逻辑栅格**折成 GFM（空单元格占住槽位、
  `rowspan`/`colspan` 按合并关系展开，保不住时退回原文而不是给一张错列的表）、公式带回
  `\tag{n}` 编号、图表脚注随块输出 —— 三处任一走偏，同一份数据在两处就长得不一样。
- 维护：`{action:"rebuild", target:"outline"|"index", dryRun:true}` 默认只预览；显式 `dryRun:false` 执行。
  章节树可指定 `paper` / `papers`，检索索引始终对齐全库。
  不重新解析 PDF，不改写正文、划线、边注或译文。
- 条目与归类：`star` / `pin` / `status` / `tag` / `untag`、`trash` / `restore`、
  `rename`，以及 `collection-add` / `collection-rename` / `collection-move` /
  `collection-remove` / `file` / `unfile`。属性写入与面板共用串行写入路径；不提供永久删除。
- 合并：`tag-rename` 同步标签颜色与保存搜索；`collection-merge` 合并递归成员后删除来源集合树；
  `collection-move-items` 默认移动，`keepInSource:true` 只加入目标。
  `collection-remove` 默认只删集合，显式 `trashItems:true` 才把论文移入回收站。
- 视图：`sort` / `group-hide` / `group-pin`；源目录：`bind` / `rebind` / `unbind`。
  `rename` 继续只调整库内资产命名，不自动搬动用户源文件夹。

### `Paper_read`

动作：`outline` / `section` / `blocks` / `notes` / `translation` / `page` / `meta` /
`search` / `audit`。

- **章节定位**：`section` 接受标题、当前 `#N` 序号或标题块 id。
  接受目录里的 `b:` 前缀、块区间和前后置标记；完整标题与祖先路径优先按原文和 Unicode 规范等价写法匹配，
  再兼容全角、NBSP、常见 Unicode 连接号与空白。精确的 `H₂O` / `H2O`、`α−β` / `α-β` 标题分别定位。
  歧义返回带 `blockId` 与序号的 `candidates`，正文和译文均可用候选的裸 id 或 `[b:id]` 消歧。
  章节片段也优先保留技术符号，并按 Unicode 词边界匹配，避免命中西里尔、希腊、阿拉伯等文字单词的内部；
  中日韩文字支持连续片段。同名章节支持完整祖先路径或唯一的路径后缀（用 ` / ` 连接）；
  目录中有上下文前缀的章节附 `path` 供直接回读。
  省略 `section` 读取全文；显式空字符串或只含空格式标签的章节引用报 `SECTION_REQUIRED`。
  `scope` 默认 `with-children`；`self` 只读当前标题直接所属的正文。
  `scope:"self"` 必须同时给出 `section`，不会在未选章节时退回整篇；单篇动作不接受 `papers`。
- **块定位**：保留 1 起的数字 `from` / `to`，新增包含两端的 `fromBlock` / `toBlock`，
  或 `blockId` 配合 `span`。块 id 可直接取自目录或检索结果。
  块地址也接受完整 `<!-- b:id -->` 标记和反引号包装，读取与边注写回使用同一归一规则；
  单个块参数中的不完整包装、空包装或多个标记不自动缩成一个有效地址。
  无效、逆序或混用两种地址的区间报错，不降级成读取全文；`span` 必须配合 `blockId`。
  块区间参数只用于 `blocks`，`section` / `scope` 只用于 `section` / `translation`；
  其他动作收到这些参数返回 `INVALID_ARGUMENTS`，不会静默忽略。
- **正文续读**：`section` / `blocks` 每次最多 32 KB UTF-8，Unicode 字符不切半。
  返回 `offset` / `totalChars`；截断时给 `nextOffset`，保留原参数并将其用作下一次 `offset`。
  字符游标按 JavaScript UTF-16 计，调用方应直接复用返回值。
  `blockIds` 与 `pageFrom/pageTo` 只描述本次文本实际涉及的块和页。
  表格返回 caption 与表格正文；正文来自现有解析产物，不启动额外的文字提取程序。
- **正文折掉行内 HTML**：`section` / `blocks` 交付前过 `inline-html.js` 的 `plainInlineText` ——
  剥壳**保留字**，与阅读器、导出、翻译提示词同一份输出。代码围栏、行内代码和有定界符的公式逐字保留，
  混合段落仅清理这些区域以外的排版标签。表格 `<td>` 结构由表格转换处理，不作为行内排版标签删除。
- **资产块照样要读出来**：`figure`（MinerU 的 image / chart 的规范类型）即使没有题注也留
  `[图]（第 N 页）` 占位。表格与图块的 `footnote`（`table_footnote` / `chart_footnote`）接在本块之后
  （同一句已出现在题注里就不重复）。
- **表格正文进翻译**：`translatable-text.js` 的 `translatableTextOf` 是载荷 / 待译判定 / 源哈希的**唯一口径**：
  表格的可翻译文本 = `caption + GFM 表格`（`table-gfm.js` 的逻辑栅格版，与导出、阅读器同一份）。
  收到译文后 `sameTableShape` 校验**行列数与数字多重集**：模型改了数值或吞了一行就拒收该块
  （重试仍不行则整批报失败）。`lines` 方言允许表格译文紧跟在自己的 id 行之后连续多行；`json` / `plain` 照旧。
- **限流要等再重试**：模型提供方按**分钟窗口**算 RPM（实测腾讯 hy-mt2-pro：`RPM limit 60`）。
  429 / rate limit 类失败的退避是 4s → 8s（有 `retryAfterMs` 就听服务端的，上限 30s），
  等待期间取消即收手（不再多发一次请求）。重试用尽后的错误会明说「这是限流」并给出下一步。
- **公式只序列化一处**：`blocks.js` 的 `mathMarkdown`，只包一层 `$$`、把 `math.tag` 放回 `\tag{n}`。
  上游原文自带定界符（实测 1391 个 equation 全部自带），渲染层再包一层就会得到 `$$\n$$…$$\n$$`。
- **两种坐标**：`section` 按阅读顺序切、`blocks` 按块数组顺序切（见 [ARCHITECTURE](ARCHITECTURE.md#两种坐标阅读顺序与块数组顺序)）。
  `blocks` 的区间跨进下一节时 `notice` 会点名越界到哪一节（只提示，不裁剪）。
- **内容形态与空节**：`notice` 按实际内容类别给话，共五类：正文、表格、代码、图像、公式。
  只有资产块时明说「这一节只有表格 / 代码 / 图像」；无任何内容返回 `SECTION_TEXT_UNAVAILABLE`；
  图片节明确说明图内内容未包含在文字中。按 `readPages` 用 `page` 核对，不能从短节推断论文没有内容。
- **空节时给出「正文可能在上一节」的证据**：`evidence:{blockId, sectionTitle, words}`，
  `notice` 里同时用一句话说明。🔴 **判据只认版面证据**：那一块要么本身是资产块（表格 / 代码 / 图 / 公式），
  要么是题注行（`Table 4: …`）。普通正文段落顺带提到本节标题词**不算证据**。
- **`chars` 与 `section` 同口径**：`outline` 的 `chars` 恒等于 `section` 返回的 `text.length`。
  **空节记 `0`**：`section` 对空节一个字符都不给。
- **目录续读**：`outline` 支持 `papers` 批量读取首页；每篇 `maxChars` 默认 8000、上限 32000。
  每篇独立返回 `nextOffset` 和 `totalChars`；大目录须改用单篇 `paper` 与该篇游标续读。
  批量范围中任何论文指认失败时先返回失败清单，不读取其他论文。
  默认返回本页章节的 `sections:[{blockId,title}]`；`chars:true` 才额外计算并附字符数（含子节）。
- **笔记和译文**：`notes` 返回与阅读器同源的划线、笔记、AI 线程，线程带可撤销的 `id`；
  原块已不存在的边注附 `orphan:true`。`translation` 返回逐块译文。每次最多 200 条，
  使用 `offset` / `limit` 翻页，返回 `total`、必要时返回 `nextOffset`。
  带原文指纹的旧译文若与当前块不符，不作为当前译文返回，附 `staleTranslationCount` 与原文回读指引。
- **元数据**：`meta` 包括有效 `bibliography`、块数、`outline:{version,budget,truncated,updatedAt}`、
  标签与星标；目录文件不存在时不编造维护信息。
- **体检**：`audit` 返回空节、重复标题、过长标题、缺失或重复块 id、以及块序错位的问题码及锚点，只读不修正文档。
  `DISPLACED_BLOCKS` 报的是「在块数组的连续区间里、按阅读顺序却属于别的节」的块。
  区间取「到**下一个任意层级的可见标题**为止」，同一批块不会在父节与子节上各报一次。
- **检索**：不传论文范围时搜全库，也可指定 `paper` / `papers` / `collection`，再叠加
  `status` / `tags` / `trashed` 筛选。多词默认同块 AND；严格无命中时可返回明确标记的部分命中。
  同时指定论文和集合时取交集；索引与扫描按相同候选范围计算排名。
  查询自动处理标点与英文问句常词；引号内匹配完整连续词组，不能命中更长英文单词内部。
  英文采用保守词形归一，中文按子串匹配；不会自动推断同义词或跨语言含义。
  三个及以上查询单元在严格零命中后，至少命中两个且覆盖六成才可返回部分命中；引号词组、数字和版本标识始终必需。
  每条命中含论文 id、`blockId`、`paperRank`、`score`、`snippet` 和可定位的最近前置可见标题
  `section:{blockId,title}`（存在时）。`order` 默认 `score`，可用 `paper` 按论文分组。
  `offset` 从 0 起，`limit` 默认 20、上限 50；`snippetChars` 默认 90、上限 2000。
  还有命中时返回 `truncated:true` 和 `nextOffset`；末页不返回续页游标。
  未带块标记的 Markdown 不伪造检索地址，失败清单说明未参与的篇目。
  正文文件无法读取时也明确报告未参与检索，不把读取失败解释为该论文零命中。
- **原页**：`page` 使用阅读器同源渲染缓存。附件服务可用且模型明确支持图片时返回图片块，
  否则返回页面 `url` 与原因，不返回内部图片路径。

### `Paper_annotate`

默认 `action:"add"`：`paper` + `blockId`（`head` 表示整篇）+ `kind:"answer"|"note"` +
`text`；多段用 `targets`。全部目标校验通过后一次写盘，回执 `written[].id` 可供撤销。
显式 `targets` 必须非空；块列表无法读取时，段落写入返回 `BLOCKS_UNAVAILABLE`，整篇 `head` 旁注仍可使用。
`{action:"delete", paper:"…", threadId:"…"}` 删除指定 AI 线程，已不存在时幂等成功，
不删除用户划线。`Paper_read notes` 同样返回线程 id。

工具与面板边注写入都在**这一篇论文的写锁**里完成（与改名、发布同一把锁），路径与记录在锁内
重新取，改名之后仍写到新主名。旧文件损坏或版本不支持时拒绝覆盖，不得以空列表代替用户内容再写回。
`kind:"answer"` 未给 `question` 时仍用正文兜底，并一次写好答案。

## 库记录 ↔ 工作区目录（`sourceDir`）

D128 之后 PDF 本体只留在 runtime（`runtime/dsh-paper/library/<sha256>/`），记录里的 `pdfPath` 指向那份副本。
于是「这篇论文在**用户工作区**的哪个文件夹」不记下来就再也推不出来 —— 而配套的 `.md`、
`Source/`、`Reproduction/`、`Thought.md` 全按它定位。

- **记录上多一个 `sourceDir`**：入库那一刻由 `resolver.add()` 取的源目录（`dirname(pdfPath)`），
  与手动「存一份到论文文件夹」共用同一个值。`reparse` / `retry` 不传它，但 `publishDocument` 会**继承**
  已有记录 —— 否则重解析一次就把绑定抹掉。🔴 继承必须**热优先、冷兜底**，且必须在**任何写盘之前**读。
- **`sourcePdfPath`** 记录本地导入时的原始 PDF 路径，与 `sourceDir` 一并保存到论文清单，
  冷归档和库内改名保留关联。模型可用原始 PDF 路径查回同一 `documentId`；用户移动文件后，这个字段
  仍表示导入来源，不保证文件仍在原处。`bind` 按内容哈希补齐目录与原文件路径；`rebind` 或 `unbind`
  清除旧原文件路径，避免把新目录与旧文件混用。
- 🔴 **只收 runtime 之外的目录**：没有显式来源时 `add()` 退回 `dirname(pdfPath)`，而 `retry` 那条路上
  那已经是 runtime 副本。判据与旁挂共用 `isWithin`（`mirror-export.js`），两处规则必须是同一个。
- **回读面（四个工具都带）**：`Paper_library` 的 `list` / `get`、`Paper_analysis` 的 `papers[]`、
  `Paper_read` 的 `paper`、以及 `Paper_annotate` 成功回执 —— 后两个是按需加的：读一篇时要知道配套
  `Source/` 在哪，写回之后往往紧接着更新 `Thought.md`。模型据此推导，不需要任何外部映射表。

### 补绑：`Paper_library action=bind`（磁盘 → 库）

`dir` 传文件夹绝对路径（**一行一个**，可以是分类根目录）。宿主扫目录、按**内容哈希**匹配已有记录、
只在 `sourceDir` 不一致时写一次。

- 🔴 **只读用户目录、只写库记录**：不解析、不旁挂、不动用户文件一个字节。
- 返回 `bound`（新绑）、`already`（已最新）、`unknown`（库里没有，先入库再绑）、
  `unboundCount`（绑完之后还有多少条记录没有源目录）、`failures`（读不了的路径）。
- `dryRun: true` 只报账不写记录 —— 逐条 `updateDocument` 中途被打断会留下半绑定，先看一遍更稳。
- 哈希匹配的好处：文件夹改名、记录改名、PDF 改名都不影响命中；代价是 **PDF 内容变过就匹配不上**。

🔴 **bind 是单向的，缺的那一半靠 `list` 的 `unbound` 筛**：`list` 加 `unbound: true` 只看
「没有可用源目录」的记录，并把两种情形分开报（**未绑定** = 记录里没有 `sourceDir`；
**目录已不存在** = 绑过但那个文件夹现在不在磁盘上）。磁盘探针只在开这个过滤时逐条调用
（`deps.dirExists`）—— 每次库视图都 stat 一遍几十条记录，是给侧栏轮询白付的钱。

### 改指向 / 解绑：`rebind` / `unbind`（库 → 磁盘）

`rebind` 传 `paper` + `dir`，把这**一条**记录的 `sourceDir` 指过去；`unbind` 传 `paper`，清空它。

- 判据与 bind 相反：不看内容哈希、只听指认 —— PDF 换过版本（重新下载、出版社版换 arXiv 版）之后
  哈希变了、`bind` 永远认不出来，而这条记录身上还有划线 / 笔记 / 译文；删掉重入的代价正是这两个动作存在的原因。
- `rebind` 会顺便说清那个文件夹里的 PDF 与库记录**内容是否一致**（一致 / 不同 / 没有 PDF）——
  说「不同」时明确告诉模型：库里的正文仍是旧那份，要换正文得重新入库。
- 拒绝相对路径、不存在或不是目录、以及 runtime 之内的路径（与 `publishDocument` 共用 `isWithin`）；
  冷归档记录直接重写它自己的归档记录（`updateDocument` 只认热记录）。

### 手动「存一份到论文文件夹」

入口唯一：`POST /mirror {documentId}`；落盘核心与「解析」Tab 共用 `lib/mirror-export.js` 的 `mirrorMarkdown`。

- **写到哪**：记录上的 `sourceDir`。🔴 目标目录**必须已经在** —— 被挪走或删掉时报错，
  绝不按记录里的路径凭空 `mkdir` 出一个；没有 `sourceDir` 的论文同样报错。
- **文件名 = PDF 在磁盘上的原名**（`attention.pdf` → `attention.md`），取 `sourcePdfPath` 的 basename，
  不用记录里那个可能已被自动改名的 `pdfName`。
- **覆盖前先备份**：同名 md 内容不同 → 先改名成 `<主名>.bak-<YYYYMMDD-HHmmss>.md` 再写；
  内容逐字节相同则不重写、也不备份 —— **但图片照旧补齐**（手工删过 `images\` 是常态）。
- **图片只增不改**：按内容哈希命名的图同名即跳过；不清理孤儿图、不删任何文件。
- **如实回报**：只在 `mirrored: true` 时说「已复制」；内容一致时回 `reason: 'unchanged'`。
  拒绝原因分开报（见[状态码一节](#状态码与错误码)）。
- 🔴 **记录字段不受影响**：`sourceDir` / `sourcePdfPath` 与写不写盘是两件事 —— 它们照常入库、
  照常跨重试继承、`Paper_library` 照常查得到，源目录绑定也照常用。

## 右栏「解析」Tab（独立通路）

一条**不进文献库**的 PDF → Markdown + `images` 通路：解析结果直接写到 PDF 所在目录旁边，
不建文档记录、不写 `item.json`、不改库清单。

- **入口**：右栏 tab 条的新增控件 → 引导页里的「解析」框（`guide` 条目那样注册的，没有它这个
  tab 叫不出来）。类型 id/kind 都是 `dsh-paper-parse`，正文走同一个 keyed 槽
  `sidebar.right.pane.tab`（与「译文」并列的第二个 tab，互不顶替）。
- **加 PDF**：`选择 PDF（可多选）` 走 `/pick`（系统框本来就支持 Ctrl 多选）；
  ⚠️ `/pick` 只回**系统窗口实际返回的路径**，侧栏照单逐篇 `/add` —— 它不认文件夹、也不会替用户
  补全同目录里的其他 PDF；整目录入库只发生在 `/pick-folder` + `/scan` 这条路上。
  `选择文件夹` 走 `/pick-folder` + `/parse-scan`，与文献库的 `/scan` **共用同一张扫描授权表**
  与同一套高危目录确认。
- 🔴 **加进清单 ≠ 开始花钱**：`/parse-add` 与 `/parse-scan` 只把条目写成 `pending`（界面「待解析」），
  先在面板上复核这一批，再点**「开始解析」**（`/parse-start`）才真正提交 MinerU。
  `pending` 与 `queued` 是两种状态：前者「还没开跑、还来得及撤」，后者「已下令、在等并发位」。
  面板顶部那行也会把共用的上限写出来（`与文献库共用：同时最多 4 路 · 每分钟最多 45 次提交`），
  读数来自 `/parse-list` 的 `limits`。
- **产物**：`<PDF目录>\<同名>.md` + `images/\**`（图片相对路径原样复制，正文一行不改）。只复制这两种 ——
  不放 outline / content.json / manifest。
- 🔴 **并发与额度与文献库共用**：抢位走 `PaperResolver#runSlot`（同一本 `active/maxConcurrent` 账），
  提交前走同一个 `SubmissionLimiter`。两处解析同时跑时，在飞篇数之和永远不超过 `parseConcurrency`，
  提交频次之和不超过 `submissionsPerMinute`。
- **命中库内已有结果就直接搬运**（按内容哈希查 `state.documents`/`archive`，Markdown 真的可读才算命中），
  不重新调 MinerU、不占提交额度 —— 仍占一次并发位，免得同时砸盘。
- **进度自己一份**：`runtime/dsh-paper/parse-export.json`（与 `state.json` 无关，删掉不损失任何论文）。
  **成功即删该条**；失败留着、重启后仍能看到并重试。重启语义见 [DECISIONS D42](DECISIONS.md#d42-解析-tab-重启后不自动花钱文献库解析却自动续排)。
- **临时产物**仍在 `runtime/dsh-paper/documents/<哈希>/<任务>/<模型>/`，成功失败都清 ——
  那是解析中途的工作区，不是缓存。

## 配置项

| 键 | 默认 | 语义 |
|---|---|---|
| `settings.translationAuto` | `true` | **打开文献时**自动翻译 |
| `settings.translationScope` | `'pages'` | `all` 整篇 / `body` 只译正文 / `pages` 前 N 页；`TRANSLATION_SCOPES` |
| `settings.translationPages` | `20` | 「前 N 页」的 N，可配 1–500 |
| `settings.translationModel` | `null` | 翻译模型路由：`{ provider, model, reasoningEffort? }`（多出来的键一律 400）；`null` = 跟随宿主默认 agent 模型。设置页的取值来自宿主的模型选择器（D216） |
| `settings.translationProtocol` | `'json'` | 一般线路使用 `json` / `lines` / `plain`。`local-model` 的整篇翻译按单块 `plain` 提交，不覆盖用户原值 |
| `settings.translationLanguage` | `'zh'` | 目标语言；白名单在 `translate-prompts.js` 的 `TRANSLATION_LANGUAGES`（12 种） |
| `settings.translateConcurrency` | `4` | 一般线路并发 1–8，非法值 400。`local-model` 按提供方识别，单篇最多 32 块待处理，引擎跨篇按槽和上下文预算限流。表格保留完整规则；可重试的短拉丁字母正文翻译为中文、未指定上限时首轮按长度预留最少 128 输出 token，截断拒收，重试恢复常规预算 |
| `settings.parseLanguage` | `'ch'` | MinerU 解析语言（中英），设置页用下拉选择 MinerU 支持的语言代码（宿主 Menu，最多同时显示 8 项，溢出可滚动） |
| `settings.parseLanguageChosen` | `false` | 是否在文档语言下拉里手选过；`false` 时界面默认选项按 DSH 当前界面语言映射（zh→ch、en→en 等），首次打开时落盘 |
| `settings.parseOcr` | `false` | 强制 OCR，扫描件或文字层损坏时开启 |
| `settings.parseTimeoutMs` | `15 * 60 * 1000` | 插件侧解析超时，与 SDK 轮询超时同源 |
| `settings.outlineBudgetBytes` | `32 * 1024` | 存盘目录预算，超预算时截断并标注 |
| `settings.contextBudgetBytes` | `96 * 1024` | 单条注入消息字节上限，超出退化 |
| `settings.texSourceEnabled` | `false` | arXiv 源码优先；开启后只对 arXiv 来源生效 |
| `settings.readerMultipleTabs` | `true` | 阅读器多标签 |
| `config.autoTranslateOnParse` | 关（`true` 才开） | 解析完就预翻，而非等「打开文献」 |
| `config.metadataAutoFill` | 开（`false` 关闭） | 新导入论文默认尝试补空书目 |
| `config.mineruCommand` | `uvx` | 解析 / 页面图 / PDF 元数据三条链共用的启动器；**非 `uvx` 一律拒绝** |

⚠️ 新增设置项要同时改三处：默认值、白名单、校验。
已退役的设置键（`summaryCleanup` / `zoteroDataDir`）在 `readState` 时显式剔除，不靠「下次写入自然消失」。
- 文献翻译设置独立于会话与宿主思维链翻译。设置页没有会话 Team；原生 ModelSelect 的投影读取返回空会话值，经选择器提交 provider / model / reasoningEffort，保持本插件的全库模型语义。
- 右栏文件与文件夹选择窗口从当前 Session 的本地 `workingDirectory` 投影打开，未设置时用原始 `cwd`；不使用 `workingDirectoryHost.cwd` 的远程目录。
- 翻译术语表在设置页用单个多行输入框录入：每行 `原词: 指定译法`（中英文冒号均可），最高 4 行、溢出框内滚动，「添加」位于框右下角，输入框与上方状态行留 8px 间距。列表映射用 dsh-search 同款 SVG 右尖括号，不再用文本箭头。设置页不设「范围」分组小标题；「模型选择」与模型选择器同一设置行靠右；「翻译术语表」沿用设置行标题的字号与颜色。MinerU Key 的替换输入框与上方卡片留 8px 间距。

## HTTP 路由

前缀 `/api/dsh-paper`，注册在共享 `/api` 通道上（`connection.fetch.register`，**精确路径匹配**，
动态段必须改成查询串）。所有路由经同源检查与 `repositoryReady`。

| 阶段 | 路由 |
| --- | --- |
| 读（body 解析之前） | `/state` `/job` `/settings` `/mineru-key` `/renderer-status` `/glossary` `/pdf-page` `/reader` `/item` `/usage` `/library` `/parse-list` `/citation-styles` `/export` |
| 解析写 | `/pick` `/pick-folder` `/scan` `/add` `/retry` `/retry-all` `/reparse` |
| 解析 Tab 写 | `/parse-add` `/parse-scan` `/parse-start` `/parse-remove` `/parse-retry` |
| 翻译写 | `/translate` `/translate-batch` `/translate-retry` `/translate-pause` `/translate-resume` `/translate-cancel` `/translate-models` |
| 库写 | `/selection` `/rename` `/metadata` `/metadata-conflict-ask` `/library` `/export` `/mirror` `/delete` `/bibliography-import` `/bibliography-export` `/citation-styles` |
| 阅读器写 | `/open` `/open-pdf` `/gloss` `/marks` `/select-ask` |
| 管理写 | `/settings` `/mineru-key` `/glossary` `/install-dependency` |
| 字节资源（不经 JSON dispatch） | `/analysis-asset` `/page-image` |

`/install-dependency` 只接受 `body.id` 白名单值（Content-Type `application/json`、上限 1 MiB），安装一旦启动不受插件 dispose 中断，插件级 5 分钟超时走进程树终止。

`/marks` 的 `add` 接受两种请求体：单段（`blockId` + `quote` + `prefix`/`suffix`，与加多段支持之前逐字节一致）
与多段（`segments: [{ blockId, quote, prefix, suffix, gloss? }]`）。多段在**同一把论文写锁里**逐段落盘、
共用生成的 `groupId`，响应回 `{ marks, added, groupId }` —— 不拆成 N 次请求，避免「前两条成了、第三条失败」
这种半截状态。`update` / `note` / `remove` 带组内任一条的 `id` 时作用于**整组**（D46）。

⚠️ **`/translate-models` 是 GET，但留在 body 解析之后** —— 与改造前一致，别按「只读路由提前」一刀切。
请求体上限：`/bibliography-import` 16 MiB、`/citation-styles` 4 MiB、其余 1 MiB。
`/library`、`/marks` 各自串行化（`serializeLibrary` / `serializeMarks`）；边注写入没有 HTTP 面，
它由 `Paper_annotate` 走这篇论文的文档写锁（`withDocumentWrite`）。

### 选区即时翻译

`GET /reader` 的 `localGloss` 仅用于调度：本地松开鼠标即发，其他线路或字段缺失时仍防抖 250 ms。`POST /gloss` 由宿主按当前设置选路，不信任客户端指定的模型或上下文。每段仍只回一条完整结果；换选区时作废旧请求，迟到结果不写缓存。

`local-model` 的普通拉丁字母正文译简体中文用精简 `plain` 指令和术语表，保留参考首行至多 160 字符。选区不超过 100 字符且能在原段中定位时，附前后各至多 96 字符的语境。至少 80 字符且句界清楚时，按自然顺序拆为至多 8 份，同时送入引擎，按原序合并并汇总用量。每段使用独立取消信号；任一失败或截断不交付部分结果。表格分隔符、公式标记、换行、其他文字系统及目标语言沿用完整提示；已有译文定位 `align` 不走分句。

### 翻译任务的续跑与认领

- 手动、自动、一键翻译与重试共用 `state.jobs[id].translation`：`scope`（`all`、`body` 或带闭区间
  `pageFrom/pageTo` 的 `pages`）、`targetLanguage`、`incremental`、`translateAll` 与可选 `batchPages`。
  重启只在原范围内增量补译，不重发已有译文；并发、模型及其协议仍读当前设置。
- 未知范围或语言的排队旧任务落为 `failed`，标记 `requiresSelection` 并提示重新选择；打开论文和重试不替它改选全文。
- `queued` 是恢复候选，不表示无人持有。每篇论文从建任务前直至取消或结算都持有独立目录租约；
  跨宿主争用返回 `already-queued`。显式发起新任务取得租约后，在同一次状态写入中把同篇遗留的排队
  记录标成 `retried` 并写入 `replacementJobId`，避免旧任务重启后再次派发。
- **启动复查有上限**：首次认领遇到忙锁，所有候选共用一个定时器，31 秒后只自动复查一次。复查前
  与认领后都核对任务 ID、创建时间、类型、论文 ID 和 `queued` 状态；本宿主已暂停则留到全局继续时再查。
  仍忙时记日志、保留对端任务，不再定时取锁。若对端后来退出，等最后一次心跳过期后点「暂停翻译」
  再点「继续翻译」（不带 `documentId` 的 `POST /translate-resume`），或在自动翻译开启时重新打开该文献。
  两条路径都尝试接回原任务，沿用原范围和语言。插件卸载清除定时器和本地候选。
- 同一租约的认领、心跳、释放、每次派发和最终文件替换共享短仲裁锁，锁内复验身份；等待模型和写译文临时文件不持有仲裁锁。
  只有锁记录确实不存在时才按空锁处理；记录损坏、初次落盘失败均直接报错，续租失败的原始错误通过后续提交检查与释放返回。
  仲裁锁不按超时强拆，只有确认本机的标记不再有效才自动回收。失主不得继续派发或写回，已到达远端但尚未落盘的请求仍可能重复计费。

### `/state` 的轮询契约

`/state` 是侧栏与文献库**共用**的只读端点，客户端每 2 秒（空闲 10 秒）轮询一次。三条与缓存相关的约定：

- **响应按 `sessionId` 定身**：只回该会话关联且未隐藏的论文、该会话的任务，外加全机口径的
  `queue` / `translationQueue` 计数。没有会话维度可变的字段，所以同一个 `sessionId` 的响应
  在状态不变时**逐字节相同**。
- **客户端按响应原文去重**：文本与上一拍相同就不解析、不 `setState`（宿主侧不提供版本号，
  响应里任何一个字段变了文本必然不同）。用户动作之后的手动刷新走 `force`，不吃这条优化。
- **宿主侧读盘有缓存**：`state.json` 与 `tasks.json` 的解析结果按文件签名（`mtime:ctime:size`）
  缓存，本进程写完立刻作废，外部宿主写入由签名试出。缓存对象**深冻结**，调用方只读 ——
  要改状态必须走 `repository.update(mutator)`。

⚠️ 页面不可见时客户端整条停掉轮询，切回来先补一发；这条行为在 `lib/client-parts/04-state-channel.js`，
单测见 `test/state-channel.test.js`。

### `/library` 的查询串

读那一侧（第一行表格里的 `/library`）默认**只回一页**，不再是整库：

| 参数 | 缺省 | 含义 |
| --- | --- | --- |
| `selection` / `status` / `tags` / `query` / `sort` | — | 筛选与排序，SQL 侧完成；`sort` 取上面那五档，缺省用落盘偏好 |
| `limit` | 50 | 一页多少条，夹在 1–100 |
| `offset` | 0 | 从第几条起 |
| `allIds=1` | 关 | **取整个匹配范围的条目**，给批量动作（翻译、补全、注入、批量标签）用 |
| `sessionId` | 空 | 带上时额外回该会话的 `injectedIds` |

响应里除了 `items` / `total` / `library` / 左栏那几个数，还固定带 `sortModes` / `readStatuses` /
`maxCategories` / `viewKeys`：面板的顺序下拉**只认** `sortModes` 这一份清单，宿主漏发就等于少一项，
而且不会有任何报错（见 [PITFALLS 141](PITFALLS.md)）。

`total` 永远是**整个匹配范围**的条数，不是本页条数 —— 客户端据此决定要不要出「加载更多」。
分页之后拿一页去批量动作会**静默少做**，所以批量路径必须显式带 `allIds=1`。
参数无效（`selection` 不是对象、`kind`/`name` 缺失）回 400，不是空列表。

### `/page-image` 的查询串与缓存身份

`GET /page-image?documentId=&page=&width=&paper=&crop=`：PDF 某一页的位图（字节资源，不经 JSON dispatch）。

| 参数 | 缺省 | 含义 |
| --- | --- | --- |
| `documentId` | — | 内容标识；只允许 `[A-Za-z0-9._-]` 且不能是 `.`/`..`，否则 400 |
| `page` | — | 正整数，否则 400 |
| `width` | 1200 | 1–4096 的整数，越界 400 |
| `crop` | 关 | `crop=1` 取裁边那一档 |
| `paper` | 无 | `paper=<纸样>-<light|dark>`；缺省不合成（与接入前逐字节一致） |

`paper` 必须是 `<纸样>-<light|dark>` 两段：纸样只认 `cotton` / `laid` / `linen` / `onionskin` /
`parchment` / `night`，外观只认 `light` / `dark`；形状不对、纸样未知、外观非法都回 400。
服务端把该纸该外观的纸底色（`#rrggbb`，取自 `paperVariant`）透传给 pypdfium2 helper 做乘算合成。

缓存身份：目录按内容标识（`documentId`，未给时取 PDF 的 sha256）分，**纸色不进目录、只进文件名**：
`<页码>@<宽度>-p-<纸样>-<外观>[-crop].webp`。同一页不同纸色 / 裁边是几套像素，各自一套文件，换纸不能命中旧图。

## 存储布局

```text
$DSH_HOME/runtime/dsh-paper/
  library/<documentId>/             # 一篇论文的全部资产（documentId = 该 PDF 的 SHA-256）
    <主名>.pdf                      # 🔴 入库时复制进来的 PDF 本体
    <主名>.md                       # 全文 Markdown（每块前带 <!-- b:id --> 块标记）
    <主名>.outline.md               # 章节目录：首行版本头 + 章节树（块 id 区间，超预算时截断并标注）
    <主名>.content.json             # 🔴 MinerU 原始块数组，原样保存（定位与切块的唯一依据）
    <主名>.translation.json         # 译文块：每块 { zh, sourceHash, model, revision, status }；与块一一对应
    <主名>.reader.json              # 划线与笔记（**用户内容**）；每条锚点 = 块 id + 原话 + 前后文 + 可选 gloss + 可选 groupId
                                    # groupId：一次跨块拖选落成的一组（D46）。组只是标记，不是结构 ——
                                    # 每条仍是完整条目，锚点/定位/高亮只看自己那一条；老文件没有这个字段就是单条
    <主名>.discussion.json          # AI 边注（**用户内容**）；每条 { blockId, quote, question, answer, status }
    <主名>.item.json                # 篇级用户标记（**用户内容**）：starred / pinned / status / tags / added / lastOpened / progress / trashed
                                    # progress = { ratio, block, at }：block 是上次读到哪一段，ratio 以游标所在页为准
    <主名>.dsh-paper.json           # manifest：相对路径、大小/修改时间、目录截断
    pages/<内容标识>/<页码>@<宽度>.webp # 页面图缓存（可重建；宽度分变体，UI 与模型各取一档）
    pages/<内容标识>/<页码>@<宽度>-crop.webp # 裁边档：与整页那份**并存**，切换开关不重渲另一档
    pages/<内容标识>/<页码>@<宽度>-p-<纸样>-<外观>[-crop].webp # 纸色档：纸样与外观拼进文件名，换纸不命中旧图
    pages/<内容标识>/canvas.json    # 裁边画布（可重建）：四边切掉的占比，整篇一份
    <图片相对路径>                   # 从结果 ZIP 恢复的实际引用图
  state.json                        # 活跃论文、任务、会话选择、设置（.state.lock 同行）
  .translation.<论文 ID 的 SHA-256>.lock/owner  # 翻译租约，复用文件锁心跳与过期判定
  <锁目录>.guard/                   # 同级短仲裁目录，非长租约，不按 owner 心跳超时清理
  mineru.json                       # MinerU Key（明文；页面只回显打码值）
  glossary.json                     # 翻译术语表（**全局**）
  library.json                      # 🔴 库级用户数据：集合树与归属、保存搜索、标签颜色、显示偏好（**不可淘汰**）
  usage.json                        # 翻译 token 用量账本（全局）
  archive/<哈希前两位>/<哈希>.json    # 退出热状态的论文只留 { id, pdfPath, artifact } 定位索引
  documents/<哈希>/<jobId>/<模型>/   # 解析 scratch，发布后清理（与 library/ 分层，别混）
                                    # 右栏「解析」Tab 也用这一层，搬完/失败都清
  outlines/<哈希>/                   # 目录正文（不塞进热状态）
  parse-export.json                 # 右栏「解析」Tab 的运行清单（**不是**论文库数据；成功即删条目）
  cache/                            # 文件对话框互操作 DLL 的编译缓存
  index/                            # **可整目录删掉重建**：两份都是投影，不是事实源
    search.sqlite                   # 跨篇检索倒排：版本清单、文档派生量与按词查询的倒排
    search.sqlite-wal / -shm         # SQLite 管理的日志与共享状态（存在时由数据库维护）
    catalog.sqlite                  # 文库目录投影：papers（标题/状态/标签/排序字段，含 year 整数列）、tags（标准化标签）
    catalog.sqlite-wal / -shm        # 同上；源是 .item.json、library.json 与 manifest，重建即恢复
```

**`catalog.sqlite` 投影失效承诺**：本进程经 `writeLibrary` / `writeItem` 的写入通过 `onLibraryWrite` 即时失效；外部或跨进程对 `library.json`、`state.json` 与 `archive/<两位hex>/<id>.json` 冷记录文件的改动（含临时文件 rename 覆盖）由目录与分片 `fs.watch` 监听触发失效。
**不承诺**外部跨进程直接改写 `library/<documentId>/*.item.json` 时实时推送：这类直写只在本进程下一次 `writeLibrary`/`writeItem` 触发失效后、显式调用 `catalog.synchronize({ force: true })` 或 `catalog.invalidate()` 后、或实例重启重建 catalog 后对投影可见。

**`.item.json` 孤儿合并只在启动维护的 L2 文档写锁内执行，不在读路径做**：`GET /library` 与工具读列表只做纯 `readItem`。
合并以现役文件对 `starred` / `pinned` / `status` / `trashed` 为权威，标签取并集（现役在前、孤儿按文件名字典序），
写前对现役与每个孤儿跑严格写前校验（未来 `schemaVersion` 或损坏即整篇跳过且不删孤儿），写入并回读一致后才删除已并入孤儿；
合并后标签超过 20 条时只把前 20 条写入现役，并把源孤儿改名为 `<主名>.item.overflow-<uuid>.bak` 退出 `.item.json` 扫描，
备份原字节保留在盘上供手工恢复，后续维护不再读入以免已删标签复活。

另有几处不在上面这棵树里、但属于同一次删除的范围：页面图缓存 `page-images/pages/<id>/`、
任务清单 `tasks.json`、留痕账本 `trash-log.json`（**刻意保留**）、
`pdf-analysis-downloads/`（`Paper_analysis` 的下载件落地处，`/mirror` 会以 `inside-runtime` 拒绝它）。
完整清点见 [ARCHITECTURE 的永久删除七处](ARCHITECTURE.md#永久删除的七处)。

## 客户端偏好（`localStorage`）

阅读页的视图档位、裁边与排版偏好存在浏览器本地，**全局一份、不按论文分**（D152）。
插件运行数据（`$DSH_HOME/runtime/dsh-paper/`）里没有它们，换机器不会跟着走。

| 键 | 形状 | 语义 |
| --- | --- | --- |
| `dsh-paper:reader-pane` | `{ pane: 'pdf' \| 'src' \| 'zh' \| 'bi' \| 'notes' }` | 主格当前档位 |
| `dsh-paper:reader-pane-peer` | 同上 | 并排时副格档位（D183） |
| `dsh-paper:reader-crop` | `{ crop: boolean }` | 原页是否裁边 |
| `dsh-paper:reader-type` | 见下 | 排版：字号 / 行距 / 字体族，原文与译文各一套（D195） |
| `dsh-paper:reader-scheme` | `{ light, auto, dark }`，每档 `{ paper, sheet }` | 明暗三档各自的纸色开关与纸样（见下） |
| `dsh-paper:reader-scheme-active` | `{ scheme }` | 当前明暗档（见下） |

`dsh-paper:reader-type` 的完整形状：

```jsonc
{
  "src": { "size": 18, "height": 17, "family": "serif" },
  "zh":  { "size": 18, "height": 17, "family": "serif" }
}
```

| 字段 | 区间 | 默认 | 说明 |
| --- | --- | --- | --- |
| `size` | 14–24 | 18 | 像素 |
| `height` | 15–22 | 17 | **十分之一**口径，19 表示 1.9 倍行距 |
| `family` | `serif` / `sans` / `kai` | `serif` | 宋体 / 黑体 / 楷体 |

**读取规则**（三层兜底，缺一层就会在某个环境里炸）：

1. `localStorage` 不存在、值不是 JSON、不是对象 → 整套用默认值；
2. 缺字段或越界 → **逐字段**回落 / 夹回区间，不整块丢弃（读者只写坏一个字段不该把另外两个也重置）；
3. 旧格式 `{ size, height }`（D195 之前只有一套）→ 读成 `zh` 那套，`src` 用默认值。

**写入规则**：每次改动**写全两组**。存储层是整键覆盖，只写改动那一组会把另一组从磁盘抹掉。

`dsh-paper:reader-scheme` 的完整形状（三档各记一份，切档不丢其他档）：

```jsonc
{
  "light": { "paper": true,  "sheet": "cotton" },
  "auto":  { "paper": true,  "sheet": "night" },
  "dark":  { "paper": false, "sheet": "parchment" }
}
```

| 字段 | 取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `paper` | 布尔 | `false` | 这一档是否开纸色；非布尔一律按关 |
| `sheet` | `cotton` / `laid` / `linen` / `onionskin` / `parchment` / `night` | `cotton` | 纸样；不是这六张就夹回首张纸 |

`dsh-paper:reader-scheme-active` 记**当前**明暗档：`{ "scheme": "light" | "auto" | "dark" }`，
没写过或非法值夹回 `auto`（默认跟随宿主明暗）。纸色开着时，`auto` 按宿主实际明暗（`body`/`documentElement` 背景亮度，阈值 140）
解析成 light 或 dark，再取那一档纸的对应变体；探测不到按 light。

读取规则与 `reader-type` 同一套三层兜底：键不存在、值不是 JSON、字段缺失或越界，都逐字段回落 / 夹回默认，
不整块丢弃。写入用 `writePref` 整键覆盖，三档必须一次写全 —— 只写改动那一档会把另外两档从磁盘抹掉。

## 热状态常量

| 常量 | 值 | 语义 |
|---|---|---|
| `MAX_HIDDEN_DOCUMENTS` | 200 | `compact()` 保留的热记录上限 |
| `MAX_TERMINAL_JOBS` | 200 | 终态任务保留数 |
| `BATCH_TRANSLATE_CONCURRENCY` | 4 | 一键翻译的探测并发（读块列表 + 译文两份文件）|
| `MAX_BATCH_CHARS` | — | 翻译排批的字符预算（同时管块数与字数）|
| `MAX_STEM_CHARS` | — | 主名长度上限，超限回 400 |
| 解析并发 | `parseConcurrency` | 宿主级共享池，文献库与解析 Tab 共用 |
| 提交额度 | `submissionsPerMinute` | 向 MinerU 提交的滑动窗口，两处共用 |

## 状态码与错误码

### HTTP

| 码 | 何时 |
|---|---|
| 200 | 正常；`/open` 即使翻译没排上也是 200（原因走 `translation.reason`）|
| 202 | `/translate-batch` / `/translate-retry` 整批已排队 |
| 400 | 参数非法：并发越界或非整数、键入改名洗成空或超 `MAX_STEM_CHARS` |
| 409 | 键入改名撞名；`/scan` 命中高危根时先回 409 让面板改画确认 |
| 415 | 只读路由之外的请求没带 `Content-Type`（所以只读路由必须在 body 解析之前）|
| 501 | 非 win32 调用两个系统窗口（`/pick` / `/pick-folder`）|
| 503 | 渲染器不可用（`/page-image`；`/open` 之外的页面图路径同源降级）|

### 工具错误码（`ok:false` 的 `code`）

| `code` | 含义 |
|---|---|
| `SECTION_REQUIRED` | 显式空字符串或只含空格式标签的章节引用 |
| `SECTION_TEXT_UNAVAILABLE` | 该节无任何内容 |
| `INVALID_ARGUMENTS` | 参数用错动作，或区间无效 / 逆序 / 混用两种地址 |
| `BLOCKS_UNAVAILABLE` | 块列表读不出来，段落级边注写不了（整篇 `head` 仍可用）|
| `DISPLACED_BLOCKS` | `audit` 报的「按阅读顺序属于别的节」的块 |
| `not-found` / `invalid-id` / `no-name` / `no-title` / `manual` / `no-files` | `Paper_library action=rename` 逐项判定，各回各的话并置 `ok:false` |

### 改名 / 旁挂的拒绝原因

`/mirror`: `inside-runtime`、`invalid-source-dir`、`no-markdown`、`no-source-name`、`unchanged`。
加名 / 改名：`manual`（`renamedBy: 'manual'` 挡住自动改名）、`no-title`、`no-files`。
翻译：`auto-off`、`no-llm`、`already-translated`、`already-queued`（三种预期内跳过不渲染成红字）。

## 命令行退出码

| 命令 | 退出 0 的含义 |
|---|---|
| `npm run check` | `lib/*.js` 语法检查通过 + 注册面冒烟通过 + 全量 `node --test` 通过 + `sync-client-parts --check` 源产物同步 |
| `npm run deploy:check` | 副本齐、profile 注册了 `link:` 依赖与全部第三方运行时依赖、bundle 已列、peer 链接不是 `mismatch` |
| `npm run smoke` | 假 ctx 跑通 `apply()`，`/state` 路由、工具注册与设置面三分区都在（`npm run check` 也会跑它） |
| `node --test test/*.test.js` | 全部用例通过 |
