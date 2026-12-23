import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { replaceStateFile } from './storage.js'

/**
 * MinerU 令牌由插件自己保管:明文只写在 `<runtimeRoot>/mineru.json` 里,宿主日志、HTTP 响应
 * 与页面一律只见打码值。此前它读的是 `$DSH_HOME/.env` 的 `MINERU_API_TOKEN`(与官方
 * dsh-mcp-client 的 mineru 行共用一份),那既让插件的配置散在别人的文件里,也没法在插件详情页
 * 录入。
 */
export const MINERU_KEY_SCHEMA_VERSION = 1

/** 令牌长度上限:超过它的一律按坏输入拒绝,而不是写进文件再让下游解析失败。 */
export const MAX_MINERU_KEY_LENGTH = 512

const MASK = '********'

// 同一毫秒内的两次保存(连点两下)会撞出同一个临时文件名:第一个 rename 已经把临时文件搬走,
// 第二个就会以 ENOENT 变成 500。计数器让进程内永远撞不上。
let temporarySequence = 0

/** 插件自己那份令牌文件的位置。`runtimeRoot` 由 index.js 的 `runtimeRoot(config)` 给出。 */
export function mineruKeyPath(runtimeRoot) {
  return join(runtimeRoot, 'mineru.json')
}

/**
 * 读回令牌;任何"读不出来"的情形都当作未配置返回空串,绝不抛错。
 *
 * 令牌文件是用户手边的东西(可能被删、被同步工具写坏、被手工编辑成数组),而调用方是每次
 * 打开插件详情页都会跑的 GET 路由:这里抛错就变成设置页上的 5xx,而不是一句"未配置"。
 */
export async function readMineruKey(file) {
  let value
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    // ENOENT(还没配过)、权限、非法 JSON 走同一条路:未配置。
    return ''
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ''
  return typeof value.key === 'string' ? value.key : ''
}

/**
 * {@link readMineruKey} 的同步版本,给「解析前先看一眼有没有 Key」这条同步判定用。
 *
 * 判定本身是个纯逻辑(`mineruSdkConfig` 收值、不收路径),把它做成 async 会让
 * `describeMineru()` 也跟着变成 Promise —— 一个只读当前状态的访问器返回 Promise,调用方
 * 漏一个 `await` 就会把 `[object Promise]` 送进侧栏。文件只有几十字节,同步读的代价
 * 远小于这条接线的脆弱性。退化规则与异步版逐字相同:读不出来就是未配置。
 */
export function readMineruKeySync(file) {
  let value
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return ''
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ''
  return typeof value.key === 'string' ? value.key : ''
}

/**
 * 打码值:长度 ≥ 12 时保留前 4 位与后 4 位,中间固定 8 个 `*`;更短的一律只给 8 个 `*`。
 *
 * 定长掩码是刻意的——掩码长度不随 Key 长度变化,否则"看到几个星号"本身就成了长度信息。
 * 返回值在任何输入下都不等于完整 Key(最短的 12 位 Key 也只露出 8 位)。
 */
export function maskMineruKey(key) {
  const text = typeof key === 'string' ? key : ''
  if (text === '') return ''
  if (text.length < 12) return MASK
  return `${text.slice(0, 4)}${MASK}${text.slice(-4)}`
}

/**
 * 写入令牌;空串表示清除(仍落盘,写 `{schemaVersion:1,key:''}`,而不是删文件)。
 *
 * 走临时文件 + 原子替换,并复用 storage.js 的 {@link replaceStateFile}:Windows 上覆盖一个
 * 正被读的 `mineru.json` 会被杀软扫描或并发读取短暂挡住(EPERM/EBUSY/EACCES),那边的退避
 * 重试就是为这种抖动准备的。权限 0o600:这是明文凭据,别的用户不该读得到(POSIX 上生效,
 * Windows 上由 ACL 决定)。
 */
export async function writeMineruKey(file, key) {
  const value = { schemaVersion: MINERU_KEY_SCHEMA_VERSION, key: typeof key === 'string' ? key : '' }
  const directory = dirname(file)
  await mkdir(directory, { recursive: true })
  temporarySequence += 1
  const temporary = join(directory, `.mineru.${process.pid}.${Date.now()}.${temporarySequence}.tmp`)
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await replaceStateFile(temporary, file)
  return value
}
