/**
 * 永久删除一篇论文（D127/D128 之后的形态：所有资产都在 runtime 的一个目录里）。
 *
 * 🔴 **只删 runtime 里的东西**。用户论文目录**一个字节都不动** —— 包括旧版本遗留的
 * `analysis/`（D127 已裁定「不读、不迁、不删」，那条裁定对这个功能同样有效）。
 *
 * 删七样（一篇论文的资产**不只有一个目录**，漏掉任何一样都是永久残留）——
 * 编号与下面的步骤注释一一对应：
 *   1. `library/<documentId>/` 整个目录（PDF 副本、Markdown、译文、划线、边注、条目）；
 *   2. `page-images/pages/<documentId>/` —— 页面图缓存按内容标识**另起一层**，不在 library/ 里。
 *      一篇读满的论文这里可以有几 MB，且再无其它回收路径；
 *   3. `documents/<hash>/` 解析 scratch（不依赖启动期的孤儿扫描，当场就清）；
 *   4. `state.json` 里的文档记录、该篇的 job 记录，以及各会话选择里的**全部**引用
 *      （documentIds / desired / delivered / deliveredUnavailable 四个字段，一个都不能漏）；
 *   5. `usage.json` 里该篇的用量记录；
 *   6. `tasks.json` 里该篇的条目；
 *   7. `archive/<xx>/<hash>.json` 冷记录。
 *
 * 🔴 **删除是幂等的**：目标不存在一律当成功（force），重复点删除不会报错。
 * 🔴 页面图/账本/任务这三样（第 2、5、6 步）**不是致命项**：它们失败只记一行日志。
 * 理由与留痕同一口径 —— 论文本体已经删了，这时抛错只会让调用方以为没删成，让用户再删一次。
 *
 * 🔴 第 1、3、4、7 步（论文本体、scratch、状态记录、冷记录）失败就抛出去，**不吞** ——
 * 调用方据此回「失败 N 篇」而不是伪造全成功。已经删掉的部分不回滚（删了就是删了），
 * 已发生的事实如实写进账本。
 */
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { appendTrashLog, TRASH_LOG_FILE_NAME } from './library.js'
import { replaceStateFile } from './storage.js'
import { pageImageCacheDirOf, scratchDocumentDir, storePathsOf } from './store-paths.js'
import { dropUsageForDocument, readUsage, usagePathOf, writeUsage } from './usage.js'

/** 目录里有多少个文件（含子目录）。数不出来就回 0 —— 只用于记账，不该让删除失败。 */
async function countFiles(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    let total = 0
    for (const entry of entries) {
      total += entry.isDirectory() ? await countFiles(join(dir, entry.name)) : 1
    }
    return total
  } catch { return 0 }
}

/**
 * 执行一次永久删除。
 *
 * @param {{runtimeRoot: string, repository: object, logger?: object, documentId: string, pdfName?: string, tasks?: object}} deps
 * @returns {Promise<{removedDir: string, files: number, jobs: number, usage: number, tasks: number}>}
 */
export async function purgeDocument({ runtimeRoot, repository, logger, documentId, pdfName, tasks }) {
  const paths = storePathsOf(runtimeRoot, { id: documentId, pdfName })
  if (!paths) throw new Error('论文 ID 无效，无法定位要删除的目录')
  return repository.withDocumentWrite(documentId, async () => {
    const archived = await repository.rawArchivedDocument(documentId)
    // A cold-only paper must remain discoverable if the process stops after removing its locator.
    if (archived && !(await repository.snapshot()).documents[documentId]) {
      await repository.update(state => { state.documents[documentId] ??= archived })
    }
    // Fail before touching assets if the locator cannot be removed. Restore it if later cleanup fails.
    await repository.removeArchivedDocument(documentId)
    try {
      return await purgeAssets({ runtimeRoot, repository, logger, documentId, pdfName, tasks, paths })
    } catch (error) {
      if (archived) {
        try { await repository.writeArchivedRecord(archived) }
        catch (restoreError) { logger?.warn(`dsh-paper purge: 冷记录恢复失败 ${documentId}：${String(restoreError?.message ?? restoreError)}`) }
      }
      throw error
    }
  })
}

