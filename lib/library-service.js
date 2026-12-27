import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createLibraryModel } from './library-model.js'
import { readLibrary, writeLibrary, readItem, writeItem, setTrashed, MAX_TAG_LENGTH, MAX_TAGS_PER_ITEM } from './library.js'

const model = createLibraryModel()
const idsOf = value => {
  if (!Array.isArray(value) || !value.length || value.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('论文 ID 列表无效')
  return [...new Set(value)]
}
const tagOf = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_TAG_LENGTH) throw new Error(`标签须为 1–${MAX_TAG_LENGTH} 个字符`)
  return value.trim()
}

/**
 * Called inside the host's serialized library request channel. Item assets are never rewritten by migration.
 *
 * `withWrite` 是**跨实例**的那一层（进程内队列只管得住本进程）：library.json 装着集合、
 * 保存搜索与偏好，两个旧快照互相覆盖整份文件时，连带消失的是用户刚建的集合 ——
 * 实测：`sort` 拿到旧库、集合刚建好、`sort` 回写，集合数从 1 变 0，两次都报成功。
 */
export function createLibraryService({ path, items, itemPath, withWrite, updateItemLocked }) {
  /** 包一层写锁；没有注入时照旧执行（单独使用本模块的测试不需要）。 */
  const locked = operation => (typeof withWrite === 'function' ? withWrite(operation) : operation())
  /**
   * 读文献库，顺便完成一次性迁移。
   *
   * 🔴 **迁移必须走跨实例写锁**（`withWrite`），和所有其他写路径一样。
   * 它原本是「读 → 判断 → 写」写在锁外的：两个宿主共享同一个 `$DSH_HOME/runtime`
   * （多 profile 是设计前提，见 AGENTS.md §1）时，A 刚建好一个集合、B 这时的 `load()`
   * 用自己那份**迁移前**的快照整份覆盖，A 的集合就没了 —— 而且两边都报成功。
   * 实测：A 建集合后盘上是 `["Methods","UserMade"]`，B 收尾后只剩 `["Methods"]`。
   *
   * 只有**真正要迁移**时才取锁：正常读路径（`collectionsMigrated` 已为真）不加锁，
   * 否则每 2 秒一次的轮询读会去抢那把锁。
   */
  async function load(options = {}) {
    const library = await readLibrary(path)
    if (library.collectionsMigrated) return library
    // `inLock` 为真表示调用方**已经持有**具名写锁（`handleLocked` 就是），
    // 再取一次会自锁死：具名写锁不可重入，实测 4.6 秒后抛「正被另一个操作占用」、路由回 500。
    if (options.inLock === true) return migrateLocked(library)
    return locked(() => migrateLocked(library))
  }
  /** 迁移本体：调用方保证已持锁。 */
  async function migrateLocked() {
    // 拿到锁之后**重读一次**：等锁期间别人可能已经把迁移做完了，
    // 也可能是别人刚写进一个新集合 —— 这次读到的才是要基于它迁移的那一份。
    const current = await readLibrary(path)
    if (current.collectionsMigrated) return current
    let original
    try { original = await readFile(path, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (original?.trim()) {
      const raw = JSON.parse(original)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('文献库文件损坏，已停止迁移')
      // Exclusive backup creation keeps the first pre-migration image across retries.
      try { await writeFile(path + '.v1.bak', original, { flag: 'wx' }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    const entries = await items()
    const next = { ...current, collectionsMigrated: true, categories: [],
      hidden: current.hidden.filter(key => !key.startsWith('c:')),
      pinned: current.pinned.filter(key => !key.startsWith('c:')),
      collections: current.collections.length ? current.collections : current.categories.map(name => ({
        id: randomUUID(), name, parentId: null,
        documentIds: entries.filter(entry => entry.item.tags.some(tag => model.lower(tag) === model.lower(name))).map(entry => entry.documentId),
      })) }
    return writeLibrary(path, next)
  }
  async function updateItem(documentId, transform) {
    if (typeof updateItemLocked !== 'function') throw new Error('library-service 缺少 updateItemLocked 依赖注入')
    const { item } = await updateItemLocked(documentId, transform)
    return item
  }
  async function batch(ids, transform) {
    const succeeded = [], failures = []
    for (const id of ids) {
      try { await updateItem(id, item => transform(item, id)); succeeded.push(id) }
      catch (error) { failures.push({ documentId: id, error: error.message }) }
    }
    return { succeeded, failures }
  }
  async function handle(body) {
    return locked(() => handleLocked(body))
  }
  async function handleLocked(body) {
    return handleLibraryMutation(body, { load, items: () => items(), batch, save: next => writeLibrary(path, next) })
  }
  async function forget(ids) {
    return locked(async () => {
    const library = await load({ inLock: true })
    await writeLibrary(path, { ...library, collections: library.collections.map(row => ({ ...row, documentIds: row.documentIds.filter(id => !ids.includes(id)) })) })
    })
  }
  async function attachImported(collectionId, ids) {
    return locked(async () => {
    const library = await load({ inLock: true })
    if (!model.collection(library, collectionId)) throw new Error('论文已导入，但目标集合已删除，请重新归类')
    await writeLibrary(path, { ...library, collections: library.collections.map(row => row.id === collectionId
      ? { ...row, documentIds: [...new Set([...row.documentIds, ...ids])] } : row) })
    })
  }
  return { load, handle, forget, attachImported }
}

// The legacy adapter holds its file lock; the v6 adapter stages changes and commits once.
export async function handleLibraryMutation(body, { load, items, batch, save }) {
  const action = body.action
  if (!action?.startsWith('collection-') && !action?.startsWith('search-') && !action?.startsWith('tags-') && action !== 'library-preferences' && action !== 'items-batch') return null
  // 已经在本函数的 locked(...) 里了，迁移不能再取一次锁。
  const library = await load({ inLock: true })
  let next = { ...library }, report = {}
  const getCollection = () => {
    const row = model.collection(library, body.collectionId)
    if (!row) throw new Error('集合不存在')
    return row
  }
  if (action === 'items-batch') {
    if (!['trash', 'restore'].includes(body.operation)) throw new Error('批量条目操作无效')
    return { library, ...await batch(idsOf(body.documentIds), item => setTrashed(item, body.operation === 'trash')) }
  } else if (action === 'collection-create') {
    const row = model.validateCollection(library, { id: randomUUID(), name: body.name, parentId: body.parentId ?? null, documentIds: [] })
    next.collections = [...library.collections, row]; report.collectionId = row.id
  } else if (action === 'collection-update') {
    const row = getCollection()
    const updated = model.validateCollection(library, { ...row, name: body.name ?? row.name, parentId: body.parentId === undefined ? row.parentId : body.parentId })
    next.collections = library.collections.map(entry => entry.id === row.id ? updated : entry)
  } else if (action === 'collection-remove') {
    const row = getCollection()
    const removed = new Set(model.descendants(library, row.id))
    if (body.trashItems === true) {
      if (body.confirm !== true) throw new Error('删除集合并移入回收站需要确认')
      report = await batch(model.memberIds(library, row.id, true), item => setTrashed(item, true))
      // Keep the tree available for retry if any item's trash write failed.
      if (report.failures.length) return { library, ...report }
    }
    next.collections = library.collections.filter(entry => !removed.has(entry.id))
  } else if (action === 'collection-merge') {
    // 把来源集合的全部成员**并入**目标集合（并集），然后删掉来源集合。
    // 语义没有歧义：一篇可以同属多个集合，所以「并入」不是「搬走」—— 目标集合只增不减。
    const target = getCollection()
    const source = model.collection(library, body.sourceCollectionId)
    if (!source) throw new Error('来源集合不存在')
    if (source.id === target.id) throw new Error('不能把集合并入它自己')
    // 目标集合若是来源的后代，并完再删来源会把目标一起删掉（descendants 含自身子树）。
    if (model.descendants(library, source.id).includes(target.id)) throw new Error('目标集合在来源集合的子树里，并入后会被一起删除')
    const merged = [...new Set([...target.documentIds, ...model.memberIds(library, source.id, true)])]
    const removed = new Set(model.descendants(library, source.id))
    next.collections = library.collections
      .filter(row => !removed.has(row.id))
      .map(row => row.id === target.id ? { ...row, documentIds: merged } : row)
    report.merged = merged.length - target.documentIds.length
  } else if (['collection-add-items', 'collection-remove-items', 'collection-move-items'].includes(action)) {
    const target = getCollection(), ids = idsOf(body.documentIds)
    const known = new Set((await items(ids)).map(entry => entry.documentId))
    if (ids.some(id => !known.has(id))) throw new Error('论文不存在')
    const source = action === 'collection-move-items' ? model.collection(library, body.sourceCollectionId) : null
    if (action === 'collection-move-items' && !source) throw new Error('来源集合不存在')
    // keepInSource：move-items 默认「搬走」（从来源移除）；给了 true 才是「只加入不移动」。
    // 不写清这一条，一篇同时属于多个集合时实现出来就是错的。
    const keepInSource = body.keepInSource === true
    next.collections = library.collections.map(row => {
      if (row.id === target.id) return { ...row, documentIds: action === 'collection-remove-items' ? row.documentIds.filter(id => !ids.includes(id)) : [...new Set([...row.documentIds, ...ids])] }
      if (source && row.id === source.id && !keepInSource) return { ...row, documentIds: row.documentIds.filter(id => !ids.includes(id)) }
      return row
    })
  } else if (action === 'library-preferences') {
    if (typeof body.showSubcollections !== 'boolean') throw new Error('子集合显示选项无效')
    next.showSubcollections = body.showSubcollections
  } else if (action === 'search-save') {
    const search = model.validateSearch({ ...body.search, id: body.search?.id || randomUUID() }, library)
    if (body.search?.id && !library.savedSearches.some(row => row.id === body.search.id)) throw new Error('保存搜索不存在')
    next.savedSearches = [...library.savedSearches.filter(row => row.id !== search.id), search]
    report.searchId = search.id
  } else if (action === 'search-remove') {
    next.savedSearches = library.savedSearches.filter(row => row.id !== body.searchId)
  } else if (action === 'tags-color') {
    const tag = tagOf(body.tag)
    next.tagColors = library.tagColors.filter(row => model.lower(row.tag) !== model.lower(tag))
    if (body.color !== null) {
      if (typeof body.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(body.color) || !Number.isInteger(body.slot) || body.slot < 1 || body.slot > 9) throw new Error('标签颜色或快捷键无效')
      if (next.tagColors.some(row => row.slot === body.slot)) throw new Error('此数字已分配给其他标签')
      next.tagColors.push({ tag, color: body.color, slot: body.slot })
    }
  } else if (['tags-add', 'tags-remove', 'tags-toggle', 'tags-rename', 'tags-delete'].includes(action)) {
    const tag = tagOf(body.tag), key = model.lower(tag)
    const global = action === 'tags-rename' || action === 'tags-delete'
    const requested = global ? undefined : idsOf(body.documentIds)
    const entries = await items(requested, key)
    const tagged = new Set(entries.filter(entry => entry.item.tags.some(value => model.lower(value) === key)).map(entry => entry.documentId))
    const ids = requested ?? [...tagged]
    const replacement = action === 'tags-rename' ? tagOf(body.next) : null
    const remove = action === 'tags-remove' || action === 'tags-delete' || (action === 'tags-toggle' && ids.every(id => tagged.has(id)))
    report = await batch(ids, item => {
      let tags = item.tags
      if (replacement) tags = tags.map(value => model.lower(value) === key ? replacement : value)
      else if (remove) tags = tags.filter(value => model.lower(value) !== key)
      else if (!tags.some(value => model.lower(value) === key)) {
        if (tags.length >= MAX_TAGS_PER_ITEM) throw new Error(`每篇最多 ${MAX_TAGS_PER_ITEM} 个标签`)
        tags = [...tags, tag]
      }
      return { ...item, tags }
    })
    if (global && report.failures.length === 0) {
      next.tagColors = library.tagColors.flatMap(row => model.lower(row.tag) !== key ? [row]
        : replacement && !library.tagColors.some(other => model.lower(other.tag) === model.lower(replacement) && model.lower(other.tag) !== key) ? [{ ...row, tag: replacement }] : [])
      if (replacement) next.savedSearches = library.savedSearches.map(search => ({ ...search, conditions: search.conditions.map(row => row.field === 'tag' && model.lower(row.value) === key ? { ...row, value: replacement } : row) }))
    }
  } else throw new Error('文献库操作无效')
  return { library: await save(next), ...report }
}
