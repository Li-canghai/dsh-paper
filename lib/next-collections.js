// Paper_library catalog mutations over the storage-next store. All changes go through
// updateCatalog: library edits and affected item rows share one optimistic transaction.
import { randomUUID } from 'node:crypto'
import { createLibraryModel } from './library-model.js'
import {
  MAX_TAG_LENGTH, SORT_MODES, setCategoryHidden, setCategoryPinned, setTrashed,
  setViewHidden, setViewPinned,
} from './library.js'

const model = createLibraryModel()

export const COLLECTION_ACTIONS = Object.freeze([
  'collection-add', 'collection-rename', 'collection-move', 'collection-remove', 'file', 'unfile',
  'sort', 'group-hide', 'group-pin', 'tag-rename', 'collection-merge', 'collection-move-items',
])

const idsOf = value => {
  if (!Array.isArray(value) || !value.length || value.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('论文 ID 列表无效')
  return [...new Set(value)]
}

const tagOf = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_TAG_LENGTH) throw new Error(`标签须为 1–${MAX_TAG_LENGTH} 个字符`)
  return value.trim()
}

function saveLibrary(store, library, next) {
  store.updateCatalog({ library: next, expectedLibrary: library.version })
  return store.library()
}

// Input is the Paper_library deps.run request. Names have already been resolved to IDs by the tool;
// this layer keeps the original host mapping, validation, pure preference helpers and optimistic versions.
export function runCollection(store, request) {
  const action = request?.action
  if (!COLLECTION_ACTIONS.includes(action)) throw new Error('文献库操作无效')
  const library = store.library()
  const getCollection = () => {
    const row = model.collection(library, request.collectionId)
    if (!row) throw new Error('集合不存在')
    return row
  }

  if (action === 'collection-add') {
    const row = model.validateCollection(library, { id: randomUUID(), name: request.name, parentId: request.parentId ?? null, documentIds: [] })
    const next = { ...library, collections: [...library.collections, row] }
    return { ok: true, library: saveLibrary(store, library, next), notice: '已建集合。', collectionId: row.id }
  }

  if (action === 'collection-rename' || action === 'collection-move') {
    const row = getCollection()
    // The tool maps rename to name and move to parentId; omitted/null parent moves to the root.
    const updated = action === 'collection-rename'
      ? model.validateCollection(library, { ...row, name: request.name ?? row.name, parentId: row.parentId })
      : model.validateCollection(library, { ...row, parentId: request.parentId ?? null })
    const next = { ...library, collections: library.collections.map(entry => entry.id === row.id ? updated : entry) }
    return { ok: true, library: saveLibrary(store, library, next), notice: action === 'collection-rename' ? '集合已改名。' : '集合已移动。' }
  }

  if (action === 'collection-remove') {
    const row = getCollection()
    const removed = new Set(model.descendants(library, row.id))
    if (request.trashItems !== true) {
      const next = { ...library, collections: library.collections.filter(entry => !removed.has(entry.id)) }
      return { ok: true, library: saveLibrary(store, library, next), notice: '集合已删除（论文本体未动）。' }
    }
    // Paper_library has no separate confirm field: its explicit trashItems=true is the tool-side intent.
    // Still fail closed when a direct caller explicitly declines confirmation.
    if (request.confirm !== undefined && request.confirm !== true) throw new Error('删除集合并移入回收站需要确认')
    const ids = model.memberIds(library, row.id, true)
    const rows = ids.map(id => {
      const paper = store.get(id)
      if (!paper) throw new Error('论文不存在')
      return { id, expected: paper.version, changes: { item: setTrashed(paper.item, true) } }
    })
    const next = { ...library, collections: library.collections.filter(entry => !removed.has(entry.id)) }
    // Keep membership deletion and every trashed item in one event; a stale row rolls back both.
    store.updateCatalog({ library: next, expectedLibrary: library.version, rows })
    return { ok: true, library: store.library(), notice: '集合已删除，' + ids.length + ' 篇论文移入了回收站。', succeeded: ids }
  }

  if (action === 'collection-merge') {
    const target = getCollection()
    const source = model.collection(library, request.sourceCollectionId)
    if (!source) throw new Error('来源集合不存在')
    if (source.id === target.id) throw new Error('不能把集合并入它自己')
    if (model.descendants(library, source.id).includes(target.id)) throw new Error('目标集合在来源集合的子树里，并入后会被一起删除')
    const merged = [...new Set([...target.documentIds, ...model.memberIds(library, source.id, true)])]
    const removed = new Set(model.descendants(library, source.id))
    const next = { ...library, collections: library.collections
      .filter(entry => !removed.has(entry.id))
      .map(entry => entry.id === target.id ? { ...entry, documentIds: merged } : entry) }
    const added = merged.length - target.documentIds.length
    return { ok: true, library: saveLibrary(store, library, next), merged: added,
      notice: '已把「' + (request.from ?? '') + '」并入目标集合：新增 ' + added + ' 篇，来源集合已删除。' }
  }

  if (action === 'file' || action === 'unfile' || action === 'collection-move-items') {
    const target = getCollection()
    const ids = idsOf(request.documentIds)
    if (ids.some(id => !store.get(id))) throw new Error('论文不存在')
    let source = null
    if (action === 'collection-move-items') {
      source = model.collection(library, request.sourceCollectionId)
      if (!source) throw new Error('来源集合不存在')
    }
    const keepInSource = request.keepInSource === true
    const next = { ...library, collections: library.collections.map(entry => {
      if (entry.id === target.id) {
        return { ...entry, documentIds: action === 'unfile'
          ? entry.documentIds.filter(id => !ids.includes(id))
          : [...new Set([...entry.documentIds, ...ids])] }
      }
      if (source && entry.id === source.id && !keepInSource) {
        return { ...entry, documentIds: entry.documentIds.filter(id => !ids.includes(id)) }
      }
      return entry
    }) }
    const notice = action === 'collection-move-items'
      ? (keepInSource ? '已加入目标集合（保留在来源集合）：' : '已整体移到目标集合（从来源移除）：') + ids.length + ' 篇。'
      : (action === 'file' ? '已归入集合：' : '已移出集合：') + ids.length + ' 篇。'
    return { ok: true, library: saveLibrary(store, library, next), notice }
  }

  if (action === 'sort') {
    if (!SORT_MODES.includes(request.mode)) throw new Error('mode 只能是 ' + SORT_MODES.join(' / ') + '。')
    const next = { ...library, sort: request.mode }
    return { ok: true, library: saveLibrary(store, library, next), notice: '已把排序方式改为 ' + request.mode + '。' }
  }

  if (action === 'group-hide' || action === 'group-pin') {
    if (typeof request.group !== 'string' || request.group.trim() === '') {
      throw new Error('需要 group：视图名（all/reading/unread/read/starred/unfiled）或 c:<集合名>。')
    }
    const pin = action === 'group-pin'
    const flag = pin ? request.pinned !== false : request.hidden !== false
    const group = request.group.trim()
    const isCategory = group.startsWith('c:')
    const key = isCategory ? group.slice(2) : group
    const next = pin
      ? (isCategory ? setCategoryPinned(library, key, flag) : setViewPinned(library, key, flag))
      : (isCategory ? setCategoryHidden(library, key, flag) : setViewHidden(library, key, flag))
    return { ok: true, library: saveLibrary(store, library, next), notice: (pin ? '置顶' : '显示') + '设置已更新。' }
  }

  if (action === 'tag-rename') {
    const tag = tagOf(request.tag)
    const key = model.lower(tag)
    const replacement = tagOf(request.next)
    const targets = store.tagged(key)
    const updates = targets.map(row => ({ id: row.id, expected: row.version, changes: { item: {
      ...row.item, tags: row.item.tags.map(value => model.lower(value) === key ? replacement : value),
    } } }))
    // Same merge rules as the legacy tags-rename: a colliding replacement color wins and the old color is dropped.
    const collision = library.tagColors.some(other => model.lower(other.tag) === model.lower(replacement) && model.lower(other.tag) !== key)
    const tagColors = library.tagColors.flatMap(row => model.lower(row.tag) !== key ? [row]
      : collision ? [] : [{ ...row, tag: replacement }])
    const savedSearches = library.savedSearches.map(search => ({ ...search, conditions: search.conditions.map(row =>
      row.field === 'tag' && model.lower(row.value) === key ? { ...row, value: replacement } : row) }))
    const next = { ...library, tagColors, savedSearches }
    store.updateCatalog({ library: next, expectedLibrary: library.version, rows: updates })
    return { ok: true, library: store.library(), succeeded: targets.map(row => row.id),
      notice: '把「' + tag + '」改成「' + replacement + '」：' + targets.length + ' 篇。' }
  }

  throw new Error('文献库操作无效')
}
