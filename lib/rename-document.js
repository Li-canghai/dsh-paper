/**
 * 把一篇论文的**全部资产**按新主名改名（D156）。
 *
 * 🔴 **为什么这不是「改一个文件名」**：本插件里 `pdfName` 同时是 9 个资产的主名
 * （见 store-paths.js），所以改名 = 9 个文件搬家 **加** 三处记录同步
 * （state.json 的文档记录、manifest 的 `pdfNameAtParse`、冷归档记录）。
 * 少同步任何一处，下次读盘就会把名字"读回"旧值（portable.js 的 readDocumentManifest
 * 会用 manifest 里的 `pdfNameAtParse` **覆盖**记录上的 pdfName）。
 *
 * 🔴 **只动 runtime 里的资产**（D127/D128）：入库那一刻 PDF 已复制进 runtime，
 * 用户论文目录一个字节都不动。
 *
 * 🔴 **热记录与冷归档记录都能改**（见 {@link recordOf}）：文献库里列得出的论文不都躺在
 * `state.documents` 里 —— `compact()` 会把长期没用的挪进 `archive/`。冷记录没有 state 里
 * 的文档条目可提交，所以那条路只写 manifest 与冷记录（外加任务记录的路径同步）。
 */
import { randomUUID } from 'node:crypto'
import { access, link, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildStem, cleanRenameMetadata, disambiguateStem, isSameStem, MAX_STEM_CHARS, sanitizeStemInput, splitAuthors } from './rename.js'
import { storePathsOf } from './store-paths.js'
import { documentPaths, hydrateDocument } from './portable.js'
import { replaceStateFile } from './storage.js'

/** 主名派生出来的资产扩展名（与 storePathsOf 的成员一一对应）。 */
const STEM_SUFFIXES = ['.pdf', '.md', '.outline.md', '.content.json', '.dsh-paper.json', '.translation.json', '.reader.json', '.discussion.json', '.item.json']

/**
 * 把一次改名**写进文档记录**（纯函数，不改文件系统）。
 *
 * 抽出来是为了让"哪些字段必须跟着主名走"只有一份：文档记录上任何从主名派生的字段
 * 漏改一个，就有某个读取方会指向已不存在的旧文件。
 *
 * @param {object} record state.documents 里的记录
 * @param {{nextName: string, nextPdfPath: string, toStem: string, force: boolean, metadata?: object, typedTitle?: string}} patch
 */
function applyRenameToDocument(record, { nextName, nextPdfPath, toStem, force, metadata, typedTitle }) {
  record.pdfName = nextName
  record.pdfPath = nextPdfPath
  /**
   * 🔴 **键入的名字要用作显示名**（D181）。文献库列表与详情栏显示的是 `title` 而不是 `pdfName`
   * （见 index.js 的 libraryItems），只改文件名不改 title 的话，用户点了确认、盘上也改了，
   * 界面上却一个字都不动 —— 实测就是这条被当成"重命名失败"。
   *
   * 只覆盖 **typed** 这一路：自动改名（D156）改的是文件名，标题仍应以期刊/arXiv 登记的那份为准，
   * 拿"作者 - 年份 - 标题"去覆盖 title 会把引用元数据一起弄脏。
   * 空的键入值不会走到这里（上层已按 invalid-name 拒绝）。
   */
  if (typeof typedTitle === 'string' && typedTitle !== '') record.title = typedTitle
  // 🔴 顺手把**这次用到的元数据**落进记录。改名的三级回退（目录 → PDF → 正文标题）
  // 是唯一读过这些字段的地方，读到了却不留，下次还得重新 spawn 一次 uvx 去读 PDF，
  // 而且冷归档时记录里的 title 会丢（sidecar 的 writeArchivedRecord 只留
  // {id, pdfPath, artifact}，title 只能靠 manifest 活下来）。
  // 空值**不覆盖**已有值：某一级没拿到作者，不该把记录里原有的作者抹掉。
  const merged = cleanRenameMetadata(metadata)
  if (merged.title !== undefined) record.title = merged.title
  if (merged.authors !== undefined) record.authors = merged.authors
  if (merged.year !== undefined) record.year = merged.year
  // 🔴 artifact 存的是**相对** pdfPath 所在目录的路径（D127），目录没变，只换主名。
  // 少改任何一项，readerPathOf / translationPathOf 那些从 markdownPath 派生路径的函数
  // 都会指向已经不存在的旧文件。
  if (record.artifact?.kind === 'sidecar') {
    record.artifact.markdownPath = toStem + '.md'
    record.artifact.outlinePath = toStem + '.outline.md'
    record.artifact.manifestPath = toStem + '.dsh-paper.json'
    if (typeof record.artifact.contentPath === 'string' && record.artifact.contentPath !== '') {
      record.artifact.contentPath = toStem + '.content.json'
    }
  }
  record.renamedBy = force ? 'manual' : 'auto'
  record.renamedAt = new Date().toISOString()
}

