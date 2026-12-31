# 换一台机器安装 dsh-paper

面向**一台干净的 Windows 机器**：装好 DSH Desktop 之后，安装文献库、书目导入导出、CSL 引用排版与 PDF 阅读功能。
已有安装直接看 [升级与同步](#7-升级同步与卸载)；改源码、跑测试见 [AGENTS.md](../AGENTS.md)。

只管理书目、导入 BibTeX / RIS / CSL-JSON 或排版引用时，装好宿主与 npm 依赖即可。
PDF 解析另需 `uvx`、MinerU Key 和网络；无需为书目功能重新解析已有 PDF。

装完之后，插件自己的代码与运行数据是分开的：代码在
`%USERPROFILE%\.dsh\profiles\desktop\local-plugins\dsh-paper`，数据在
`$DSH_HOME\runtime\dsh-paper`（自动创建，不需要预建）。

---

## 1. 依赖清单

### 1.1 宿主与运行时（不能省）

| 项 | 要求 | 不满足会怎样 |
| --- | --- | --- |
| DSH Desktop | 与 `engines.dsh` 区间 `>=0.3.0-rc.1 <=0.9.0-rc.1 \|\| ^0.4.0-rc.1 \|\| ^0.4.1-alpha.1` 相符 | 宿主启动期的兼容门把该行置 `disabled`，**只写 stderr**，界面上表现为「插件在列表里但功能全无」 |
| profile 名 | 默认 `desktop`；不是它就用 `DSH_PLUGIN_TARGET_PROFILE` 指定 | 部署脚本会往错的目录写 |
| Node | 由桌面端自带（本机实测 **24.21.0**），插件声明 `>=22.12.0`，满足书目引擎要求 | ——（不需要另装 Node） |
| pnpm | 由桌面端自带（本机实测 **11.28.5**），**必须用内置那份** | 系统 pnpm 版本不一致会让 pnpm 要求重建整个 `node_modules` |
| PowerShell 7（`pwsh`） | 运行本文的升级同步脚本 | Windows PowerShell 5.1 无法运行该脚本；文件选择对话框仍使用系统自带的 5.1 |
| `node:sqlite` | 宿主 Node 自带；跨篇检索索引用它 | 缺失时**只**让检索退化成逐篇扫描，四个工具与阅读器照常注册 |

内置运行时位置（下文命令用 `$RT`）：

```powershell
$RT = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies"
#   $RT\node\bin\node.exe         v24.21.0
#   $RT\pnpm\bin\pnpm.mjs         11.28.5
```

### 1.2 profile 的 npm 依赖

| 包 | 版本 | 谁在用 | 缺了会怎样 |
| --- | --- | --- | --- |
| `@citation-js/core`、`@citation-js/plugin-bibtex`、`@citation-js/plugin-ris`、`@citation-js/plugin-csl` | `0.9.0`（钉死） | 标准书目导入、导出与 CSL 引用排版 | 书目格式互通与引用排版无法使用 |
| `@xmldom/xmldom` | `0.9.12`（钉死） | CSL 样式 XML 校验 | 插件入口无法加载 |
| `https-proxy-agent` | `9.1.0`（钉死） | 元数据补全走 HTTP(S) 代理 | 只这条链坏：代理配置形同虚设，直连不受影响，**界面不报错** |
| `socks` | `2.8.10`（钉死） | 同上，SOCKS 代理 | 同上 |

它们必须落在 **profile 根的 `dependencies`**（`profiles\desktop\package.json`），不是插件自己的
`node_modules`：副本按 realpath 解析，向上第一站就是 `<profile>\node_modules`。`scripts/sync-deploy.mjs`
按插件 `package.json` 补齐依赖声明，随后还要用内置 pnpm 安装；仅复制插件文件不够。
已有安装可用 [升级同步脚本](#7-升级同步与卸载) 安装依赖并校验实际加载，不用手抄版本。

另有 `@deepseek-ai/schemastery` 一条 peer 声明，`lib/` 里**一处都没有 import 它** ——
新机器上不存在这棵共享树时部署照常成功（脚本只打印跳过），实测副本连 `node_modules` 都没有时全部功能正常。

### 1.3 外部命令行工具

| 工具 | 用途 | 必需性 | 缺了会怎样 |
| --- | --- | --- | --- |
| `uvx` | **三条链共用**：MinerU 解析、PDF 原页与文字层、PDF 元数据预填 | PDF 功能需要；仅管理书目可跳过 | 解析无法运行；页图显示「暂不可用」；PDF 元数据预填不可用。设置页「解析」签的自检卡提供安装命令 |
| `pdftotext` | arXiv 源码优先时按坐标对齐 PDF 文本层 | 仅当 `texSourceEnabled` 开启 | 该篇整篇退回 MinerU（不会出错，只是没走源码） |
| `pdftocairo` | 源码里的矢量图转 PNG | 同上 | 矢量图不渲染，位图照常 |
| Windows PowerShell 5.1 | 文件选择对话框（`System.Windows.Forms` + shell 对话框） | 系统自带 | 只能拖拽/粘贴路径，点「选择文件」无反应 |

`uvx` 拉取的 Python 包（首次运行时由 uv 自己下载并缓存，**不需要预装 Python**）：

| 包 | 谁用 |
| --- | --- |
| `mineru-open-sdk==0.2.5` | MinerU 解析（上传、轮询、取结果 ZIP） |
| `pypdfium2==5.13.0` | 页图渲染、原生文字层与 PDF 元数据预填 |
| `pillow==12.3.0` | 页图编码成 webp |

版本都钉死在代码里，不接受环境变量覆盖；启动器默认 `uvx`，可由插件 config 的 `mineruCommand`
指到 `uvx.exe` 全路径（Windows 上 `uvx` 不在 PATH 时的救生索），**非 uvx 启动器一律拒绝**。

### 1.4 网络端点

| 端点 | 用途 | 必需性 |
| --- | --- | --- |
| MinerU 官方 API（由 SDK 内部决定） | 解析 | 新 PDF 解析需要；仅管理书目或阅读已有解析产物可跳过 |
| PyPI | uvx 首次拉上面三个包 | 首次必须 |
| `arxiv.org` `export.arxiv.org` | 源码 e-print 下载、编号识别、arXiv 元数据 | 源码优先与元数据补全 |
| `api.crossref.org` `doi.org` | DOI 补全书目 | 元数据补全 |
| `aclanthology.org` | ACL 系论文页面 | 元数据补全 |
| 宿主已配置的模型提供商 | 翻译、AI 边注 | 已配好即有；插件不额外要求 Key |

代理支持 HTTP / HTTPS / SOCKS4 / SOCKS5（含 `socks5h` 远程解析），配在插件设置里。

### 1.5 磁盘

没有任何预建目录。首次使用时会自己建 `$DSH_HOME\runtime\dsh-paper\`，其中：

- `library/<documentId>/` 每篇的 PDF 副本、Markdown、块列表、译文、笔记、图片；
- `state.json` / `library.json` / `mineru.json` / `glossary.json` / `usage.json`；
- `page-images/pages/<documentId>/` 原页图及 `text/` 下的原生文字坐标缓存；
- `index/search.sqlite`（可整目录删掉重建）；
- `cache/`（文件对话框互操作 DLL 的编译缓存，删了会重建）；
- `csl/styles/`（用户安装的 CSL 样式；内置样式随插件 `lib/csl/` 分发）。

**用户自己的论文目录默认只读一次**（入库那刻复制进 runtime），只有两个手动动作会往里写。

### 1.6 功能 × 依赖矩阵

| 功能 | 需要 |
| --- | --- |
| 插件加载 | 宿主 + §1.2 的 npm 依赖；下列各行是在此基础上的额外要求 |
| 文献库（扫描、集合、标签、保存搜索、三栏 UI） | 仅宿主 |
| BibTeX / RIS / CSL-JSON 导入导出 | Citation.js；可离线，不自动下载 PDF 或迁移附件 |
| 复制引用、选择期刊样式、安装自定义 CSL | Citation.js + XML 校验库；内置样式无需联网 |
| PDF 入库与解析 | `uvx` + `mineru-open-sdk` + MinerU Key + 网络 |
| 阅读器正文 / 目录 / 块定位 | 解析产物（无新依赖） |
| 阅读器页图 | `uvx` + `pypdfium2` + `pillow` |
| 划线、笔记、AI 边注、进度 | 仅宿主（边注要模型） |
| 翻译 / 译文 | 宿主已配模型；并发与协议在设置页 |
| 跨篇检索 | `node:sqlite`（缺失则退化为扫描） |
| 元数据补全（DOI / arXiv / ACL） | 网络；走代理时需那两个 npm 包 |
| 源码优先（`texSourceEnabled`） | `pdftotext` `pdftocairo` + arXiv 网络；关闭时**完全不影响**既有行为 |
| 导出 HTML / Markdown | 仅宿主 |
| 注入会话上下文、四个 `Paper_*` 工具 | 仅宿主 |
| 文件选择对话框 | Windows PowerShell 5.1 |

---

## 2. 目标机准备（一次性）

1. 装好并**启动过一次** DSH Desktop。首次启动会生成
   `%USERPROFILE%\.dsh\profiles\desktop\`（含 `package.json` 与 `node_modules`）。
2. 使用 PDF 功能时装 `uv`（提供 `uvx`）：

   ```powershell
   winget install --id=astral-sh.uv -e
   # 没有 winget： python -m pip install uv
   uvx --version
   ```

3. （只在要开源码优先时）装 poppler 拿 `pdftotext` / `pdftocairo`：

   ```powershell
   pdftotext -v
   # 没有的话：scoop install poppler，或直接装 TeX Live（自带 poppler 全家桶）
   ```

---

## 3. 安装

### 3.1 取文件

需要的最小集合（`lib/` 是已构建产物，**不需要**在目标机 build）：

```
dsh-paper/
  lib/               # 宿主半、client.js，以及 csl/ 内置样式与语言文件
  scripts/           # 部署脚本与升级同步脚本
  cordis.patch.yml   # 宿主半的激活条目
  package.json
  README.md
  LICENSE
```

`docs/` 与 `test/` 只对开发有用，可以不拷。任选一种取法：

- **整仓库**：`git clone https://github.com/Li-canghai/dsh-paper.git` 本仓库，仓库根即插件目录（在外层 DSH 里也可 `git clone --recurse-submodules` 后在 `Plugins/dsh-paper` 找到它）；
- **只拷这一个目录**：`scripts/` 是自包含的，拷过去就能跑部署脚本；
- **打 tarball**：在本仓库根运行 `npm pack`，目标机解开即是上面那份。

### 3.2 注册到 profile

在插件目录里跑部署脚本（它按 `DSH_HOME` / `DSH_PLUGIN_TARGET_PROFILE` / `DSH_PLUGINS_DIR` 解析目标）：
首次安装先完全退出桌面端，避免 `bundles` 更新时依赖尚未安装。

```powershell
$RT = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies"
& "$RT\node\bin\node.exe" scripts/sync-deploy.mjs
if ($LASTEXITCODE -ne 0) { throw '注册失败，请先修复错误。' }
```

它做四件事：把上面那份 payload 增量拷进 `local-plugins\dsh-paper` → 在 profile `dependencies` 写
`"dsh-paper": "link:./local-plugins/dsh-paper"` 并按插件清单钉上全部第三方运行时依赖 →
把 `dsh-paper` 追加进 `dsh.profile.bundles`（客户端半靠它加载）→ 共享树在就建 peer 链接，不在就跳过。

失败时别继续：退出码非 0 说明 `local-plugins` 或 profile 没解析对，先看它打印的三个路径。

### 3.3 装依赖

```powershell
$RT = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies"
cd "$env:USERPROFILE\.dsh\profiles\desktop"
& "$RT\node\bin\node.exe" "$RT\pnpm\bin\pnpm.mjs" install
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，请先修复错误。' }
```

### 3.4 打开桌面端

确认安装依赖成功后再打开 DSH Desktop。日常代码同步在启用 HMR 时自动热换代；
升级或删除已加载的依赖后，须完全退出并重开桌面端。

### 3.5 装好了没有

```powershell
& "$RT\node\bin\node.exe" scripts/sync-deploy.mjs --check
```

`--check` 打印的字段都在说同一件事：

| 字段 | 期望 |
| --- | --- |
| `exists` / `missing` | `true` / `[]`（payload 齐） |
| `dependency` | `link:./local-plugins/dsh-paper` |
| `bundled` | `true`（否则界面里根本出现不了） |
| `peerLink` | `linked`（链到共享树）/ `absent`（副本里没有这条链）/ `stub`（空壳目录，Node 会跳过）都通过；只有 `mismatch`（链解析不到目标）与 `shadow`（副本里有**可用的**第二份包，会被优先命中）算失败 |
| `unmetDeps` | `[]`（全部第三方依赖的声明版本对得上） |

退出码 0 表示部署文件与注册声明通过检查；`unmetDeps` 只核对清单，不能代替实际加载验证。
安装成功还须检查下面的工具清单与 [验收清单](#5-验收清单)。

界面侧：GUI「插件」页里 `dsh-paper` 一行是启用状态；对话里工具清单有四个
`Paper_analysis` / `Paper_library` / `Paper_read` / `Paper_annotate`。

---

## 4. 首次配置

打开「设置 → 文献库」：三个签按用途分组，「解析」签放 Key、自检与解析设置。

1. **MinerU Key**（使用 PDF 解析时填写）。粘进去保存，页面只回显打码值；明文落在
   `$DSH_HOME\runtime\dsh-paper\mineru.json`，不进日志、不进浏览器 API。
2. **自检卡**：探 `uvx --version` 并区分三种结论 —— 没装（给安装命令）、装了但跑不起来
   （把 `mineruCommand` 指到 `uvx.exe` 全路径）、启动器不是 uvx。三种修法完全不同，别混着试。
3. 解析设置：`parseLanguage` 用下拉选择 MinerU 文档语言（未手选时按 DSH 界面语言取默认值，中文界面为 `ch`、英文界面为 `en`）、`parseOcr`（默认关，扫描件再开）。
4. 翻译设置：目标语言、并发（默认 4，1–8）、输出协议（通用模型 / 逐行 / 纯文本）。
5. 「源码优先」开关默认关闭；打开后只对 arXiv 来源生效，任何一环不成立就整篇退回 MinerU。
6. 文献库工具栏的「引用样式」可选择 APA、GB/T 7714、IEEE、Nature、Vancouver、Harvard，或安装本地 `.csl`。
   默认样式为 GB/T 7714，语言为 `zh-CN`。从 Zotero 搬入书目、批量导出与自定义样式见 [书目与引用](bibliography.md)。

---

## 5. 验收清单

按顺序做，每步都有明确的失败面：

| 做什么 | 期望 |
| --- | --- |
| 「添加论文 → 导入书目文件」选择 `.bib`、`.ris` 或 CSL-JSON，预览后确认 | 文献库出现书目条目；没有 PDF 也可管理元数据 |
| 用「导出书目」分别导出 BibTeX、RIS、CSL-JSON | 下载对应格式的书目文件 |
| 用「引用样式」选择 IEEE 后复制引用 | 引用按所选样式排版；切回其他样式后输出随之变化 |
| 在论文阅读器点「注入」，再关闭该论文标签 | 当前会话取消该篇注入，其他篇目保持原选择；下一轮收到取消消息 |
| 打进一篇 arXiv 论文并解析 | 任务变 `ready`，有章节树、正文、块 id |
| 打开它 | 右栏「原文」显示可选字的 PDF，左侧保持文献库（验证 `uvx` + pypdfium2 + pillow） |
| 在 PDF 上划一句做笔记 | 刷新后高亮与笔记仍在；英文选区译文显示在浮条下，引用直接填入会话输入框 |
| 搜一个正文里的词 | 命中并带块 id（验证 `node:sqlite` 可用） |
| 补全元数据 | 标题/作者/年份填上（验证 crossref/arXiv 与代理） |
| 导出 HTML | 拿到「章节目录 + 正文」的完整文件 |
| 译一段 | 出译文（验证宿主模型） |
| （开了源码优先）解析一篇 | 正文里公式与命令残留消失；失败则整篇仍是 MinerU 结果 |

---

## 6. 出错时先看这里

| 现象 | 所在层 | 修哪 |
| --- | --- | --- |
| 插件页看不到这一行 / 行是停用 | 兼容门或 bundles | 核对宿主版本与 `engines.dsh`；`--check` 看 `bundled` |
| 工具列表里没有 `Paper_*` | 宿主半没 import 成功 | 重启后仍没有就看是否漏了 `pnpm install`；再核对副本 `lib/index.js` 存在 |
| 有工具但没有「文献库」界面 | 客户端半没加载 | `bundles` 里有没有 `dsh-paper`；改完要刷新页面 |
| 「书目引擎加载失败」或缺少 `@citation-js/*`、`@xmldom/xmldom` | npm 依赖 | 用 §7 的完整同步命令安装；依赖须在 profile 根，不能只装在开发目录 |
| 内置 CSL 样式找不到 | 部署文件不完整 | 同步整个 `lib/`，包含 `lib/csl/*.csl` 与语言 XML |
| 「页面图暂不可用」 | `uvx` | 装 uv；或用自检卡的修法二 |
| 解析报 SDK / 令牌错 | MinerU | 设置页重录 Key；确认能访问 MinerU API |
| 解析报「找不到 uvx」但 `uvx --version` 正常 | 宿主 PATH | 把插件 config 的 `mineruCommand` 指到 `uvx.exe` 全路径 |
| 元数据补全静默无效 | 代理依赖 | `--check` 的 `unmetDeps` 是否为空；为空说明包在、看代理配置 |
| 开了源码优先但正文没变化 | poppler | `pdftotext -v` 能否执行；失败是**按篇退回首解析路径**，不会报错 |

---

## 7. 升级、同步与卸载

已注册的 desktop 安装，在源码的 dsh-paper 目录中，用 **PowerShell 7** 运行下面的脚本。它从源码清单读取依赖，备份 profile 的
`package.json` 与 `pnpm-lock.yaml`，用桌面内置 Node / pnpm 安装，然后增量同步并核对代码、CSL 样式与依赖加载。
如果 profile 已钉了不同版本的同名依赖，脚本会停止，需先核对其他插件的要求。

```powershell
pwsh -NoProfile -File .\scripts\sync-metadata-network.ps1
```

依赖已安装且版本一致时，只同步代码与样式：

```powershell
pwsh -NoProfile -File .\scripts\sync-metadata-network.ps1 -SyncOnly
```

脚本默认操作 `%USERPROFILE%\.dsh\profiles\desktop`；自定义 `DSH_HOME` 时，使用
`-ProfileDirectory '<实际的 profiles\desktop 绝对路径>'` 指定目标。脚本要求该 profile 已注册 dsh-paper，首次安装走 §3。
它排除 `node_modules` 等开发目录，robocopy 退出码达到 8 即停止，不预删副本。

同步完成后刷新文献库页面；已启用 HMR 的宿主会自动换代。升级或删除已加载的依赖后须完全退出并重开 DSH，
未启用 HMR 时也需重新打开。书目功能无需重新解析 PDF。

- **卸载**：用 GUI「插件」页的卸载按钮（`dsh plugin` CLI 对 desktop 面明确拒绝）。
  卸载后 `runtime/dsh-paper/` 与 `settings` 里的残留是惰性的，想清干净再手工处理。
- `local-plugins` 里可能留下指向已删目录的链接（pnpm 不摘 `link:` 的 junction），
  移走前逐个核对它的 Target。
