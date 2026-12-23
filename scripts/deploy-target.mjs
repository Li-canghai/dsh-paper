/**
 * 部署目标的解析（纯函数，不碰磁盘）—— 单独一份是为了能测。
 *
 * 🔴 默认 profile 必须是**正在用的那一个**：`web` 面 2026-09 起已停用，仓库只剩 `desktop`
 * （根 AGENTS.md §1）。默认值还写着 `web` 时，不带参数的 `deploy` / `deploy:check` 会去打一个
 * 不存在的目录 —— `--check` 永远退出 1，而真正在跑的副本根本没被检查过（审查 F32）。
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 在用部署面。改这里等于改所有不带参数调用的目标，别照抄旧文档里的 `web`。 */
export const DEFAULT_PROFILE = 'desktop'

/**
 * 部署副本目录名固定为 dsh-paper：独立仓库后本包可在分支名目录的工作树里运行，
 * 用 basename(root) 会把工作树部署成 local-plugins/<分支名> 的第二份插件。
 */
export function deployDirectoryName() {
  return 'dsh-paper'
}

/**
 * 三个路径都由环境变量 + 主目录决定，不读别的东西。
 *
 * - `DSH_HOME`：DSH 数据根（缺省 `~/.dsh`）；
 * - `DSH_PLUGIN_TARGET_PROFILE`：profile 名，缺省见 {@link DEFAULT_PROFILE}；
 * - `DSH_PLUGINS_DIR`：直接给 `<profile>/local-plugins`，绕过上面两个（其它本地插件的老约定）；
 * - `DSH_SHARED_NODE_MODULES`：peer 依赖要链接的共享树（缺省 `profiles/node_modules/@deepseek-ai`）。
 *
 * @param {{env?: Record<string, string | undefined>, home?: string}} [input]
 * @returns {{dshHome: string, profile: string, pluginsDir: string, sharedTree: string}}
 */
export function deployTargets({ env = process.env, home = homedir() } = {}) {
  const root = env.DSH_HOME || join(home, '.dsh')
  const pluginsDir = env.DSH_PLUGINS_DIR
    || join(root, 'profiles', env.DSH_PLUGIN_TARGET_PROFILE || DEFAULT_PROFILE, 'local-plugins')
  return {
    dshHome: root,
    profile: dirname(pluginsDir),
    pluginsDir,
    sharedTree: env.DSH_SHARED_NODE_MODULES || join(root, 'profiles', 'node_modules', '@deepseek-ai'),
  }
}
