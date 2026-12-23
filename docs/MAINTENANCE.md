# 维护规则归档

> 本文保存迁移前的完整插件规则。与个人全局或仓库根规则冲突时，以全局与根规则为准；高频约束已收敛到包根 `AGENTS.md`。

# AGENTS.md — dsh-paper 维护规则

> 本文件给**动手改这个插件的人（或代理）**，随仓库提供、**不进 npm 包**。
> 对外介绍只在 [README](../README.md)；设计细节在 [docs/](docs/) 四件套。
> 规则优先级（高 → 低）：`~\.dsh\AGENTS.md`（个人全局）> 本仓库根 [AGENTS.md](../AGENTS.md) > 本文件 > `docs/`。

## 1. 身份与落盘位置

| 项 | 值 |
| --- | --- |
| 开发目录 | 独立仓库 `Li-canghai/dsh-paper` 根目录（在外层 DSH 中以子模块挂在 `Plugins/dsh-paper`） |
| npm 包名 | `@li-canghai/dsh-paper` |
| 部署副本 | `~\.dsh\profiles\desktop\local-plugins\dsh-paper`（**目录名固定 dsh-paper**，不随工作树目录名变化） |
| profile 依赖键 | 包名；副本路径由 `scripts/deploy-target.mjs` 解析，默认 `desktop` 面 |
| 运行数据 | `$DSH_HOME/runtime/dsh-paper` |

🔴 `lib/index.js` 的 `export const name = 'dsh-paper'` 是 `runtimeRoot()` 的末段，**不要跟着包名改** —— 改了插件会去读一个不存在的新目录，已有的库、设置、索引全部「消失」。

🔴 改代码只改开发目录。部署副本禁止手改：下一次同步会整棵覆盖。

## 2. 命令

| 命令 | 管什么 |
| --- | --- |
| `npm run check` | 三个镜像检查 + 逐文件 `node --check` + 注册面冒烟 + 全量测试（内部用 `node --test`，要能起子进程） |
| `node test/<file>.test.js` | 单条用例。**受限沙箱里只认这种跑法**，见下 |
| `npm run smoke` | 不装宿主也能验「注册了哪些路由与工具」，工具面漂移的报警线 |
| `npm run prepack` | 发布前四道闸门（源产物同步 / 语法 / 全量测试 / 发布边界） |
| `node scripts/sync-deploy.mjs` | 同步部署副本并注册 profile 依赖 |
| `node scripts/sync-deploy.mjs --check` | 只核对，退出 0 才算副本齐、注册完整 |
| `node scripts/release.mjs <版本>` | 过闸门 → 改 version（含 lockfile）→ 提交 → 推 HEAD；不打 tag、不 publish |

🔴 测试**逐文件**跑。`node --test "test/*.test.js"` 在多文件模式下会为每个文件 spawn 子进程并 `mkdtemp`，受限沙箱里直接 `EPERM`，表现是「所有用例都红」——那是运行方式的问题，不是代码坏了。`scripts/prepack.mjs` 已经按逐文件跑，并用 `spawn EPERM` 判据把「环境跑不了」与「代码真坏了」分开。

🔴 `sync-deploy.mjs` 与 robocopy 写 `~\.dsh\profiles\**` 都必须提权到 `danger-full-access`。`workspace-write` 下 Node 报 `EPERM`，robocopy 报 `ERROR 5 (Accessing Destination Directory)` 之后**不退出**、每 30 秒重试一次，只是白耗到超时。

## 3. 客户端（浏览器侧）

手写 `window.__ModuleLoader__` bundle：**无 JSX、无打包**，`require("react")` + `createElement`。

🔴 `lib/client.js` 里 `BEGIN/END CLIENT PARTS` 标记之间是拼接产物，源在 `lib/client-parts/*.js`。改分片 → `node scripts/sync-client-parts.mjs`。只改 `lib/client.js` 会在下次拼接时被覆盖，`--check` 与 `npm run prepack` 都会拦（发出去的包能跑，但装的人改分片会静默失效）。