async function purgeAssets({ runtimeRoot, repository, logger, documentId, pdfName, tasks, paths }) {
  const removedDir = paths.dir
  const files = await countFiles(removedDir)

  // ① 目录本身。不存在也算成功（force）—— 重复点删除是幂等的。
  await rm(removedDir, { recursive: true, force: true })

  // ② 页面图缓存：与 library/<id>/ 同级但**不在它里面**（按内容标识单独分层）。
  // 这里失败不抛 —— 论文本体已经删了，让整次删除报错只会让用户再删一次。
  const cacheDir = pageImageCacheDirOf(runtimeRoot, documentId)
  if (cacheDir !== undefined) {
    await rm(cacheDir, { recursive: true, force: true }).catch(error => {
      logger?.warn(`dsh-paper purge: 页面图缓存未能删除 ${documentId}：${String(error?.message ?? error)}`)
    })
  }

  // ③ 解析 scratch：正常路径下发布时就回收了，但失败/被中断的任务会留下 `documents/<hash>/<job>/`。
  // 删掉 job 记录之后它就再无主人（启动期的孤儿扫描才收得掉），这里当场清掉。
  const scratchDir = scratchDocumentDir(runtimeRoot, documentId)
  if (scratchDir !== undefined) {
    await rm(scratchDir, { recursive: true, force: true })
  }

  // ④ 状态里的文档记录、该篇的 job 记录，以及各会话选择里的引用。
  let jobs = 0
  await repository.update(state => {
    if (state.documents[documentId] !== undefined) delete state.documents[documentId]
    for (const [jobId, job] of Object.entries(state.jobs)) {
      if (job?.documentId !== documentId) continue
      delete state.jobs[jobId]
      jobs += 1
    }
    for (const [sessionId, selection] of Object.entries(state.selections ?? {})) {
      if (!selection) continue
      const strip = list => (Array.isArray(list) ? list.filter(id => id !== documentId) : list)
      // 🔴 四个字段一个都不能漏：曾经只摘了前三个，deliveredUnavailable 里一直留着已删论文的 id
      // （前端据此判「待取消」状态，那会指向一篇不存在的论文）。
      state.selections[sessionId] = {
        ...selection,
        documentIds: strip(selection.documentIds),
        desired: strip(selection.desired),
        delivered: strip(selection.delivered),
        deliveredUnavailable: strip(selection.deliveredUnavailable),
      }
    }
  })

  // ⑤ 用量账本：记录里带着 documentId，留着就是对已删论文的残留引用。
  // 账本按 jobId 键控且无上限，没有别的路径会清它。失败不抛（同第 2 步的页面图口径）。
  let usage = 0
  try {
    const usageFile = usagePathOf(runtimeRoot)
    const before = await readUsage(usageFile)
    const { store, removed } = dropUsageForDocument(before, documentId)
    if (removed > 0) {
      usage = removed
      await writeUsage(usageFile, store)
    }
  } catch (error) {
    logger?.warn(`dsh-paper purge: 用量记录未能清理 ${documentId}：${String(error?.message ?? error)}`)
  }

  // ⑥ 任务清单：items 上带着 documentId。没有传 tasks 依赖时跳过（老调用方仍可用）。
  let taskCount = 0
  if (typeof tasks?.forgetDocument === 'function') {
    try {
      taskCount = await tasks.forgetDocument(documentId)
    } catch (error) {
      logger?.warn(`dsh-paper purge: 任务清单未能清理 ${documentId}：${String(error?.message ?? error)}`)
    }
  }

  await writeTrashLog(runtimeRoot, { documentId, pdfName, removedDir, files, jobs, usage, tasks: taskCount })
  return { removedDir, files, jobs, usage, tasks: taskCount }
}

/**
 * 往 `<runtimeRoot>/trash-log.json` 追加一条。
 *
 * 🔴 **记账失败绝不让删除失败**：论文已经删了，这时抛错只会让调用方以为没删成、
 * 让用户再删一次。这里把所有异常收成一行 warn。
 */
async function writeTrashLog(runtimeRoot, entry) {
  const path = join(runtimeRoot, TRASH_LOG_FILE_NAME)
  try {
    let log = {}
    try { log = JSON.parse(await readFile(path, 'utf8')) } catch { log = {} }
    const next = appendTrashLog(log, entry)
    await mkdir(runtimeRoot, { recursive: true })
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await replaceStateFile(temporary, path)
  } catch (error) {
    console.warn(`dsh-paper purge: 留痕未写入 ${path}：${String(error?.message ?? error)}`)
  }
}