/** 文档 id 的形状：冷归档的路径按 64 位十六进制拼，别的形状根本没有冷记录可找。 */
const DOCUMENT_ID_SHAPE = /^[a-f0-9]{64}$/

/**
 * 把一个文件的**原始字节**快照下来。`undefined` 表示原本没有这个文件。
 *
 * 🔴 快照必须是字节级的，不能"记住记录对象、失败时再重写一遍"：重写走的是**合并**语义
 * （`writePortableManifest` 会把本次新增的 `title` / `renamedBy` / `renamedAt` 合进旧 metadata），
 * 于是"回滚"之后旧的留下来了、新的也留下来了 —— 实测复现：改名报失败，manifest 里却多了
 * 一个 `renamedBy: 'manual'` 和新的时间戳，下一次解析的自动改名因此被当成"用户手动改过"。
 */
async function snapshotBytes(path) {
  try {
    return await readFile(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** 把快照原样写回（`undefined` = 原本没有 → 删掉，不留一个空壳文件）。 */
async function restoreBytes(path, bytes) {
  if (bytes === undefined) {
    await rm(path, { force: true })
    return
  }
  const temporary = join(dirname(path), `.restore.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await replaceStateFile(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 改名会动两处**记录**，失败时都要能原样退回：
 *   - manifest（`<主名>.dsh-paper.json`）—— 它随主名搬家，所以快照必须取**搬之前**那份；
 *   - 冷归档记录（`archive/<id>.json`）—— 路径固定，冷归档论文唯一的定位入口。
 *
 * @returns {Promise<{manifest?: {path: string, bytes?: Buffer}, archive?: {path: string, bytes?: Buffer}}>}
 *   缺某个键 = 这一处没有可恢复的对象（非 sidecar、或 id 不是哈希形状）。
 */
async function snapshotRecords(repository, document) {
  const snapshot = {}
  // 🔴 这里**不许吞异常**。读不出来就意味着"失败时退不回原样"，而改名一旦开始就会覆盖
  // manifest 与冷记录 —— 此时唯一诚实的做法是**这次不改名**（见调用点的说明）。
  // 只有两种情况是正常的、不需要快照：非 sidecar 记录（没有 manifest 可写）、
  // 以及 id 不是哈希形状（根本没有冷归档文件）。
  const manifestPath = documentPaths(document).manifestPath
  if (typeof manifestPath === 'string' && manifestPath !== '') {
    snapshot.manifest = { path: manifestPath, bytes: await snapshotBytes(manifestPath) }
  }
  if (DOCUMENT_ID_SHAPE.test(document.id)) {
    const archivePath = repository.archivePath(document.id)
    snapshot.archive = { path: archivePath, bytes: await snapshotBytes(archivePath) }
  }
  return snapshot
}

/** @returns {Promise<Error[]>} 没能恢复的项（调用方并进抛出的错误，不静默吞掉）。 */
async function restoreRecords(snapshot) {
  const failures = []
  for (const target of [snapshot?.manifest, snapshot?.archive]) {
    if (!target) continue
    try { await restoreBytes(target.path, target.bytes) } catch (error) { failures.push(error) }
  }
  return failures
}

/** 恢复失败时的附言：一句"没复原"，比把失败藏起来强。 */
function restoreDetail(failures) {
  if (failures.length === 0) return ''
  return '（另有 ' + failures.length + ' 项记录未能恢复：' + failures.map(item => String(item?.message ?? item)).join('；') + '）'
}

/**
 * 文件没搬回去时的附言。
 *
 * 这条与 {@link restoreDetail} 是两件事：记录恢复失败是「状态与磁盘不一致」，
 * 文件搬回失败是**磁盘上留着两套主名**（新旧各一份）。用户需要知道残局在哪，
 * 所以把没搬回的那几个路径直接写出来。
 */
function fileDetail(failures) {
  if (!Array.isArray(failures) || failures.length === 0) return ''
  return '（另有 ' + failures.length + ' 个文件未能搬回旧名，磁盘上可能两套主名并存：' + failures.map(item => String(item?.path ?? '') + '：' + String(item?.error ?? '')).join('；') + '）'
}

/**
 * 按 id 取一条记录：**热表优先，冷归档兜底**。
 *
 * 🔴 必须兜冷归档：`compact()` 会把长期没用的论文挪进 `archive/`，而文献库视图仍然列得出
 * 它们（`archivedDocuments()` 会把冷记录拼回列表）。只查热表的话，对这样一篇改名会返回
 * `not-found`，调用方顺势把它当成「文件名本来就对」—— 用户看到「已更新显示名」，盘上一个
 * 字节都没变。冷记录里的标题等元数据在 manifest 上，`archivedDocument` 已经合回来了。
 *
 * @returns {Promise<{raw: object|undefined, cold: boolean}>} `cold` 表示记录来自冷归档 ——
 *   于是没有「提交 state 里的文档记录」这一步可做，只写 manifest 与冷记录。
 */
async function recordOf(repository, state, id) {
  const hot = state.documents?.[id]
  if (hot !== undefined) return { raw: hot, cold: false }
  if (!DOCUMENT_ID_SHAPE.test(id)) return { raw: undefined, cold: true }
  return { raw: await repository.archivedDocument(id), cold: true }
}

/** 文件存在吗（只判存在，不读内容）。 */
async function exists(path) {
  try { await access(path); return true } catch { return false }
}

/**
 * 列出「旧主名 → 新主名」需要搬的文件对，只包含**真实存在**的那些。
 *
 * 存在的才搬：一篇论文可能没有译文、没有划线、没有块列表 —— 给不存在的文件凑一条
 * 搬移计划只会让搬迁在第一个 ENOENT 上失败。
 *
 * @param {string} dir 论文目录
 * @param {string} fromStem 当前主名
 * @param {string} toStem 目标主名
 */
async function movePlan(dir, fromStem, toStem) {
  const pairs = []
  for (const suffix of STEM_SUFFIXES) {
    const from = join(dir, fromStem + suffix)
    const to = join(dir, toStem + suffix)
    if (from === to) continue
    if (await exists(from)) pairs.push({ from, to })
  }
  return pairs
}

const sameInode = (a, b) => a.ino === b.ino && a.dev === b.dev

/**
 * 原子不覆盖搬移普通文件（硬链接 + unlink）。
 * - link 对已有目标由内核原子返回 EEXIST，绝不覆盖任何竞争者内容，也不产生零字节占位；
 * - EEXIST 且 to 与 from 为同一 ino+dev（上次崩在 link 后 unlink 前）时幂等补 unlink(from)；
 * - unlink(from) 失败仅在 to 仍与 from 同 inode 时删 to 回滚，保留原始错误，不误删外部换入文件；
 * - 不支持硬链接（ENOTSUP/EOPNOTSUPP/EPERM/EACCES）原样抛错，绝不回退覆盖式 rename。
 * 测试注入 hook：beforeLink 在 link 前调用；afterLink 在 link 成功后、unlink 前调用（抛错可模拟该窗口崩溃）；
 * linkImpl/unlinkImpl 用于单测模拟权限或 unlink 失败。
 */
export async function moveFileNoClobber(from, to, { beforeLink = async () => {}, afterLink = async () => {}, linkImpl = link, unlinkImpl = unlink } = {}) {
  try {
    await beforeLink(from, to)
    await linkImpl(from, to)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        const [sFrom, sTo] = await Promise.all([stat(from, { bigint: true }), stat(to, { bigint: true })])
        if (sameInode(sFrom, sTo)) {
          await unlinkImpl(from)
          return { moved: true, resumed: true }
        }
      } catch (resumeError) {
        if (resumeError && resumeError !== error && resumeError.code !== 'ENOENT') throw resumeError
      }
    }
    throw error
  }
  await afterLink(from, to)
  try {
    await unlinkImpl(from)
  } catch (error) {
    let rollbackError = null
    try {
      const [sFrom, sTo] = await Promise.all([stat(from, { bigint: true }), stat(to, { bigint: true })])
      if (sameInode(sFrom, sTo)) {
        try { await unlinkImpl(to) } catch (e) { rollbackError = e }
      }
    } catch (statError) {
      if (statError?.code !== 'ENOENT') rollbackError = statError
    }
    if (rollbackError !== null) {
      throw new AggregateError([error, rollbackError], '摘除源硬链接失败且目标回滚删除失败：' + String(error?.message ?? error))
    }
    throw error
  }
  return { moved: true, resumed: false }
}

/** 目标主名 9 个后缀是否已有任何一个被占用。 */
async function stemOccupied(dir, targetStem) {
  for (const suffix of STEM_SUFFIXES) {
    if (await exists(join(dir, targetStem + suffix))) return true
  }
  return false
}
/**
 * 执行改名。顺序刻意是三段，每一段都为下一段兜底：
 *
 *   1. **搬文件**（9 个资产）—— 失败就把已搬的搬回去，此时记录还没动，完全复原；
 *   2. **写 manifest 与冷归档** —— 失败同样只回滚文件，state 仍是旧名；
 *   3. **原子提交 state**（文档记录 + 该篇的全部任务记录）—— 这是唯一一次"对外可见"的改名。
 *
 * 🔴 第 2 步必须在第 3 步**之前**：反过来会造出「state 已是新名、盘上还是旧名」的双真相
 * （归档写失败时 catch 只回滚文件，不回滚已提交的 state）—— 实测复现过，现在有回归用例钉住。
 *
 * @param {{repository: object, documentId: string, metadata?: object, stem?: string, logger?: object, force?: boolean}} deps
 *   `stem` 是**用户直接键入**的主名（D181）：给了它就跳过 `buildStem`，其余流程（搬家、回滚、
 *   manifest/归档、任务记录同步）原样复用。不给则维持「按元数据算名字」。
 * @returns {Promise<{renamed: boolean, from: string, to: string, reason: string}>}
 *   `reason` 取值：`ok` / `manual` / `no-title` / `same` / `no-files` / `not-found` / `invalid-id` /
 *   `no-name`，以及键入路径专属的 `invalid-name` / `name-too-long` / `occupied`。
 */
export async function renameDocument({ repository, documentId, metadata, stem: requestedStem, logger, force = false, beforeLink, afterLink }) {
  const id = typeof documentId === 'string' ? documentId : ''
  if (id === '') return { renamed: false, from: '', to: '', reason: 'invalid-id' }
  return repository.withDocumentWrite(id, () => renameDocumentLocked({ repository, id, metadata, requestedStem, logger, force, beforeLink, afterLink }))
}

async function renameDocumentLocked({ repository, id, metadata, requestedStem, logger, force, beforeLink, afterLink }) {
  const state = await repository.snapshot()
  const { raw, cold } = await recordOf(repository, state, id)
  if (!raw) return { renamed: false, from: '', to: '', reason: 'not-found' }
  const document = hydrateDocument(raw)
  const currentName = typeof document.pdfName === 'string' ? document.pdfName : ''
  if (currentName === '') return { renamed: false, from: '', to: '', reason: 'no-name' }
  /**
   * 两处**记录**的原始字节（manifest + 冷记录），失败时按它原样写回。
   *
   * 🔴 必须在任何一个字节落盘之前取：manifest 会随主名一起搬家，搬完就再也读不到旧那份；
   * 而恢复必须是字节级的 —— 按记录对象重写走的是合并语义，删不掉本次新增的字段
   * （`title` / `renamedBy` / `renamedAt` 会残留，下一次自动改名因此被当成「用户手动改过」）。
   */
  let before
  try {
    before = await snapshotRecords(repository, document)
  } catch (error) {
    // 🔴 读不出快照就**终止改名**，不能"带着半份快照继续"。
    // 拿不到快照 = 失败时退不回原样，而改名一旦开始就要覆盖 manifest 与冷记录 —— 到那时
    // 失败留下的就是「文件退回旧名、冷记录指向新名」这种收不了场的状态，而且回执里也没法
    // 交代（恢复阶段根本不知道该恢复成什么）。宁可这次不改，也不做一件失败后还原不了的事。
    // 正常的"原本就没有这个文件"由 snapshotBytes 折成 undefined，不会走到这里。
    throw new Error('改名前的记录快照读取失败，已取消改名（本次未改动任何文件与记录）：' + String(error?.message ?? error), { cause: error })
  }

  /**
   * 两条入口在这里**第一次分叉**，而不是在调用方各写一遍：
   *   - 用户键入（D181）：名字由人定，粘性不适用（这本身就是手动动作），也不静默加后缀；
   *   - 元数据（D156）：沿用 Zotero 的粘性（手动改过就不再自动覆盖）与撞名兜底。
   */
  const typed = typeof requestedStem === 'string'
  let stem
  if (typed) {
    const cleaned = sanitizeStemInput(requestedStem)
    if (!cleaned.ok) {
      return {
        renamed: false,
        from: currentName,
        to: currentName,
        reason: cleaned.reason === 'too-long' ? 'name-too-long' : 'invalid-name',
      }
    }
    stem = cleaned.stem
  } else {
    // 粘性（抄 Zotero）：用户手动改过名的，自动改名不再覆盖。
    if (document.renamedBy === 'manual' && !force) return { renamed: false, from: currentName, to: currentName, reason: 'manual' }
    stem = buildStem(metadata)
    if (stem === '') return { renamed: false, from: currentName, to: currentName, reason: 'no-title' }
  }
  if (isSameStem(currentName, stem)) {
    /**
     * 🔴 文件已经叫这个名字，**不代表这次点什么都没发生**（D181 实测）：
     * 用户键入的名字可能正好等于现有文件名，但界面显示的是 title —— 那篇的 title 仍是
     * 解析时算错的 `Broader Impacts`。这时文件名不该动，可**显示名必须改过来**，
     * 否则用户点了确认，界面上一个字都不变，看起来像失败。
     *
     * 只有键入路径才落 title：自动改名的"同名"是真的无事可做。
     */
    if (typed && document.title !== stem) {
      // 与搬家那条路同一个顺序：**先写 manifest，最后才提交 state** —— 归档写失败时
      // state 还没动，不会留下"记录说改了、盘上没改"的双真相。
      // 🔴 反过来也必须成立：state 写失败时，manifest 与冷记录要按**改名之前**的字节原样退回。
      // 只回滚前两者、不管后一步会留下「manifest 说改了、热记录还是旧标题」的半边状态 ——
      // 界面上看是失败，文件里却已经改了，下一次读取就按新标题走（实测复现）。
      const nextRecord = structuredClone(raw)
      nextRecord.title = stem
      nextRecord.renamedBy = 'manual'
      nextRecord.renamedAt = new Date().toISOString()
      try {
        await repository.writeArchivedDocument(hydrateDocument(nextRecord))
        if (!cold) {
          await repository.update(state => {
            const record = state.documents[id]
            if (!record) throw new Error('论文已从当前状态移除')
            record.title = stem
            record.renamedBy = 'manual'
            record.renamedAt = new Date().toISOString()
            return null
          })
        }
      } catch (error) {
        const restored = await restoreRecords(before)
        throw new Error('论文显示名未能更新：' + String(error?.message ?? error) + restoreDetail(restored), { cause: error })
      }
      return { renamed: false, from: currentName, to: currentName, reason: 'same', titleUpdated: true }
    }
    return { renamed: false, from: currentName, to: currentName, reason: 'same' }
  }
  const paths = storePathsOf(repository.root, { id, pdfName: currentName })
  const dir = paths.dir
  const fromStem = paths.pdf.slice(dir.length + 1).replace(/\.pdf$/i, '')
  let toStem = stem
  // 目标主名已被占用（同目录里已有这个主名的文件）——
  // 自动改名加短哈希兜底；用户键入则**拒绝**：磁盘上的名字必须与打进去的一致（D181）。
  if (await stemOccupied(dir, toStem)) {
    if (typed) return { renamed: false, from: currentName, to: currentName, reason: 'occupied' }
    const base = disambiguateStem(stem, id)
    toStem = base
    let seq = 2
    while (await stemOccupied(dir, toStem) && seq < 1000) {
      const tag = '-' + seq
      toStem = base.slice(0, Math.max(1, MAX_STEM_CHARS - tag.length)) + tag
      seq += 1
    }
  }
  const pairs = await movePlan(dir, fromStem, toStem)
  if (pairs.length === 0) return { renamed: false, from: currentName, to: currentName, reason: 'no-files' }
  const moved = []
  const rollbackFiles = async () => {
    const failures = []
    for (const pair of [...moved].reverse()) {
      try { await moveFileNoClobber(pair.to, pair.from) } catch (error) { failures.push({ path: pair.to, error: String(error?.message ?? error) }) }
    }
    return failures
  }
  const moveHooks = typeof beforeLink === 'function' || typeof afterLink === 'function' ? { ...(typeof beforeLink === 'function' ? { beforeLink } : {}), ...(typeof afterLink === 'function' ? { afterLink } : {}) } : {}
  for (const pair of pairs) {
    try {
      await moveFileNoClobber(pair.from, pair.to, moveHooks)
      moved.push(pair)
    } catch (error) {
      // 搬到一半失败（含 EEXIST 竞争落盘与 EPERM/ENOTSUP 不支持硬链接）：把已搬的用不覆盖原语搬回。
      const fileFailures = await rollbackFiles()
      if (error?.code === 'EEXIST') {
        if (fileFailures.length > 0) logger?.warn?.('dsh-paper rename 目标竞争回滚部分失败：' + fileDetail(fileFailures))
        if (typed) return { renamed: false, from: currentName, to: currentName, reason: 'occupied' }
        throw new Error('自动改名目标被并发创建（occupied），已回滚未改名：' + String(error?.message ?? error) + fileDetail(fileFailures), { cause: error })
      }
      if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EACCES'].includes(error?.code)) {
        throw new Error('当前文件系统或权限不支持原子不覆盖硬链接搬移，已回滚未改名（' + error.code + '）：' + String(error?.message ?? error) + fileDetail(fileFailures), { cause: error })
      }
      throw new Error('论文改名失败：' + String(error?.message ?? error) + fileDetail(fileFailures), { cause: error })
    }
  }
  const nextName = toStem + '.pdf'
  const nextPdfPath = join(dir, nextName)

  /**
   * 把这次改名造成的**文件搬移**全部撤销，回到调用前的形状。
   *
   * 🔴 顺序与"先写记录后搬文件"直接相关：只要记录还没落盘，磁盘就该退回旧名，
   * 这样任何一步失败都不会留下「状态说新名、盘上是旧名」的双真相。
   */
  // rollbackFiles 已在初次搬家循环前定义（与初次失败回滚共用同一份不覆盖回滚逻辑）。


  // 🔴 **先写 manifest 与冷归档，最后才提交 state**。
  //
  // 反过来（先提交 state 再写归档）会造出一个我实测踩到过的错位：writeArchivedDocument 要读
  // markdown 与 outline，读不到就抛；此时 state 已经是新名、盘上却还是旧名，而 catch 里的
  // 回滚只搬文件、**不回滚已经提交的 state** —— 于是状态与磁盘永久不一致。
  // 先写归档就没有这个窗口：它失败时 state 还没动，回滚文件即可完全复原。
  //
  // 这也是 writeArchivedDocument 的既有语义：它只读 **applyRenameToDocument 之后**的记录，
  // 所以必须先算出新记录。
  // 归一一次，两处写入共用（manifest 预写与 state 提交必须是同一份值）。
  const persisted = cleanRenameMetadata(metadata)
  try {
    const snapshot = await repository.snapshot()
    // 冷记录同样要在这里重新取一次：两次读之间可能刚被 compact 挪进 archive/。
    // 🔴 这里只用它做**存在性**判断，造新记录用的是上面那份（搬文件之前读到的）。
    const current = (await recordOf(repository, snapshot, id)).raw
    if (!current) throw new Error('论文已从当前状态移除')
    // 🔴 造"改名后"的记录必须用**搬文件之前**读到的那份完整记录。
    // 主名一改，manifest 已经被 movePlan 搬到新主名下，这时再按旧主名去读它必然读不到 ——
    // `archivedDocument` 于是只回 { id, pdfPath, artifact } 这个定位壳，标题/作者/源目录全没了。
    // 用这份壳去写 manifest 时，`writePortableManifest` 会把「记录上没有 sourceDir」读成
    // 「这一次要显式清空它」，于是 sourceDir / sourcePdfPath 被删除（实测复现：改名成功、关联消失）。
    // 造一份"改名后"的记录视图用于写 manifest / 冷归档（不落 state）。
    const nextRecord = structuredClone(raw)
    // 键入改名同样算「手动」：它必须置上粘性标记，否则下一次解析的自动改名会把用户打的名字覆盖掉。
    applyRenameToDocument(nextRecord, { nextName, nextPdfPath, toStem, force: force || typed, metadata: persisted, typedTitle: typed ? toStem : undefined })
    await repository.writeArchivedDocument(hydrateDocument(nextRecord))

    // 文件与 manifest 都就位了，最后原子地提交文档记录 + 任务记录。
    await repository.update(state => {
      const record = state.documents[id]
      // 冷归档的论文只在 `archive/` 里有记录（manifest 与冷记录上面已经写过），这里没有文档
      // 记录可提交；热记录在两次读之间被别的宿主删掉才是真错位，仍然要抛。
      if (!record && !cold) throw new Error('论文已从当前状态移除')
      if (record) {
        applyRenameToDocument(record, { nextName, nextPdfPath, toStem, force: force || typed, metadata: persisted, typedTitle: typed ? toStem : undefined })
      }
      // 🔴 任务记录必须与文档记录在**同一次**状态写入里改：job 上也冻结着 pdfPath/pdfName，
      // 而 job.pdfPath 是解析重试的**唯一**输入（resolver.retry → add(job.pdfPath)）。
      // 不同步的话，重试会拿一条指向已删文件的路径去 stat，报 ENOENT —— 实测复现过。
      for (const job of Object.values(state.jobs ?? {})) {
        if (job?.documentId !== id) continue
        job.pdfPath = nextPdfPath
        job.pdfName = nextName
      }
    })
  } catch (error) {
    // 反序复原：先把文件搬回旧名，再把两处记录写回改名前的字节。
    // 两边都可能有失败项，**都要报出来**：文件没搬回意味着盘上留着两套主名，
    // 记录没恢复意味着状态与磁盘不一致 —— 这两种残局用户得知道去哪收拾。
    const fileFailures = await rollbackFiles()
    const restored = await restoreRecords(before)
    throw new Error('论文改名后记录未能更新：' + String(error?.message ?? error) + restoreDetail(restored) + fileDetail(fileFailures), { cause: error })
  }
  logger?.info?.('dsh-paper rename: ' + currentName + ' → ' + nextName)
  return { renamed: true, from: currentName, to: nextName, reason: 'ok', stem: toStem, files: moved.length }
}

/**
 * 把两级元数据来源合成一份改名依据（缺哪段省略哪段）。
 *
 * 回退顺序**刻意是「目录元数据优先」**：
 *   1. `catalog` —— arXiv / DOI 采集到的标题、作者、年份（最准，是出版方登记的那份）；
 *   2. `pdf` —— PDF 自己的 Info dict（Title / Author）；
 *   3. `heading` —— MinerU 解析出的正文首个 heading。
 *
 * 🔴 第 3 级是**实际用得上**的兜底，不是理论完备：实测某篇 Mem0 论文的 Info dict 里
 * Title/Author **全空**，而正文首行就是 `# Mem0: Building Production-Ready AI Agents…`。
 * 没有这一级，它就只能保留 `2504.19413v1.pdf` 这种原始文件名。
 *
 * 🔴 **实测结论决定了这个顺序**：arXiv 的 LaTeX 生成 PDF，Info dict 的 Title/Author **都是空的**
 * （实测 1706.03762 与 ACL 2023 两篇，Title/Author 全空，只有 Creator/Producer），
 * 而 CreationDate 是**编译时间**（2024），对一篇 2017 年的论文会写出错误的年份。
 * PDF 那一路只补标题与作者；CreationDate 是文件生成时间，不能补出版年。
 *
 * @param {{catalog?: object, pdf?: object, heading?: string}} sources
 * @returns {{title: string, authors: string[], year: string, source: string}}
 */
export function composeRenameMetadata(sources = {}) {
  const catalog = cleanRenameMetadata(sources?.catalog)
  const pdfMeta = sources?.pdf ?? {}
  const pdfTitle = typeof pdfMeta.title === 'string' ? pdfMeta.title.trim() : ''
  // 🔴 必须过 splitAuthors：直接包成 [author] 会绕过分隔符拆分，五位作者全进文件名（实测踩过）。
  const pdfAuthors = splitAuthors(pdfMeta.author)
  // 第三级：MinerU 解析出的正文首个 heading。
  const headingTitle = typeof sources?.heading === 'string' ? sources.heading.trim() : ''
  const title = catalog.title ?? (pdfTitle !== '' ? pdfTitle : headingTitle)
  const authors = catalog.authors ?? pdfAuthors
  const year = catalog.year ?? ''
  const source = catalog.title !== undefined
    ? 'catalog'
    : pdfTitle !== '' ? 'pdf' : (headingTitle !== '' ? 'heading' : 'none')
  return { title, authors, year, source }
}

/**
 * 解析一篇论文该用什么元数据改名，并**实际执行**改名（不满足条件时安静跳过）。
 *
 * 不满足就跳过、不报错：改名是解析的**副产物**，没有依据时保持原文件名是正确行为 ——
 * 绝不能用 id 之类的占位符覆盖掉用户认得出的原名。
 *
 * @param {{repository: object, document: object, metadata?: object, readPdfMetadata?: Function, logger?: object, force?: boolean}} deps
 * @returns {Promise<{renamed: boolean, reason: string, to?: string, source?: string}>}
 */
export async function renameAfterParse({ repository, document, metadata, heading, readPdfMetadata, logger, force = false }) {
  const pdfPath = typeof document?.pdfPath === 'string' ? document.pdfPath : ''
  const catalog = { ...cleanRenameMetadata(document), ...cleanRenameMetadata(metadata) }
  // 🔴 **目录元数据齐了就别起子进程**：读 PDF 元数据要 spawn 一次 uvx（实测几十到几百毫秒），
  // 而它只在「目录没给标题」或「目录没给作者/年份」时才有补位价值。
  // 出版年不能从 PDF 创建日期补齐；仅缺年份不需要读取 PDF。
  let pdf = null
  const needsPdfTier = catalog.title === undefined || catalog.authors === undefined
  if (needsPdfTier && typeof readPdfMetadata === 'function' && pdfPath !== '') {
    try {
      // 读元数据失败一律降级成空（readPdfMetadata 自己兜住异常），这里再兜一层是防注入实现抛。
      pdf = await readPdfMetadata(pdfPath)
    } catch (error) {
      logger?.warn?.('dsh-paper rename: PDF 元数据读取失败 ' + String(error?.message ?? error))
      pdf = null
    }
  }
  const composed = composeRenameMetadata({ catalog, pdf, heading })
  if (composed.title === '') {
    // 三级都没有标题 → 没有改名依据，保持原名（绝不用 id 覆盖用户认得出的原名）。
    return { renamed: false, reason: 'no-title' }
  }
  const result = await renameDocument({
    repository,
    documentId: document.id,
    metadata: { title: composed.title, authors: composed.authors, year: composed.year },
    logger,
    force,
  })
  return { ...result, source: composed.source }
}
