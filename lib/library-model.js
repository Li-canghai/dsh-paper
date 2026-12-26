/** Pure collection/search model, also embedded in the browser entry by scripts/sync-library-model.mjs. */
export function createLibraryModel() {
  const lower = value => String(value ?? '').trim().toLowerCase()
  const unique = values => [...new Set(values)]
  const collectionsOf = library => Array.isArray(library?.collections) ? library.collections : []
  const collection = (library, id) => collectionsOf(library).find(row => row.id === id)
  function descendants(library, id) {
    const ids = new Set([id])
    let changed = true
    while (changed) {
      changed = false
      for (const row of collectionsOf(library)) {
        if (ids.has(row.parentId) && !ids.has(row.id)) { ids.add(row.id); changed = true }
      }
    }
    return [...ids]
  }
  function memberIds(library, id, recursive = false) {
    const ids = new Set(recursive ? descendants(library, id) : [id])
    return unique(collectionsOf(library).filter(row => ids.has(row.id)).flatMap(row => row.documentIds ?? []))
  }
  /**
   * 为传入的这一份 library/view 预计算两套成员集合：direct 只含集合自身成员，
   * recursive 按 descendants 的同一固定点闭包合并可达集合成员（含环/孤儿/重复成员）。
   * 只在调用方当前渲染/事件内复用，不进模块级缓存；未知 id 不在 Map 中，按空集处理。
   */
  function memberIndex(library) {
    const collections = collectionsOf(library)
    const addMembers = (target, row) => {
      for (const documentId of row.documentIds ?? []) target.add(documentId)
    }
    const direct = new Map()
    for (const row of collections) {
      let members = direct.get(row.id)
      if (members === undefined) {
        members = new Set()
        direct.set(row.id, members)
      }
      addMembers(members, row)
    }
    const recursive = new Map()
    for (const root of collections) {
      if (recursive.has(root.id)) continue
      const reachable = new Set(descendants(library, root.id))
      const members = new Set()
      for (const row of collections) if (reachable.has(row.id)) addMembers(members, row)
      recursive.set(root.id, members)
    }
    return { direct, recursive }
  }
  function path(library, id) {
    const names = [], seen = new Set()
    let row = collection(library, id)
    while (row && !seen.has(row.id)) {
      seen.add(row.id); names.unshift(row.name); row = collection(library, row.parentId)
    }
    return names.join(' / ')
  }
  function tree(library, parentId = null, depth = 0, seen = new Set()) {
    return collectionsOf(library).filter(row => (row.parentId ?? null) === parentId && !seen.has(row.id))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true, sensitivity: 'base' }))
      .flatMap(row => [{ ...row, depth }, ...tree(library, row.id, depth + 1, new Set([...seen, row.id]))])
  }
  function nameOf(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) throw new Error('名称须为 1–128 个字符')
    return value.trim()
  }
  function validateCollection(library, next) {
    next.name = nameOf(next.name)
    if (next.parentId !== null && !collection(library, next.parentId)) throw new Error('父集合不存在')
    if (next.parentId === next.id || descendants(library, next.id).includes(next.parentId)) throw new Error('不能移动到自身或子集合')
    if (collectionsOf(library).some(row => row.id !== next.id && row.parentId === next.parentId && lower(row.name) === lower(next.name))) throw new Error('同级集合已存在此名称')
    return next
  }
  const operators = {
    title: ['contains', 'not-contains', 'is', 'is-not'], authors: ['contains', 'not-contains', 'is', 'is-not'],
    year: ['is', 'between'], collection: ['is', 'is-not'], tag: ['is', 'is-not'],
    status: ['is', 'is-not'], starred: ['is', 'is-not'], added: ['between', 'last-days'], lastOpened: ['between', 'last-days'],
  }
  function validateSearch(value, library) {
    if (!value || !['all', 'any'].includes(value.match) || !Array.isArray(value.conditions) || !value.conditions.length || value.conditions.length > 50) throw new Error('搜索须包含 1–50 条条件，并选择全部或任一匹配')
    const conditions = value.conditions.map(raw => {
      if (!operators[raw?.field]?.includes(raw.op)) throw new Error('搜索字段或操作符无效')
      const row = { field: raw.field, op: raw.op, value: raw.value }
      if (raw.field === 'collection') {
        if (!collection(library, raw.value)) throw new Error('搜索引用的集合不存在')
        row.recursive = raw.recursive === true
      } else if (raw.field === 'starred') {
        if (typeof raw.value !== 'boolean') throw new Error('星标条件须为布尔值')
      } else if (raw.field === 'status') {
        if (!['unread', 'reading', 'read'].includes(raw.value)) throw new Error('阅读状态无效')
      } else if (raw.op === 'between') {
        if (!Array.isArray(raw.value) || raw.value.length !== 2) throw new Error('范围须有起止值')
        if (raw.value.some(value => String(value).trim() === '')) throw new Error('起止范围无效')
        const values = raw.field === 'year' ? raw.value.map(Number) : raw.value.map(Date.parse)
        if (!values.every(Number.isFinite) || values[0] > values[1]) throw new Error('起止范围无效')
      } else if (raw.op === 'last-days') {
        if (!Number.isInteger(raw.value) || raw.value < 1) throw new Error('天数须为正整数')
      } else if (typeof raw.value !== 'string' || !raw.value.trim()) throw new Error('条件值不能为空')
      if (raw.field === 'year' && raw.op === 'is' && !Number.isFinite(Number(raw.value))) throw new Error('年份无效')
      return row
    })
    return { id: value.id, name: nameOf(value.name), match: value.match, conditions }
  }
  function invalidSearch(search, library) {
    try { validateSearch(search, library); return false } catch { return true }
  }
  function conditionMatches(entry, row, library, now, index) {
    const item = entry.item ?? {}
    let yes = false
    if (row.field === 'collection') {
      const set = index ? (row.recursive === true ? index.recursive : index.direct).get(row.value) : null
      yes = set ? set.has(entry.documentId) : memberIds(library, row.value, row.recursive).includes(entry.documentId)
    } else if (row.field === 'tag') yes = (item.tags ?? []).some(tag => lower(tag) === lower(row.value))
    else if (row.field === 'status') yes = item.status === row.value
    else if (row.field === 'starred') yes = (item.starred === true) === row.value
    else if (row.field === 'added' || row.field === 'lastOpened') {
      const date = Date.parse(item[row.field])
      if (!Number.isFinite(date)) return false
      yes = row.op === 'last-days' ? date <= now && date >= now - row.value * 86400000
        : date >= Date.parse(row.value[0]) && date <= Date.parse(row.value[1]) + (/^\d{4}-\d{2}-\d{2}$/.test(row.value[1]) ? 86399999 : 0)
    } else if (row.field === 'year') {
      if (!entry.year) return false
      const year = Number(entry.year)
      yes = row.op === 'between' ? year >= Number(row.value[0]) && year <= Number(row.value[1]) : year === Number(row.value)
    } else {
      const value = row.field === 'authors' ? (entry.authors ?? []).join(' ') : entry.title || entry.pdfName || ''
      yes = row.op.includes('contains') ? lower(value).includes(lower(row.value)) : lower(value) === lower(row.value)
    }
    return row.op === 'is-not' || row.op === 'not-contains' ? !yes : yes
  }
  function searchMatches(entry, search, library, now = Date.now(), index) {
    if (entry.item?.trashed || invalidSearch(search, library) || !search.conditions.length) return false
    const match = row => conditionMatches(entry, row, library, now, index)
    return search.match === 'any' ? search.conditions.some(match) : search.conditions.every(match)
  }
  function rows(items, library, selection, now = Date.now(), index) {
    if (selection.kind === 'trash') return items.filter(entry => entry.item?.trashed === true)
    const live = items.filter(entry => entry.item?.trashed !== true)
    if (selection.kind === 'collection') {
      const ids = index
        ? (library.showSubcollections === true ? index.recursive : index.direct).get(selection.name) ?? new Set()
        : new Set(memberIds(library, selection.name, library.showSubcollections))
      return live.filter(entry => ids.has(entry.documentId))
    }
    if (selection.kind === 'search') {
      const search = (library.savedSearches ?? []).find(row => row.id === selection.name)
      return search ? live.filter(entry => searchMatches(entry, search, library, now, index)) : []
    }
    if (selection.name === 'unfiled') {
      const filed = new Set(collectionsOf(library).flatMap(row => row.documentIds))
      return live.filter(entry => !filed.has(entry.documentId))
    }
    if (selection.name === 'starred') return live.filter(entry => entry.item?.starred === true)
    if (['unread', 'reading', 'read'].includes(selection.name)) return live.filter(entry => entry.item?.status === selection.name)
    return live
  }
  function filter(items, { status = '', tags = [], query = '' } = {}) {
    const needle = lower(query)
    return items.filter(entry => (!status || entry.item?.status === status)
      && tags.every(tag => (entry.item?.tags ?? []).some(value => lower(value) === lower(tag)))
      && (!needle || [entry.title, entry.pdfName, ...(entry.authors ?? []), entry.year, entry.pdfPath, entry.markdownPath, ...(entry.item?.tags ?? [])].some(value => lower(value).includes(needle))))
  }
  return { lower, collection, collectionsOf, descendants, memberIds, memberIndex, path, tree, nameOf, validateCollection, operators, validateSearch, invalidSearch, searchMatches, rows, filter }
}
