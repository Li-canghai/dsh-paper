/**
 * dsh-paper 的部署同步：把 payload（lib / package.json / cordis.patch.yml / README / LICENSE）
 * 拷进在用 profile 的 `local-plugins/dsh-paper`，并把本插件注册进 profile manifest。
 *
 * 🔴 **运行本脚本必须提权到 `danger-full-access`**（agent 会话里由工具调用附带，手工运行时
 * 用有写权限的终端）。`~/.dsh/profiles/**` 在 `workspace-write` 档位下不可写：
 * Node 侧 `copyFile` / `writeFile` 报 `EPERM: operation not permitted`。
 * 同一个坑在 robocopy 形态更隐蔽 —— 它报 `ERROR 5 (0x00000005) Accessing Destination
 * Directory` 之后**不退出**，每 30 秒重试一次、永不成功，只会耗到调用方超时
 * （2026-11-17 本机实测，一次超时 120 s 白等）。提权后同一条命令正常落盘。
 *
 * 提权只作用于本次命令，**桌面端不需要为此退出**：宿主继续运行，内容落盘由 hmr 热换代。
 * 只有「已加载依赖升级/删除」与「宿主自身」两档才需要重启（根 AGENTS.md §2a）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync, symlinkSync, readdirSync, statSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { deployDirectoryName, deployTargets } from './deploy-target.mjs'

/**
 * 解析真实路径。
 *
 * 🔴 必须用 `.native`：Windows 上的 junction 是重解析点，JS 版 `realpathSync` 只把它当普通
 * 目录返回**链接自身的路径**（实测：`realpathSync(link)` 原样返回链接路径，`.native` 才给出
 * 目标）。用错了会让「链接已就位」判成「指向别处」—— 第二次 deploy 直接抛错，
 * `--check` 也永远报 peerLink:false（审查 F32 的回归条件正卡在这条上）。
 */
const realpathOf = path => realpathSync.native(path)

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const check = process.argv.includes('--check')
// 目标解析抽在 deploy-target.mjs（默认 **desktop**：web 面 2026-09 起已停用，缺省值还写着它时
// `--check` 永远退出 1，真正在跑的副本根本没被检查过 —— 审查 F32）。
const { pluginsDir, profile, sharedTree } = deployTargets()
const manifestPath = join(profile, 'package.json')
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null
const packageManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const packageName = packageManifest.name
/**
 * 副本目录名：**固定 dsh-paper，不随检出目录名变化**。独立仓库后工作树目录名是分支名，
 * 取 basename(root) 会在 profile 里多出 local-plugins/<分支名> 的第二份依赖。
 *
 * 🔴 两者必须分开：包名改成 scoped 之后（`@li-canghai/dsh-paper`），拿包名当目录名会让副本落到
 * `local-plugins/@li-canghai/dsh-paper` 这种嵌套路径，而既有副本 `local-plugins/dsh-paper`
 * 变成孤儿 —— profile 里还留着指向它的旧键，界面上出现两份同名依赖，或者干脆解析到旧的那份。
 * profile `dependencies` 的**键**用包名，落盘目录固定 dsh-paper。
 */
const directoryName = deployDirectoryName()
/**
 * 插件自己的第三方运行时依赖，按 package.json 读取。
 *
 * 🔴 它们必须落在 **profile 根**的 `dependencies` 里：副本按 realpath 解析，向上第一站就是
 * `<profile>/node_modules`，profile 没钉就再没有别处会装它们。缺了不会报错 —— 只是元数据补全
 * 走代理那一条链静默失效（直连照旧），换机安装时正是这样漏掉的。
 */
const runtimeDeps = packageManifest.dependencies ?? {}
const target = join(pluginsDir, directoryName)
const payload = ['lib', 'package.json', 'cordis.patch.yml', 'README.md', 'LICENSE']
// 宿主 settings 命名空间的 schema 依赖 schemastery;本地插件按 realpath 解析,
// 穿不过 profile 的 node_modules,副本内必须有指向 dsh 共享树的链接
// (与 dsh-win-bash 的 ensure-peer-links 同一做法;junction 在 Windows 无需特权)。
const peerPackage = '@deepseek-ai/schemastery'

