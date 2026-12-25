import { randomUUID } from 'node:crypto'
import { readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { ITEM_SCHEMA_VERSION, MAX_TAGS_PER_ITEM, MAX_TAG_LENGTH, assertItemReplaceable, itemPathOf, normalizeItem, readItem } from './library.js'
import { updateItemUnderDocLock } from './item-write.js'

const LEN_CMP = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function pickTimeMin(strings) {
  const list = strings.filter(s => typeof s === 'string' && s !== '' && Number.isFinite(Date.parse(s)))
  if (list.length === 0) return ''
  list.sort((a, b) => (Date.parse(a) - Date.parse(b)) || LEN_CMP(a, b))
  return list[0]
}

function pickTimeMax(strings) {
  const list = strings.filter(s => typeof s === 'string' && s !== '' && Number.isFinite(Date.parse(s)))
  if (list.length === 0) return null
  list.sort((a, b) => (Date.parse(b) - Date.parse(a)) || LEN_CMP(b, a))
  return list[0]
}

/**
 * 现役条目与孤儿条目的纯函数合并决策表（不碰磁盘、不看 mtime）。
 * orphanInputs 可传裸 item 或 { name, item }（带文件名时按文件名字典序参与并集与平局裁决）。
 */
export function mergeOrphanItemRecords(liveInput, orphanInputs = []) {
  const live = normalizeItem(liveInput)
  const entries = orphanInputs.map((entry, index) => {
    const wrapped = entry && typeof entry === 'object' && 'item' in entry && 'name' in entry
    const raw = wrapped ? entry.item : entry
    return { name: wrapped && typeof entry.name === 'string' ? entry.name : '', order: index, raw, item: normalizeItem(raw) }
  }).sort((a, b) => (a.name !== '' || b.name !== '' ? LEN_CMP(a.name, b.name) || a.order - b.order : a.order - b.order))

  const conflicts = []
  for (const e of entries) {
    for (const key of ['starred', 'pinned', 'status']) {
      if (e.item[key] !== live[key]) conflicts.push(`${key}: 现役=${String(live[key])}，孤儿(${e.name || e.order})=${String(e.item[key])}，保留现役值`)
    }
  }

  const trashed = live.trashed
  const trashedAt = trashed ? (pickTimeMin([live.trashedAt, ...entries.map(e => e.item.trashedAt)]) || null) : null

  const union = []
  const seen = new Set()
  const tagLists = [live.tags, ...entries.map(e => e.item.tags)]
  for (const list of tagLists) {
    for (const value of list) {
      if (typeof value !== 'string') continue
      const tag = value.trim()
      if (tag === '' || tag.length > MAX_TAG_LENGTH) continue
      const key = tag.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      union.push(tag)
    }
  }
  const tags = union.slice(0, MAX_TAGS_PER_ITEM)
  const tagOverflow = union.length > MAX_TAGS_PER_ITEM

  const added = pickTimeMin([live.added, ...entries.map(e => e.item.added)])
  const lastOpened = pickTimeMax([live.lastOpened, ...entries.map(e => e.item.lastOpened)])

  const progressCands = [live.progress, ...entries.map(e => e.item.progress)].filter(p => p && typeof p.at === 'string' && p.at !== '' && Number.isFinite(Date.parse(p.at)))
  let progress = null
  if (progressCands.length > 0) {
    let best = progressCands[0]
    for (const cand of progressCands.slice(1)) if (Date.parse(cand.at) > Date.parse(best.at)) best = cand
    progress = { ratio: best.ratio, block: best.block, at: best.at }
  }

  const item = normalizeItem({ schemaVersion: ITEM_SCHEMA_VERSION, starred: live.starred, pinned: live.pinned, status: live.status, tags, added, lastOpened, progress, trashed, trashedAt })
  return { item, conflicts, tagOverflow, union }
}

async function pathExists(p) {
  try { await stat(p); return true } catch { return false }
}

const sameItem = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * 启动维护：逐篇在 L2 文档写锁内合并孤儿 .item.json 并安全清理。
 * 读路径绝不调用；只动目录里除现役文件名外以 .item.json 结尾的文件。
 */
export async function settleOrphanItems(repository, logger, { renameFile = rename } = {}) {
  const state = await repository.snapshot()
  const ids = Object.keys(state.documents ?? {})
  for (const doc of await repository.archivedDocuments()) {
    if (doc?.id && !ids.includes(doc.id)) ids.push(doc.id)
  }
  const settled = []
  const failures = []
  for (const id of ids) {
    try {
      await repository.withDocumentWrite(id, async () => {
        const currentState = await repository.snapshot()
        const raw = currentState.documents?.[id] ?? await repository.archivedDocument(id)
        if (!raw) return
        const livePath = itemPathOf(repository.root, raw)
        if (!livePath) return
        const dir = dirname(livePath)
        const liveName = basename(livePath)
        let names
        try { names = await readdir(dir) } catch { return }
        const orphanPaths = names
          .filter(name => name !== liveName && name.endsWith('.item.json'))
          .sort(LEN_CMP)
          .map(name => join(dir, name))
        if (orphanPaths.length === 0) return

        if ((await pathExists(livePath))) {
          try { await assertItemReplaceable(livePath) } catch (error) {
            logger?.warn?.(`dsh-paper item-settle: 论文 ${id} 现役条目文件不可安全覆盖，跳过合并且不删孤儿：${error?.message ?? error}`)
            return
          }
        }
        for (const p of orphanPaths) {
          try { await assertItemReplaceable(p) } catch (error) {
            logger?.warn?.(`dsh-paper item-settle: 论文 ${id} 孤儿条目 ${basename(p)} 校验未通过（损坏或未来版本），整篇跳过且不删任何孤儿：${error?.message ?? error}`)
            return
          }
        }

        const currentLive = await readItem(livePath)
        const orphanItems = []
        for (const p of orphanPaths) orphanItems.push({ name: basename(p), item: await readItem(p) })
        const mergeOut = mergeOrphanItemRecords(currentLive, orphanItems)
        const mergedCandidate = normalizeItem(mergeOut.item)
        const unchanged = sameItem(mergedCandidate, currentLive)

        if (!mergeOut.tagOverflow) {
          if (unchanged) {
            for (const p of orphanPaths) await unlink(p)
            settled.push(id)
            return
          }
          const written = await updateItemUnderDocLock(repository, id, () => mergedCandidate, { allowMissingStore: false })
          const confirmed = await readItem(livePath)
          if (!sameItem(confirmed, written.item)) throw new Error('条目合并后回读与预期不一致，已保留全部源孤儿文件')
          for (const p of orphanPaths) await unlink(p)
          settled.push(id)
          if (mergeOut.conflicts.length > 0) logger?.warn?.(`dsh-paper item-settle: 论文 ${id} 孤儿合并保留现役状态值：${mergeOut.conflicts.join('；')}`)
          return
        }

        if (!unchanged) {
          const written = await updateItemUnderDocLock(repository, id, () => mergedCandidate, { allowMissingStore: false })
          const confirmed = await readItem(livePath)
          if (!sameItem(confirmed, written.item)) throw new Error('overflow 合并后回读与预期不一致，已保留全部源孤儿文件')
        }
        const backups = []
        for (const orphanPath of orphanPaths) {
          const orphanStem = basename(orphanPath).slice(0, -'.item.json'.length)
          const backupName = `${orphanStem}.item.overflow-${randomUUID()}.bak`
          const backupPath = join(dirname(orphanPath), backupName)
          try {
            await renameFile(orphanPath, backupPath)
          } catch (error) {
            logger?.warn?.(`dsh-paper item-settle: 论文 ${id} overflow 合并已写前 20 条但备份改名失败，源孤儿仍保留原名，未结算防复活，待重试：${error?.message ?? error}`)
            throw error
          }
          backups.push(backupName)
        }
        settled.push(id)
        logger?.warn?.(`dsh-paper item-settle: 论文 ${id} 孤儿合并标签溢出（共 ${mergeOut.union.length} 条），已写前 20 条：${mergedCandidate.tags.join('、')}；溢出标签：${mergeOut.union.slice(MAX_TAGS_PER_ITEM).join('、')}；结算备份：${backups.join('、')}`)
      })
    } catch (error) {
      failures.push({ id, error: String(error?.message ?? error) })
      logger?.warn?.(`dsh-paper item-settle: 论文 ${id} 孤儿条目结算失败：${error?.message ?? error}`)
    }
  }
  return { settled, failures }
}