🔴 `lib/library-model.js` 同样是镜像产物（`node scripts/sync-library-model.mjs`）；宿主侧与浏览器分片的同名实现由 `node scripts/check-mirrored-helpers.mjs --check` 守着，两边不许各写一份「差不多」的实现。

🔴 CSS 是模板字符串：**注释里出现反引号会把字符串截断**。

设置项改动三处一起改：默认值、白名单、校验。**默认值只许存在一处**。

## 4. 部署与生效

- 内容更新（改已有文件、增删文件）→ 同步即生效：桌面宿主自带的 hmr 监听 `local-plugins`，文件落盘后自动 dispose 旧实例并重新 import。
- 客户端改动刷新页面即生效，从来不需要重启。
- 只有「已加载依赖升级/删除」与「宿主自身升版」两档必须重启宿主。
- `sync-deploy.mjs` 的 payload 是 `lib` / `package.json` / `cordis.patch.yml` / `README.md` / `LICENSE` —— `docs/`、`test/`、`scripts/` 与本文件都不进副本。
- 宿主升版后先跑 `dsh-compatibility-check` 静态预检，再按 `engines.dsh` 区间决定是否放宽区间。

## 5. 文档分工

| 文件 | 读者 | 内容 |
| --- | --- | --- |
| `README.md` | 装这个包的人（含 npm 页面） | 只介绍插件：是什么、怎么装、怎么配、能做什么、已知限制 |
| 本文件 | 改代码的人 / 代理 | 命令、落盘位置、分片拼接、部署、发版、别踩的坑 |
| `docs/ARCHITECTURE.md` | 同上 | 代码分层、磁盘身份与写入边界、检索与注入、关键不变量 |
| `docs/SPEC.md` | 同上 | 工具动作表、配置项、HTTP 路由、存储布局、状态码与退出码 |
| `docs/PITFALLS.md` | 同上 | 现象 → 根因 → 规避，含实测数字 |
| `docs/DECISIONS.md` | 同上 | 方向性选择，每条带背景 / 决定 / 后果 / 重审条件 |

🔴 **README 里不许出现 `docs/` 与本文件的名字**：两者都不在 `files` 白名单里，npm 页面上那是死链。对外只留包内真有的东西（`THIRD_PARTY_NOTICES.md`、`LICENSE`）。

🔴 README 的七个小节（概览 / 目录 / 使用 / 实现 / 延伸阅读 / 已知限制 / 开发笔记）被 `dsh-compatibility-check` 的 docs 层机械校验，行数上限 200 —— 加内容前先想清楚该不该下沉到 `docs/` 或本文件。

改宿主接口相关的行为时：先翻 `docs/PITFALLS.md` 看有没有对应的旧坑，改完同步更新 `docs/ARCHITECTURE.md` 的不变量一节。

## 6. 发版

版本号变化即发版，触发条件是 `.github/workflows/dsh-paper-release.yml` 的 `paths` 只匹配 `package.json` —— 改代码、改测试、改文档都不会触发。

- `package.json` 与 `package-lock.json`（顶层与 `packages['']` 各一份）三处 version 必须一起改；用 `release.mjs` 改则自动处理。
- tag 与 publish 全在 CI（OIDC 可信发布，Node 24 / npm ≥ 11.5.1）；本地不打 tag、不 publish。
- 发布前本地预跑 `node scripts/prepack.mjs` 与 `npm pack --dry-run`，确认包内只有 `lib/`、`locale/`、`cordis.patch.yml`、`package.json`、README 与许可声明。

## 7. 别做的事

- 不读凭据（`~\.dsh\.credentials.yaml`、任何 `.env`），也不把 MinerU Key 打进日志、提交或测试夹具。
- 不改 `vendor/`（官方源码镜像）；不顺手改别的插件。
- 不为了让测试变绿去放宽断言；断言要打在被观察的那一层，只测类本身不足以覆盖真实接线。
- 不把「跑不起来」说成「跑过了」：环境限制导致的跳过必须如实上报。