function ensurePeerLink(targetRoot) {
  const name = peerPackage.split('/')[1]
  const source = join(sharedTree, name)
  if (!existsSync(source)) {
    // 🔴 不能抛错：这一步跑在「文件已拷、profile 还没注册」之间，抛出去就是半装状态。
    // 新装机上这棵共享树可能整棵不存在，而该 peer 只在 package.json 里声明、`lib/` 里一处都没
    // import —— 实测副本连 node_modules 都没有时插件全部功能正常（旧口径 `--check` 因此长期假阴性）。
    console.log(`sync-deploy: skip peer link, ${peerPackage} absent from shared tree (${source}); no lib/ module imports it`)
    return 'absent'
  }
  const scopeDir = join(targetRoot, 'node_modules', '@deepseek-ai')
  mkdirSync(scopeDir, { recursive: true })
  const destination = join(scopeDir, name)
  // throwIfNoEntry:false 缺失时返回 undefined(不是 null),用真值判断
  if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
    let same = false
    try { same = realpathOf(destination) === realpathOf(source) } catch { same = false }
    if (same) return 'linked'
    throw new Error(`sync-deploy: ${destination} 已存在且不指向 ${source}，请手工处理`)
  }
  symlinkSync(source, destination, 'junction')
  console.log(`sync-deploy: linked ${destination} -> ${source}`)
  return 'linked'
}

if (!manifest) throw new Error(`DSH profile does not exist: ${profile}`)
if (check) {
  const missing = payload.filter(entry => !existsSync(join(target, entry)))
  const dependency = manifest.dependencies?.[packageName]
  const bundled = manifest.dsh?.profile?.bundles?.includes(packageName) === true
  const peerLinkName = peerPackage.split('/')[1]
  const peerLinkDestination = join(target, 'node_modules', '@deepseek-ai', peerLinkName)
  const peerSource = join(sharedTree, peerLinkName)
  /**
   * 副本里那个 peer 位置的形态。判据只问一件事：**会不会改变实际解析结果**。
   *
   * - `absent`：什么都没有（运行照旧 —— 该 peer 只在 package.json 里声明、`lib/` 一处都没 import）；
   * - `linked`：链到共享树；
   * - `mismatch`：是链却解析不到共享树（连向别处或已悬空），必须修；
   * - `stub`：**没有 package.json 的目录**。Node 的解析找不到可加载入口时会跳过它、继续往上找，
   *   所以这种残留不改变行为 —— 历史上从开发目录的 junction 复制出来的空壳就是这个样子；
   * - `shadow`：可用的第二份包。它会被优先命中、可能和宿主那份版本不同，这才是真危险。
   */
  // 🔴 先用 realpath 判「是不是共享树那一份」，不能先看 lstat 的链接位：Windows 的 junction
  // 在 lstat 里 isSymbolicLink() 为 false、isDirectory() 为 true，按链接分支判会把刚建好的
  // 正确链接报成 shadow（本机实测）。
  const peerEntry = lstatSync(peerLinkDestination, { throwIfNoEntry: false })
  const sameRealPath = () => {
    try { return realpathOf(peerLinkDestination) === realpathOf(peerSource) } catch { return false }
  }
  const peerLink = peerEntry === undefined
    ? 'absent'
    : sameRealPath()
      ? 'linked'
      : peerEntry.isDirectory()
        ? (existsSync(join(peerLinkDestination, 'package.json')) ? 'shadow' : 'stub')
        : 'mismatch'
  const unmetDeps = Object.entries(runtimeDeps)
    .filter(([name, version]) => manifest.dependencies?.[name] !== version)
    .map(([name, version]) => `${name}@${version}`)
  // version 只用于肉眼对照「profile 指向的那份副本是哪一版」—— 复制成功不代表运行中的插件已换代。
  const deployedVersion = existsSync(join(target, 'package.json'))
    ? JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version
    : null
  console.log(JSON.stringify({ target, exists: existsSync(target), missing, dependency, bundled, peerLink, unmetDeps, version: deployedVersion }, null, 2))
  process.exit(existsSync(target) && missing.length === 0 && dependency === `link:./local-plugins/${directoryName}` && bundled && peerLink !== 'mismatch' && peerLink !== 'shadow' && unmetDeps.length === 0 ? 0 : 1)
}

