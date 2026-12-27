import { handleLibraryMutation } from './library-service.js'
import { applyItemAction, ITEM_ACTIONS } from './item-ops.js'
import { MAX_TAG_LENGTH, moveCategory, removeCategory, renameCategory, upsertCategory } from './library.js'

export async function libraryMutation(store, handlers, body) {
  const { action, documentId } = body
  if (typeof action !== 'string') throw new Error('文献库操作无效')
  if (action === 'purge') return store.purge(documentId, body.version)
  if (action === 'empty-trash') return store.emptyTrash()
  if (action === 'bind') return handlers.get('bind')({ action, dir: body.dir, dryRun: body.dryRun === true })
  if (ITEM_ACTIONS.includes(action)) {
    if (typeof documentId !== 'string' || !/^[a-f0-9]{64}$/.test(documentId)) throw new Error('论文 ID 无效')
    const row = store.get(documentId)
    if (!row) throw Object.assign(new Error('论文不存在'), { status: 404 })
    if (action === 'tag' && body.tag?.trim().length > MAX_TAG_LENGTH) throw new Error('标签过长')
    const item = applyItemAction(row.item, body)
    const translated = action === 'progress' && store.translations.onlyTranslations(documentId, body.version, row.version)
    const expected = translated ? row.version : body.version ?? row.version
    if (action === 'progress' && body.autosave === true) {
      if (!Number.isSafeInteger(body.version) || row.item.trashed) throw new Error('Storage version conflict')
      store.savePosition(documentId, expected, body)
      return { documentId, stored: true, version: expected }
    }
    const version = store.updateCatalog({ rows: [{ id: row.id, expected, changes: { item } }] })
    return { documentId, item: store.get(documentId).item, stored: true, version }
  }
  const library = store.library()
  const rows = []
  const publish = next => {
    store.updateCatalog({ library: next, expectedLibrary: body.libraryVersion ?? library.version, rows })
    return store.library()
  }
  if (['sort', 'group-hide', 'group-pin'].includes(action)) {
    const view = typeof body.view === 'string' ? body.view.trim() : ''
    const group = view || (typeof body.category === 'string' && body.category.trim() ? 'c:' + body.category : '')
    const { library } = handlers.get(action)({ action, mode: body.sort, group, hidden: body.hidden, pinned: body.pinned })
    return { library }
  }
  if (['category-add', 'category-remove', 'category-rename', 'category-move'].includes(action)) {
    if (typeof body.category !== 'string' || !body.category.trim()) throw new Error('分类名不能为空')
    const name = body.category.trim()
    if (action === 'category-rename') {
      if (typeof body.next !== 'string' || !body.next.trim()) throw new Error('新分类名不能为空')
      const key = name.toLowerCase(), replacement = body.next.trim()
      const next = renameCategory(library, name, replacement)
      for (const { id, version, item } of store.tagged(key)) {
        const tags = item.tags.map(tag => tag.toLowerCase() === key ? replacement : tag)
        rows.push({ id, expected: version, changes: { item: { ...item, tags } } })
      }
      return { library: publish(next), renamed: rows.length, failures: [] }
    }
    const next = action === 'category-add' ? upsertCategory(library, name) : action === 'category-remove'
      ? removeCategory(library, name) : moveCategory(library, name, Number.isInteger(body.delta) ? body.delta : 0)
    return { library: publish(next) }
  }
  // Keep the exact snapshot used for toggle decisions; the catalog CAS rejects stale rows.
  const known = new Map()
  const items = (ids, key) => {
    const list = ids ? ids.map(id => store.get(id)).filter(Boolean) : store.tagged(key)
    for (const row of list) known.set(row.id, row)
    return list
  }
  let pendingLibrary
  const result = await handleLibraryMutation(body, { load: () => library, items,
    save(next) { pendingLibrary = next; return next },
    batch(ids, transform) {
      const succeeded = [], failures = []
      for (const id of ids) {
        const row = known.get(id) ?? store.get(id)
        if (!row) { failures.push({ documentId: id, error: '论文不存在' }); continue }
        try {
          rows.push({ id, expected: row.version, changes: { item: transform(row.item, id) } })
          succeeded.push(id)
        } catch (error) { failures.push({ documentId: id, error: error.message }) }
      }
      return { succeeded, failures }
    },
  })
  if (!result) throw new Error('不支持的文献库操作')
  if (pendingLibrary) result.library = publish(pendingLibrary)
  else if (rows.length) store.updateCatalog({ rows })
  return result
}
