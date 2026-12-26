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
import { randomUUID } from 'node:crypto'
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
export async function purgeDocument({ runtimeRoot, repository, logger, documentId, pdfName, tasks, rmImpl = rm }) {
  const paths = storePathsOf(runtimeRoot, { id: documentId, pdfName })
  if (!paths) throw new Error('论文 ID 无效，无法定位要删除的目录')
  return repository.withDocumentWrite(documentId, async () => {
    await repository.update(state => {
      state.purgeTombstones ??= {}
      const prev = state.purgeTombstones[documentId]
      state.purgeTombstones[documentId] = {
        at: typeof prev?.at === 'string' && prev.at !== '' ? prev.at : new Date().toISOString(),
        pdfName: typeof pdfName === 'string' && pdfName !== '' ? pdfName : (typeof prev?.pdfName === 'string' ? prev.pdfName : ''),
      }
    })
    const tomb = (await repository.snapshot()).purgeTombstones?.[documentId]
    const logPdfName = typeof tomb?.pdfName === 'string' ? tomb.pdfName : (typeof pdfName === 'string' ? pdfName : '')
    const removedDir = paths.dir
    const files = await countFiles(removedDir)
    await rmImpl(removedDir, { recursive: true, force: true })
    const cacheDir = pageImageCacheDirOf(runtimeRoot, documentId)
    if (cacheDir !== undefined) {
      await rmImpl(cacheDir, { recursive: true, force: true }).catch(error => {
        logger?.warn(`dsh-paper purge: 页面图缓存未能删除 ${documentId}：${String(error?.message ?? error)}`)
      })
    }
    const scratchDir = scratchDocumentDir(runtimeRoot, documentId)
    if (scratchDir !== undefined) await rmImpl(scratchDir, { recursive: true, force: true })
    await repository.removeArchivedDocument(documentId)
    let jobs = 0
    await repository.update(state => {
      delete state.documents[documentId]
      for (const [jobId, job] of Object.entries(state.jobs)) {
        if (job?.documentId === documentId) { delete state.jobs[jobId]; jobs += 1 }
      }
      for (const [sessionId, sel] of Object.entries(state.selections ?? {})) {
        if (!sel) continue
        const strip = list => (Array.isArray(list) ? list.filter(id => id !== documentId) : list)
        state.selections[sessionId] = { ...sel, documentIds: strip(sel.documentIds), desired: strip(sel.desired), delivered: strip(sel.delivered), deliveredUnavailable: strip(sel.deliveredUnavailable) }
      }
      if (state.purgeTombstones) delete state.purgeTombstones[documentId]
    })
    let usage = 0
    try {
      const usageFile = usagePathOf(runtimeRoot)
      const { store, removed } = dropUsageForDocument(await readUsage(usageFile), documentId)
      if (removed > 0) { usage = removed; await writeUsage(usageFile, store) }
    } catch (error) { logger?.warn(`dsh-paper purge: 用量记录未能清理 ${documentId}：${String(error?.message ?? error)}`) }
    let taskCount = 0
    if (typeof tasks?.forgetDocument === 'function') {
      try { taskCount = await tasks.forgetDocument(documentId) } catch (error) { logger?.warn(`dsh-paper purge: 任务清单未能清理 ${documentId}：${String(error?.message ?? error)}`) }
    }
    await writeTrashLog(repository, runtimeRoot, { documentId, pdfName: logPdfName, removedDir, files, jobs, usage, tasks: taskCount }, logger)
    return { removedDir, files, jobs, usage, tasks: taskCount }
  })
}

async function writeTrashLog(repository, runtimeRoot, entry, logger) {
  const path = join(runtimeRoot, TRASH_LOG_FILE_NAME)
  try {
    await repository.withNamedWrite('trash-log', async () => {
      let log = {}
      try { log = JSON.parse(await readFile(path, 'utf8')) } catch { log = {} }
      const next = appendTrashLog(log, entry)
      await mkdir(runtimeRoot, { recursive: true })
      const temporary = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await replaceStateFile(temporary, path)
      } catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error }
    })
  } catch (error) { logger?.warn?.(`dsh-paper purge: 留痕未写入 ${path}：${String(error?.message ?? error)}`) }
}