// cpSync 只增不删:开发树里移除的文件会残留在部署副本,镜像目录同步后按源清理。
function pruneMirrored(sourceDir, targetDir) {
  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name)
    const targetPath = join(targetDir, entry.name)
    if (!existsSync(sourcePath)) {
      rmSync(targetPath, { recursive: true, force: true })
      console.log(`sync-deploy: pruned stale ${targetPath}`)
      continue
    }
    if (entry.isDirectory() && statSync(sourcePath).isDirectory()) pruneMirrored(sourcePath, targetPath)
  }
}

mkdirSync(target, { recursive: true })
for (const entry of payload) {
  const sourcePath = join(root, entry)
  const targetPath = join(target, entry)
  if (existsSync(sourcePath)) cpSync(sourcePath, targetPath, { recursive: true, force: true })
  if (existsSync(sourcePath) && existsSync(targetPath) && statSync(sourcePath).isDirectory()) pruneMirrored(sourcePath, targetPath)
}
// 不在副本里无条件建 node_modules：真需要链接时 ensurePeerLink 自己递归建目录。
// 空目录本身无害，但「副本里出现 node_modules」正是 AGENTS.md §1 明令避免的形态，
// 而 absent 分支（新机上常见）根本用不到这个目录。
ensurePeerLink(target)
const firstInstall = manifest.dependencies?.[packageName] === undefined
manifest.dependencies ??= {}
/**
 * 旧包名留下的 `link:` 键要**摘掉**，不是留着。
 *
 * 🔴 包里同一个插件只能有一个身份：旧键（`dsh-paper`）指向的还是同一个目录，两份都会解析到
 * 同一份代码，而 `cordis.patch.yml` 的 insert 行 id 是全局唯一的 —— 两层合入即
 * `duplicate loader entry id`，整个 plugin tree 起不来。这不是"冗余但无害"，是启动失败。
 * 只在**键与当前包名不同、且指向本插件目录**时摘，别的插件与 npm 装的那份都不碰。
 */
const droppedNames = []
for (const [name, spec] of Object.entries(manifest.dependencies)) {
  if (name === packageName) continue
  if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
  const pointed = spec.slice('link:'.length).split('\\').join('/')
  if (!pointed.endsWith('/local-plugins/' + directoryName)) continue
  delete manifest.dependencies[name]
  droppedNames.push(name)
  console.log(`sync-deploy: dropped stale profile dependency ${name} -> ${spec} (same directory, new package name ${packageName})`)
}
manifest.dependencies[packageName] = `link:./local-plugins/${directoryName}`
// 插件需要的第三方运行时依赖一并钉到 profile 根：换机时没人会记得手工补这两行
// （缺了不报错、只让代理那条链静默失效，见 runtimeDeps 的注释）。
for (const [name, version] of Object.entries(runtimeDeps)) {
  const current = manifest.dependencies[name]
  if (current !== version) console.log(`sync-deploy: profile dependency ${name}: ${current ?? '(absent)'} -> ${version}`)
  manifest.dependencies[name] = version
}
manifest.dsh ??= {}; manifest.dsh.profile ??= {}; manifest.dsh.profile.bundles ??= []
// 改名前的 bundles 条目同样要换成新包名：留着旧名会让宿主按旧名解析、找不到就静默跳过
// （profile.ts 的 skippedBundles 不报错），表现为"插件在列表里但功能全无"。
// 只摘**刚刚从 dependencies 里摘掉的那些旧名** —— 精确到本插件，不误删别的插件的条目。
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(name => !droppedNames.includes(name))
if (!manifest.dsh.profile.bundles.includes(packageName)) manifest.dsh.profile.bundles.push(packageName)
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`sync-deploy: copied ${packageName} to ${target} and registered the profile at ${profile}`)
// 🔴 复制成功 ≠ 运行中的插件已换代：desktop 宿主靠 hmr 监听 local-plugins，落盘即热换代。
// 只有「已加载依赖升级/删除」与「宿主自身」两档需要重启（见根 AGENTS.md §2a）。
console.log('sync-deploy: 内容改动由 hmr 热换代，不需要重启；升级或删除已加载依赖、或宿主升版后才需要重启宿主。')
// 首次安装和日常同步是两回事：bundles 一写就触发热重组，而这时依赖还没装、解析不到，
// apply 直接失败。所以首装必须先 install、再重启桌面端（见 docs/install.md）。
if (firstInstall) {
  console.log(`sync-deploy: 首次安装请在该 profile 目录跑一次桌面内置 pnpm install，然后完全退出并重开桌面端：${profile}`)
}
