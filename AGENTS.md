# AGENTS.md — dsh-paper 维护规则

> 本文件给在本目录工作的编码代理，随仓库提供，不进 npm 包。
> 规则优先级：个人全局 `AGENTS.md` > 本文件 > `docs/`（外层 DSH 仓库规则仅在同时改动外层时叠加适用）。
> 通用规则不复制；完整历史规则见 [MAINTENANCE.md](docs/MAINTENANCE.md)，冲突以本文件为准。

## 身份与优先级

把 PDF 解析为可检索、可引用、可对照阅读的本地论文语料。

## 目录与归属

| 路径 | 归属 |
| --- | --- |
| `lib/` | 插件入口与运行时源码 |
| `test` | 测试与夹具 |
| `docs/` | 架构、规格、踩坑、决策与维护规则 |

npm 包名为 `@li-canghai/dsh-paper`；副本目录名是 `dsh-paper`。
运行数据放 `$DSH_HOME/runtime/dsh-paper/`；工作区辅助内容放 `.runtime/`，一次性内容放 `.tmp/`。

本仓库是独立 Git 仓库（GitHub `Li-canghai/dsh-paper`），在外层 DSH 仓库中以子模块挂在 `Plugins/dsh-paper`。
做本插件开发时以本仓库根为工作目录使用 `enter_worktree`，工作树建在 `.agents/worktrees/<分支>`（已被 `.gitignore` 忽略）。

## 命令与验证

```bash
pnpm test
```

从最窄检查开始；测试失败先区分环境限制与真实回归，未运行不得声称通过。

## 部署与发版

在本仓库根（含任一工作树）运行 `npm run deploy:check` 核对、`npm run deploy` 同步；副本目录名固定 `dsh-paper`，禁止手改部署副本。
同一时刻只有一个 `local-plugins/dsh-paper` 活跃副本，多个工作树并行时只部署当前要验证的那个工作树。
发版沿用本包既有脚本与 CI；发布前确认 AGENTS 不在包内。

## 文档分工

| 文件 | 读者与内容 |
| --- | --- |
| `README.md` | 安装、配置、能力与限制；只对外，不提 `docs/` 与 `AGENTS.md` |
| `AGENTS.md` | 代理入口：命令、归属、红线与高频坑 |
| `docs/ARCHITECTURE.md` | 架构与不变量 |
| `docs/SPEC.md` | 工具、配置、路由与存储契约 |
| `docs/PITFALLS.md` | 现象、根因与规避 |
| `docs/DECISIONS.md` | 方向性选择与重审条件 |
| `docs/HANDOFF.md` | 当前实现与验证依据；代码变化时同步更新 |

## 红线

- 只改开发目录，不手改部署副本，不丢弃用户改动。
- 不读取或输出凭据；不把密钥、令牌、私钥写进日志、文档或提交。
- 不递归删除；临时内容按全局规则移入工作区 `.tmp/` 后清理。
- 镜像产物必须从源片段重新生成；测试逐文件运行，发布前过 `prepack`，完整规则见 `docs/MAINTENANCE.md`。

## 已知坑

- 1. 状态对象的引用被当成判据；具体根因与规避见 [PITFALLS.md](docs/PITFALLS.md)。
- 2. 冷记录的元数据全在 manifest 上，先写 manifest 后读旧记录会自己抹掉数据；具体根因与规避见 [PITFALLS.md](docs/PITFALLS.md)。
- 3. 改名后按旧主名去取记录，只能拿到定位壳；具体根因与规避见 [PITFALLS.md](docs/PITFALLS.md)。
- 4. 改名失败只把文件搬回去，论文就消失了；具体根因与规避见 [PITFALLS.md](docs/PITFALLS.md)。
