import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, stat } from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, watch as watchFs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createConcurrencyGate } from './concurrency-gate.js'
import { createLibraryModel } from './library-model.js'
import { yearOf } from './library.js'

const active = new AsyncLocalStorage()
// 供测试临时目录清理在 rm 被监听目录前先关闭 watcher（Windows 下未关先删会导致 node:test 挂起）
const activeWatcherEntries = globalThis[Symbol.for('dsh-paper.catalogActiveWatcherEntries')] ??= new Set()
const model = createLibraryModel()
const lower = value => String(value ?? '').trim().toLowerCase().normalize('NFC')
const epoch = value => typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null

const signature = info => info === null ? 'missing' : [info.mtimeMs, info.ctimeMs, info.size].join(':')

/** 投影的 schema 版本。加列就要加一 —— 旧文件会按新 schema 整表重建，见 {@link openCatalog}。 */
const CATALOG_SCHEMA_VERSION = 2

// Keep the legacy projection separate: only the primary installs member_order(collection_id,slot).
// Its WITHOUT ROWID index also carries document_id, so a document-first primary key
// covers the reverse lookup without a third copy of the membership pair.
function catalogTables(primary) {
  return `
  CREATE TABLE IF NOT EXISTS papers (
    document_id TEXT PRIMARY KEY, signature TEXT NOT NULL, identity TEXT NOT NULL,
    value TEXT NOT NULL, status TEXT NOT NULL,
    trashed INTEGER NOT NULL, starred INTEGER NOT NULL, pinned INTEGER NOT NULL,
    added INTEGER, opened INTEGER, year INTEGER,
    pdf_name TEXT NOT NULL, search_text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tags (
    document_id TEXT NOT NULL, tag TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (tag, document_id)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS collection_members (
    collection_id TEXT NOT NULL, document_id TEXT NOT NULL,
    PRIMARY KEY (${primary ? 'document_id, collection_id' : 'collection_id, document_id'})) WITHOUT ROWID;
  ${primary ? '' : 'CREATE INDEX IF NOT EXISTS members_by_document ON collection_members(document_id);'}
  CREATE INDEX IF NOT EXISTS papers_added ON papers(trashed, pinned, added);
  CREATE INDEX IF NOT EXISTS papers_opened ON papers(trashed, pinned, opened);
  CREATE INDEX IF NOT EXISTS papers_year ON papers(trashed, pinned, year);
  CREATE INDEX IF NOT EXISTS papers_status ON papers(trashed, status);
  CREATE INDEX IF NOT EXISTS tags_by_document ON tags(document_id);`
}

export const CATALOG_TABLES = catalogTables(false)
export const PRIMARY_CATALOG_TABLES = catalogTables(true)

/**
 * 打开投影库并把版本校验做完。**这一段失败 = 盘上那份用不了**，由 {@link useDatabase} 删掉重建。
 *
 * 🔴 版本 0 是**建了文件却没建表**的残留（写入中断、磁盘满、首次创建时被杀），不是「更新的版本」：
 * 旧口径只认 1，于是这种文件让每一次文库请求都 500，用户只能手工删。
 * `search-database.js` 对同一件事的处理是「0 也接受」，这里跟上。
 *
 * 🔴 版本 1 是**没有 `year` 列**的上一代投影（年份排序加列时升到 2）。旧文件在写模式下必须先
 * 整表重建：`CREATE TABLE IF NOT EXISTS` 对已存在的表是空操作，直接盖一个 `user_version=2`
 * 会留下一张「版本是新的、列是旧的」的表，之后每次写入都报 `no such column: year` ——
 * 而这正是投影该被重建的信号被自己抹掉了。
 */
async function openCatalog(path, write) {
  const { DatabaseSync } = await import('node:sqlite')
  let db
  try {
    db = new DatabaseSync(path, { readOnly: !write })
    db.exec('PRAGMA busy_timeout=1000')
    if (write) {
      const stale = db.prepare('PRAGMA user_version').get().user_version
      // 旧口径（0 空壳 / 1 无 year 列）一律整表重建；比当前版本新的留给下面那条检查抛错，
      // 由 useDatabase 删掉重建（降级安装时盘上那份不认识，也不该被就地改写）。
      if (stale < CATALOG_SCHEMA_VERSION) {
        db.exec(`DROP TABLE IF EXISTS papers; DROP TABLE IF EXISTS tags;
          DROP TABLE IF EXISTS collection_members; DROP TABLE IF EXISTS metadata;`)
      }
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        ${CATALOG_TABLES}
        PRAGMA user_version=${CATALOG_SCHEMA_VERSION};`)
    }
    // 空壳（0）与上一代（1，没有 year 列）：写模式下已整表重建；只读模式下走删掉重建那一支。
    // 更大的数字是更新的版本，同样当作「盘上那份不能用」。
    if (db.prepare('PRAGMA user_version').get().user_version !== CATALOG_SCHEMA_VERSION) throw new Error('Unsupported library catalog version')
  } catch (error) {
    try { db.close() } catch {}
    throw error
  }
  return db
}

/**
 * 一个短事务。所有异步的源读取都在这个调用**之前**完成。
 *
 * 🔴 投影是**可重建的派生缓存**，所以盘上那份读不出来时不许把错误抛给调用方：
 * 它会让 /library 整页 500 且无法自愈（用户只能自己去 runtime/dsh-paper/index/ 删文件）。
 * 损坏（截断、非 SQLite、表缺失）与版本不符都在这里换成「删掉重建一次」。
 * 重建再失败才是真错误 —— 那说明不是这份文件的问题。
 */
async function useDatabase(root, write, operation) {
  const inherited = active.getStore()
  if (inherited?.root === root) return operation(inherited.db)
  const path = join(root, 'index', 'catalog.sqlite')
  await mkdir(dirname(path), { recursive: true })
  const run = async () => {
    // 盘上没有这份投影：先以写模式建一次（建表 + 版本号）再读，否则只读打开会因文件缺失失败。
    // 🔴 这一段必须**在 run 内**：重建时刚被 removeCatalog 删掉，重试要能自己把它建回来。
    if (!write) {
      const { existsSync } = await import('node:fs')
      if (!existsSync(path)) await useDatabase(root, true, async () => {}).catch(() => {})
    }
    const db = await openCatalog(path, write)
    let transaction = false
    try {
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
      transaction = true
      const result = await active.run({ root, db, write }, () => operation(db))
      db.exec('COMMIT')
      transaction = false
      return result
    } catch (error) {
      if (transaction) try { db.exec('ROLLBACK') } catch {}
      throw error
    } finally { db.close() }
  }
  try {
    return await run()
  } catch (error) {
    // 只重建一次：再来一遍还是坏，那就是真故障，不能无限重试。
    if (write) throw error
    await removeCatalog(path)
    return run()
  }
}

/** 删掉盘上那份投影。它是派生缓存，没有任何用户内容。 */
async function removeCatalog(path) {
  const { rm } = await import('node:fs/promises')
  for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true }).catch(() => {})
}

// Scope prepared statements to one write batch, never across databases or transactions.
export function catalogWriter(db) {
  const save = db.prepare(`INSERT OR REPLACE INTO papers
    (document_id, signature, identity, value, status, trashed, starred, pinned, added, opened, year,
     pdf_name, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  let clear, insert
  return (entry, source, identity, replaceTags = true) => {
    const item = entry.item ?? {}
    const search = [entry.pdfName, entry.title, entry.year, entry.pdfPath, entry.markdownPath,
      ...(entry.authors ?? []), ...(item.tags ?? [])].map(lower).join('\n')
    save.run(entry.documentId, source, identity, JSON.stringify(entry), item.status || 'unread',
      item.trashed === true ? 1 : 0, item.starred === true ? 1 : 0, item.pinned === true ? 1 : 0,
      epoch(item.added), epoch(item.lastOpened), yearOf(entry.year), entry.pdfName ?? '', search)
    if (!replaceTags) return
    clear ??= db.prepare('DELETE FROM tags WHERE document_id=?')
    clear.run(entry.documentId)
    if (!item.tags?.length) return
    insert ??= db.prepare('INSERT INTO tags(document_id, tag) VALUES (?, ?)')
    for (const tag of new Set(item.tags.map(lower))) insert.run(entry.documentId, tag)
  }
}

export function storeCatalogRow(db, entry, source, identity) {
  catalogWriter(db)(entry, source, identity)
}

/**
 * 集合引用 → 集合 id。路由层拿到的是用户在面板里点的那个引用（id、短名或「父 / 子」全路径），
 * 而 memberIds 只认 id。放这里解析，是因为库的形状（collections/name/parentId）只有 model 知道。
 *
 * 解析不出来返回 undefined —— 调用方据此返回空集，而不是拿名字当 id 去查出一堆空的。
 */
export function collectionIdOf(library, reference) {
  const wanted = String(reference ?? '').trim()
  if (wanted === '') return undefined
  const rows = model.collectionsOf(library)
  if (rows.some(row => row.id === wanted)) return wanted
  const exact = rows.filter(row => model.path(library, row.id) === wanted)
  if (exact.length === 1) return exact[0].id
  const names = rows.filter(row => row.name === wanted)
  return names.length === 1 ? names[0].id : undefined
}

export function compile(request, library, { count = false } = {}) {
  const where = ['trashed=?']
  const params = [request.trashed === true ? 1 : 0]
  if (request.includeTrashed === true) { where.shift(); params.shift() }
  const ids = (list, negate = false) => {
    if (list.length === 0) { if (!negate) where.push('0'); return }
    // 大批次显式范围与注入列表也可能超出 SQLite 的绑定上限。集合仍直接查成员表。
    if (list.length > 512) {
      where.push(`document_id ${negate ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(?))`)
      params.push(JSON.stringify(list))
      return
    }
    where.push(`document_id ${negate ? 'NOT IN' : 'IN'} (${list.map(() => '?').join(',')})`)
    params.push(...list)
  }
  /**
   * 集合（含子集合）的成员 → SQL 子查询。
   *
   * 🔴 **不能把成员摊成参数**：一万篇全在一个集合里就是一万个 `?`，SQLite 在 32767 处直接
   * 报错。子查询只传集合 id —— 参数个数与库大小无关。
   */
  const withinCollections = (reference, negate = false) => {
    const root = collectionIdOf(library, reference)
    const wanted = root === undefined ? [] : model.descendants(library, root)
    if (wanted.length === 0) { if (!negate) where.push('0'); return }
    where.push(`document_id ${negate ? 'NOT IN' : 'IN'} (SELECT document_id FROM collection_members WHERE collection_id IN (${wanted.map(() => '?').join(',')}))`)
    params.push(...wanted)
  }
  const selection = request.selection ?? { kind: 'view', name: 'all' }
  if (selection.kind === 'collection') withinCollections(collectionIdOf(library, selection.name) ?? selection.name)
  else if (selection.kind === 'trash') { const at = where.indexOf('trashed=?'); if (at >= 0) { where[at] = 'trashed=1'; params.splice(at, 1) } }
  else if (['unread', 'reading', 'read'].includes(selection.name)) { where.push('status=?'); params.push(selection.name) }
  else if (selection.name === 'starred') where.push('starred=1')
  else if (selection.name === 'unfiled') where.push('document_id NOT IN (SELECT document_id FROM collection_members)')
  if (request.injected === true) ids(request.injectedIds ?? [])
  if (Array.isArray(request.documentIds)) ids(request.documentIds)
  if (request.status) { where.push('status=?'); params.push(request.status) }
  if (request.starred === true) where.push('starred=1')
  if (request.tag) { where.push('document_id IN (SELECT document_id FROM tags WHERE tag=?)'); params.push(lower(request.tag)) }
  for (const tag of request.tags ?? []) {
    where.push('document_id IN (SELECT document_id FROM tags WHERE tag=?)'); params.push(lower(tag))
  }
  if (request.unfiled === true) where.push('document_id NOT IN (SELECT document_id FROM collection_members)')
  if (lower(request.query)) { where.push('instr(search_text, ?) > 0'); params.push(lower(request.query)) }
  return { where: where.join(' AND ') || '1', order: catalogOrder(request.order), params, count }
}

// Reverse every key together, including the missing-year flag and the final tie-breaker.
export function catalogOrder(order, reverse = false) {
  // 🔴 排序键里**不能出现表达式**。曾经写成 `pinned DESC, (added IS NULL), added DESC, document_id`，
  // 那句 `(added IS NULL)` 让 SQLite 无法用 papers_added 索引消掉排序：它先把整个筛选面的 9900 行
  // 装进临时 B 树排完，再取 50 行。万篇实测首页 15ms、深翻 43ms，删掉后是 0ms / 5ms。
  // 而 `ORDER BY added DESC` 里 NULL **本来就排最后**（SQLite 的 NULL 是最小值，DESC 下垫底），
  // 那条表达式与它完全同义 —— 删的是冗余，不是语义。
  // 年份两支：降序与其它时间列同形（NULL 在 DESC 下本来垫底，缺年份自然排最后）；
  // 升序要「缺年份仍然排最后」，只能带上 `year IS NULL` 这个表达式 —— 它让 SQLite 无法
  // 直接走 papers_year 索引消排序（与上面那条注释同一个代价），只在用户真的选了升序时才付。
  const asc = reverse ? ' DESC' : ''
  const desc = reverse ? '' : ' DESC'
  const middle = order === 'title' ? `pdf_name COLLATE NOCASE${asc}`
    : order === 'year-desc' ? `year${desc}`
      : order === 'year-asc' ? `year IS NULL${asc}, year${asc}`
        : `${order === 'opened' ? 'opened' : 'added'}${desc}`
  return `pinned${desc}, ${middle}, document_id${asc}`
}

function conditionMatches(entry, condition, library, now) {
  const item = entry.item ?? {}
  let result
  if (condition.field === 'collection') result = model.memberIds(library, condition.value, condition.recursive).includes(entry.documentId)
  else if (condition.field === 'tag') result = (item.tags ?? []).some(tag => lower(tag) === lower(condition.value))
  else if (condition.field === 'status') result = item.status === condition.value
  else if (condition.field === 'starred') result = (item.starred === true) === condition.value
  else if (condition.field === 'added' || condition.field === 'lastOpened') {
    const date = Date.parse(item[condition.field])
    if (!Number.isFinite(date)) return false
    result = condition.op === 'last-days' ? date <= now && date >= now - condition.value * 86400000
      : date >= Date.parse(condition.value[0]) && date <= Date.parse(condition.value[1])
        + (/^\d{4}-\d{2}-\d{2}$/.test(condition.value[1]) ? 86399999 : 0)
  } else if (condition.field === 'year') {
    if (!entry.year) return false
    const year = Number(entry.year)
    result = condition.op === 'between' ? year >= Number(condition.value[0]) && year <= Number(condition.value[1])
      : year === Number(condition.value)
  } else {
    const value = condition.field === 'authors' ? (entry.authors ?? []).join(' ') : entry.title || entry.pdfName || ''
    result = condition.op.includes('contains') ? lower(value).includes(lower(condition.value)) : lower(value) === lower(condition.value)
  }
  return condition.op === 'is-not' || condition.op === 'not-contains' ? !result : result
}

function savedSearchMatches(entry, selection, library, now) {
  const search = (library.savedSearches ?? []).find(row => row.id === selection.name)
  if (!search || !search.conditions.length) return false
  const matches = row => conditionMatches(entry, row, library, now)
  return search.match === 'any' ? search.conditions.some(matches) : search.conditions.every(matches)
}

const savedText = {
  title: "catalog_fold(coalesce(nullif(json_extract(value, '$.title'), ''), pdf_name))",
  authors: "catalog_fold((SELECT group_concat(value, ' ') FROM json_each(papers.value, '$.authors')))",
}

// Saved searches use the same indexed fields as the regular catalog. Text folding
// is shared with the JS matcher (SQLite lower() only handles ASCII).
export function compileSaved(search, library, now, projected = false) {
  if (!search || model.invalidSearch(search, library)) return { where: '0', params: [] }
  const params = []
  const terms = search.conditions.map(({ field, op, value, recursive }) => {
    const negative = op === 'is-not' || op === 'not-contains'
    let test
    if (field === 'collection') {
      const ids = recursive ? model.descendants(library, value) : [value]
      params.push(JSON.stringify(ids))
      test = 'document_id IN (SELECT document_id FROM collection_members WHERE collection_id IN (SELECT value FROM json_each(?)))'
    } else if (field === 'tag') {
      params.push(lower(value))
      test = 'document_id IN (SELECT document_id FROM tags WHERE tag=?)'
    } else if (field === 'status' || field === 'starred') {
      params.push(field === 'starred' ? Number(value) : value)
      test = field + '=?'
    } else if (field === 'added' || field === 'lastOpened') {
      const column = field === 'added' ? 'added' : 'opened'
      if (op === 'last-days') params.push(now - value * 86400000, now)
      else params.push(Date.parse(value[0]), Date.parse(value[1]) + (/^\d{4}-\d{2}-\d{2}$/.test(value[1]) ? 86399999 : 0))
      test = column + ' BETWEEN ? AND ?'
    } else if (field === 'year') {
      if (op === 'between') params.push(...value.map(Number))
      else params.push(Number(value))
      test = op === 'between' ? 'year BETWEEN ? AND ?' : 'year=?'
    } else {
      const text = projected ? field : savedText[field]
      params.push(lower(value))
      test = op.includes('contains') ? `instr(${text}, ?) > 0` : `${text} = ?`
    }
    return negative ? `NOT (${test})` : `(${test})`
  })
  return { where: '(' + terms.join(search.match === 'any' ? ' OR ' : ' AND ') + ')', params }
}

// A search can bind 50 values. Bound both parameters and result columns per statement.
// LIMIT/OFFSET keeps SQLite from flattening the subquery and folding the same field
// for every predicate. The coroutine only needs the current paper's folded text.
function countTextSearches(db, queries, counts) {
  for (let i = 0; i < queries.length; i += 16) {
    const batch = queries.slice(i, i + 16)
    const fields = new Set(batch.flatMap(q => q.fields))
    const columns = [...fields].map(field => `${savedText[field]} AS ${field}`)
    const totals = batch.map((q, j) => `COUNT(*) FILTER (WHERE ${q.where}) AS n${j}`)
    // The year index can scatter lookups across the whole table when most rows are live.
    const scan = counts.all > counts.trashed ? 'NOT INDEXED' : ''
    const row = db.prepare(`SELECT ${totals.join(', ')} FROM (
      SELECT ${columns.join(', ')} FROM papers ${scan} WHERE trashed=0 LIMIT -1 OFFSET 0
    )`).get(...batch.flatMap(q => q.params))
    batch.forEach((q, j) => { q.count = row['n' + j] })
  }
}

export function registerCatalogFunctions(db) {
  db.function('catalog_fold', { deterministic: true }, lower)
}

// In a nested tree the same paper can occur in a parent and several descendants.
// Group identical membership lists to avoid allocating a JS row per paper. Order
// differences only split groups; each ancestor still counts once per filed paper.
function collectionCounts(db, collections, visible, total) {
  const counts = new Map()
  if (!collections.some(row => row.parentId != null)) {
    // Each (collection, document) is unique. The NULL group is unfiled.
    for (const row of db.prepare(`SELECT collection_id, COUNT(*) AS n FROM papers
      LEFT JOIN collection_members USING(document_id) WHERE ${visible} GROUP BY collection_id`).iterate()) {
      counts.set(row.collection_id, row.n)
    }
    return counts
  }
  const parents = new Map(collections.map(row => [row.id, row.parentId]))
  const seen = new Map()
  let filed = 0
  const groups = db.prepare(`SELECT ids, COUNT(*) AS n FROM (
    SELECT json_group_array(collection_id) AS ids FROM collection_members
    JOIN papers USING(document_id) WHERE ${visible} GROUP BY collection_members.document_id
  ) GROUP BY ids`)
  groups.setReturnArrays?.(true)
  for (const row of groups.iterate()) {
    const ids = row[0] ?? row.ids, n = row[1] ?? row.n
    filed += n // Also a unique stamp for this group, since n is positive.
    for (let id of JSON.parse(ids)) {
      while (parents.has(id) && seen.get(id) !== filed) {
        seen.set(id, filed)
        counts.set(id, (counts.get(id) ?? 0) + n)
        id = parents.get(id)
      }
    }
  }
  counts.set(null, total - filed)
  return counts
}

export function catalogFacets(db, library, now, savedPlan, reuse = {}) {
  const viewKeys = ['all', 'unread', 'reading', 'read', 'starred', 'trashed']
  const collections = model.collectionsOf(library)
  const savedSearches = library.savedSearches ?? []
  // 🔴 回收站要按 `kind:'trash'` 编译，不能写 `{kind:'view', name:'trashed'}`：
  // `compile` 只认前者，后者会一路落到默认的 `trashed=0` —— 数出来的是**未回收**篇数，
  // 于是「回收站 (0)」永远不动，而它看起来完全正常（是个合理数字）。
  const planOf = name => name === 'trashed'
    ? compile({ selection: { kind: 'trash', name: 'trash' } }, library)
    : compile({ selection: { kind: 'view', name } }, library)
  const countOf = key => db.prepare('SELECT COUNT(*) AS count FROM papers WHERE ' + key.where).get(...key.params).count
  const counts = reuse.counts ?? {}
  if (!reuse.counts) viewKeys.forEach(name => { counts[name] = countOf(planOf(name)) })
  const scopes = {}
  const noMembers = !reuse.scopes && !db.prepare('SELECT 1 FROM collection_members LIMIT 1').get()
  // With mostly live papers, probe the document ID index (which also carries rowid)
  // and exclude hidden rowids in this snapshot. Keep the join: a dangling tag or
  // membership must not count. When trash dominates, start with visible papers.
  const visible = counts.trashed < counts.all
    ? 'papers.rowid NOT IN (SELECT rowid FROM papers WHERE trashed IS NOT 0)' : 'trashed=0'
  const grouped = !noMembers && !reuse.scopes && collections.length > 1
    ? collectionCounts(db, collections, visible, counts.all) : null
  for (const row of collections) {
    const key = 'collection:' + row.id
    // Whitespace in legacy IDs must still go through collectionIdOf.
    if (noMembers) scopes[key] = 0
    else if (grouped && row.id === row.id.trim()) scopes[key] = grouped.get(row.id) ?? 0
    else scopes[key] = reuse.scopes?.[key] ?? countOf(compile({ selection: { kind: 'collection', name: row.id } }, library))
  }
  if (savedPlan) {
    const text = []
    const results = savedSearches.map(row => {
      const key = 'search:' + row.id
      if (reuse.searches?.[key] !== undefined && !row.conditions.some(c => c?.op === 'last-days')) {
        return { key, count: reuse.searches[key] }
      }
      // Keep mixed searches on their own plans so selective predicates can use indexes.
      const shared = savedPlan === compileSaved && row.conditions.every(c => c?.field === 'title' || c?.field === 'authors')
      const q = savedPlan(row, library, now, shared)
      if (shared && q.where !== '0') {
        const pending = { key, ...q, fields: row.conditions.map(c => c.field) }
        text.push(pending)
        return pending
      }
      return { key, count: countOf({ where: 'trashed=0 AND ' + q.where, params: q.params }) }
    })
    countTextSearches(db, text, counts)
    // Preserve search order, including last-wins scope keys in legacy shelves.
    for (const { key, count } of results) scopes[key] = count
  } else {
    // 保存搜索的条件存在 JSON 里（含「最近 N 天」「年份区间」这类），compile 翻不成 SQL，
    // 所以 SQL 只做 trashed 粗筛，精确匹配交给 savedSearchMatches。
    // 🔴 候选行**只取一次**、所有保存搜索共用 —— 否则「几个保存搜索就扫几遍全库」。
    if (savedSearches.length > 0) {
      const candidates = db.prepare('SELECT value FROM papers WHERE trashed=0').all().map(row => JSON.parse(row.value))
      for (const row of savedSearches) {
        const selection = { kind: 'search', name: row.id }
        scopes['search:' + row.id] = candidates.filter(value => savedSearchMatches(value, selection, library, now)).length
      }
    }
  }
  if (noMembers) scopes['view:unfiled'] = counts.all
  else if (grouped) scopes['view:unfiled'] = grouped.get(null) ?? 0
  else scopes['view:unfiled'] = reuse.scopes?.['view:unfiled']
    ?? countOf(compile({ selection: { kind: 'view', name: 'unfiled' } }, library))
  const recent = db.prepare(`SELECT value FROM papers
    WHERE trashed=0 AND opened IS NOT NULL ORDER BY pinned DESC, opened DESC LIMIT 8`).all().map(row => JSON.parse(row.value))
  // A 64-byte ID takes about 80 bytes in the document index. Beyond roughly
  // 24k papers that index no longer fits SQLite's default 2 MiB cache. Unary +
  // keeps NOCASE but lets SQLite use document order instead of scanning by tag
  // and repeatedly seeking across the index. This is only a planner hint.
  const tagKey = counts.all + counts.trashed > 24 * 1024 ? '+tag' : 'tag'
  const tags = reuse.tags ?? (db.prepare('SELECT 1 FROM tags LIMIT 1').get()
    ? db.prepare(`SELECT tag, COUNT(*) AS count FROM tags JOIN papers USING(document_id)
      WHERE ${visible} GROUP BY ${tagKey} ORDER BY ${tagKey}`).all() : [])
  return { recent, tags, counts, scopes }
}

/** Rebuildable list-facing projection, never the authority of user-owned JSON. */
export function createLibraryCatalog({ root, documents, entry, libraryPath }) {
  const queue = createConcurrencyGate(1)
  let generation = 0
  let watchers = []
  const archiveShardDirs = new Map()
  let unsubscribe = () => {}
  let currentToken = null
  let stopped = false
  let started = false
  const invalidate = () => { generation += 1 }
  /**
   * 已同步到哪一代。`invalidate()` 是唯一的推进方式（文件监听、显式失效），
   * 所以「代数没动 = 投影仍与源一致」是可证明的，不需要每页再对全库做一遍 stat。
   *
   * 🔴 万篇实测：不短路时每翻一页要为 10000 篇各做 2 次 stat，首页 2.0 s；
   * 短路后是同一代内的直接返回。**不动时间、不猜**，只在代数真的没变时跳。
   */
  let syncedGeneration = -1
  let syncedLibrary = null
  let facetsCache = null
  async function synchronize({ force = false } = {}) {
    if (stopped) throw new Error('Library catalog is stopped')
    const wanted = generation
    // 只在**进程内**已同步到当前代时短路；force 与换代都照旧走完整比对。
    if (!force && syncedLibrary !== null && syncedGeneration === wanted) {
      return { changed: 0, library: syncedLibrary }
    }
    return queue.run(async () => {
      const records = await documents()
      const library = await entry.library()
      const stored = await useDatabase(root, false, db => new Map(
        db.prepare('SELECT document_id, identity, signature FROM papers').all().map(row => [row.document_id, row])))
      const present = new Set()
      const writes = []
      /**
       * 每篇两次 stat（条目 + 正文），**并发取**而不是逐篇 await。
       *
       * 🔴 逐篇串行时一万篇是两万次排队往返，冷启动实测 7.6 s —— 而它决定「刚导入一批论文后
       * 第一次打开文库要等多久」。这与检索侧的 `sourceFingerprintsOf` 是同一个问题，
       * 那里并发后从 1325 ms 降到 78 ms。有界并发不是可选项：一万篇一次性全发出去会撞句柄上限。
       */
      const probe = async raw => {
        if (typeof raw?.id !== 'string' || raw.id === '') return null
        const info = entry.metadata(raw)
        const identity = JSON.stringify(info?.identity ?? {})
        const item = info.itemPath === '' ? null : await stat(info.itemPath).catch(() => null)
        const markdown = info.readDocument?.markdownPath === '' || typeof info.readDocument?.markdownPath !== 'string'
          ? null : await stat(info.readDocument.markdownPath).catch(() => null)
        const source = { item: signature(item), markdown: signature(markdown) }
        return { raw, info, identity, fingerprint: JSON.stringify(source) }
      }
      const probed = new Array(records.length)
      let next = 0
      const worker = async () => {
        while (next < records.length) {
          const at = next
          next += 1
          probed[at] = await probe(records[at])
        }
      }
      await Promise.all(Array.from({ length: Math.min(64, records.length || 1) }, worker))
      // 指纹比对保持**原来的顺序**：writes 的顺序决定投影写入顺序，换掉会让同一批数据
      // 产出不同的插入次序，也就让「同样的输入得到同样的库」这条不再成立。
      for (const found of probed) {
        if (found === null) continue
        const { raw, info, identity, fingerprint } = found
        present.add(raw.id)
        const previous = stored.get(raw.id)
        if (!force && previous?.identity === identity && previous?.signature === fingerprint) continue
        writes.push({ identity, fingerprint, row: await entry.read(raw, info) })
      }
      const removed = [...stored.keys()].filter(id => !present.has(id))
      const changed = await useDatabase(root, true, async db => {
        for (const id of removed) db.prepare('DELETE FROM papers WHERE document_id=?').run(id)
        for (const row of writes) storeCatalogRow(db, row.row, row.fingerprint, row.identity)
        // 集合归属也是投影：库级文件一变就整表重写（集合数远小于篇数，全量写比增量对账便宜）。
        db.prepare('DELETE FROM collection_members').run()
        const member = db.prepare('INSERT OR IGNORE INTO collection_members(collection_id, document_id) VALUES (?,?)')
        for (const collection of model.collectionsOf(library)) {
          for (const documentId of new Set(collection.documentIds ?? [])) member.run(collection.id, documentId)
        }
        db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run('generation', String(wanted))
        return writes.length + removed.length
      })
      syncedGeneration = wanted
      syncedLibrary = library
      return { changed, library }
    })
  }

  function sortRows(rows, order) {
    const compare = (left, right) => {
      if (order === 'title') return String(left.pdfName ?? '').localeCompare(String(right.pdfName ?? ''), 'zh')
      // 与 SQL 那一支同一条规则：缺年份恒排最后（升序也不例外），置顶仍在最前。
      if (order === 'year-desc' || order === 'year-asc') {
        const a = yearOf(left.year)
        const b = yearOf(right.year)
        if (a === null && b === null) return 0
        if (a === null) return 1
        if (b === null) return -1
        return order === 'year-asc' ? a - b : b - a
      }
      const a = epoch(left.item?.[order === 'opened' ? 'lastOpened' : 'added'])
      const b = epoch(right.item?.[order === 'opened' ? 'lastOpened' : 'added'])
      if (a === null && b === null) return 0
      if (a === null) return 1
      if (b === null) return -1
      return b - a
    }
    return [...rows].sort((left, right) => Number(right.item?.pinned === true) - Number(left.item?.pinned === true)
      || compare(left, right))
  }

  async function view(request = {}) {
    const { library } = await synchronize()
    const saved = request.selection?.kind === 'search'
    if (saved) {
      const query = compile({ ...request, selection: undefined, collectionId: undefined }, library)
      const result = await useDatabase(root, false, db => {
        let rows = db.prepare('SELECT value FROM papers WHERE ' + query.where).all(...query.params).map(row => JSON.parse(row.value))
        rows = sortRows(rows.filter(row => savedSearchMatches(row, request.selection, library, request.now ?? Date.now())), request.order)
        if (request.collectionId !== undefined) {
          const ids = new Set(model.memberIds(library, collectionIdOf(library, request.collectionId) ?? request.collectionId, true))
          rows = rows.filter(row => ids.has(row.documentId))
        }
        return { rows, total: rows.length }
      })
      const offset = request.all === true ? 0 : Math.max(0, Math.floor(request.offset > 0 ? request.offset : 0))
      const limit = request.all === true ? result.total : Math.max(1, Math.min(400, Math.floor(request.limit > 0 ? request.limit : 20)))
      // 左栏要在选中一个保存搜索之后**照旧**显示各视图/集合的篇数与最近阅读 ——
      // 这些数不属于「当前页」，两个分支因此给同一份附加数据。
      return { items: result.rows.slice(offset, offset + limit), total: result.total, library,
        ...(request.lite === true ? {} : await facetsOf(library, request.now ?? Date.now())), paged: true }
    }
    const query = compile(request, library)
    const result = await useDatabase(root, false, db => {
      const total = db.prepare('SELECT COUNT(*) AS count FROM papers WHERE ' + query.where).get(...query.params).count
      const offset = request.all === true ? 0 : Math.max(0, Math.floor(request.offset > 0 ? request.offset : 0))
      const suffix = request.all === true ? '' : ' LIMIT ' + Math.max(1, Math.min(400, Math.floor(request.limit > 0 ? request.limit : 20))) + ' OFFSET ' + offset
      const rows = db.prepare(`SELECT value FROM papers WHERE ${query.where} ORDER BY ${query.order}${suffix}`)
        .all(...query.params).map(row => JSON.parse(row.value))
      return { rows, total }
    })
    const rows = request.checkSources === true && typeof entry.sourceExists === 'function'
      ? (await Promise.all(result.rows.map(async row => ((await entry.sourceExists(row.sourceDir)) ? null : row)))).filter(Boolean)
      : result.rows
    return { items: rows, total: result.total, library, ...(request.lite === true ? {} : await facetsOf(library, request.now ?? Date.now())), paged: true }
  }

  /**
   * 左栏要的数：六个视图的篇数、每个集合/保存搜索/未归档的篇数、最近阅读、标签清单。
   *
   * 🔴 这些**不能**从当前页算（一页只有 50 条），也不能让客户端拿全量 items 自己数
   * （那正是这次要消掉的全库读取）。全部在 SQL 里按与列表同一个 compile 数出来，
   * 口径因此不可能与列表分叉。
   *
   * 两个分支（普通筛选 / 保存搜索）共用它：切换保存搜索不该让左栏那一列数字消失。
   *
   * 🔴 **全部查询共用一次连接**。`useDatabase` 每次都会 `new DatabaseSync` 再关掉，
   * 二十来个 COUNT 各开一次连接时，万篇库单这一项就是百毫秒级 —— 实测过。
   */
  async function facetsOf(library, now) {
    // 左栏 facets 只随代数与库配置变化；滚动分页与频繁刷新直接复用，不重复跑几十个 COUNT 和全表 JSON 扫描。
    // 保存搜索里的相对时间条件按 30 秒时间桶刷新，精度足够且避免缓存永久过期。
    const bucket = Math.floor(now / 30000)
    if (facetsCache !== null && facetsCache.generation === generation && facetsCache.library === library && facetsCache.bucket === bucket) return facetsCache.value
    const value = await useDatabase(root, false, db => catalogFacets(db, library, now))
    facetsCache = { generation, library, bucket, value }
    return value
  }

  /**
   * 监听一个源路径的变化 → 推进代数。
   *
   * 🔴 **句柄必须 unref**：`fs.watch` 打开的是宿主进程级的 FSEvent/inotify 句柄，没有 unref 时
   * 它会一直钉住事件循环。实测（最小复现打印 `process._getActiveHandles()`）：`apply()` 跑完后
   * 残留 `FSEvent × 2`，进程因此永不自然退出 —— 在 `node --test` 里表现为整个测试文件跑完
   * 断言却挂住不结束。监听器是**可选的加速层**（丢了只是多一次全量同步），它没有任何理由
   * 要求进程为它续命。
   */
  const archiveDir = join(root, 'archive')
  const SHARD_DIR_RE = /^[0-9a-f]{2}$/

  function removeWatcherEntry(target) {
    watchers = watchers.filter(entry => entry !== target)
    activeWatcherEntries.delete(target)
    for (const [k, v] of archiveShardDirs) if (v === target) archiveShardDirs.delete(k)
  }

  /**
   * 回调式 fs.watch（node:fs 唯一 FSWatcher API）：回调不筛 eventType，rename 与 change 都失效。
   * onEvent 自定义时由它决定如何推进；否则按 filenameFilter 匹配或 filename 为 null 时推进。
   */
  function attachDirWatcher(dirPath, filenameFilter, token, onEvent = null, shardPath = null) {
    let w
    try {
      w = watchFs(dirPath, { persistent: false, encoding: 'utf8' }, (eventType, filename) => {
        if (token.stopped || currentToken !== token) return
        // 监听目录本身已不存在时立即自关，避免 Windows 对已删目录持续刷 rename 事件让循环不排空。
        if (!existsSync(dirPath)) { try { w.close() } catch {}; return }
        if (onEvent !== null) { onEvent(filename); return }
        const name = filename === null || filename === undefined ? null : String(filename)
        if (filenameFilter === null || name === null || filenameFilter.includes(name)) invalidate()
      })
    } catch { return null }
    const entry = { w, token, dirPath, closed: false, catalogStop: stopInternal }
    w.on('close', () => { entry.closed = true; removeWatcherEntry(entry) })
    w.on('error', () => {
      try { w.close() } catch {}
      removeWatcherEntry(entry)
      // 分片 watcher 出错关闭时同步从 archiveShardDirs 移除，后续 sync 才能重新挂上（r3 备注）
      if (shardPath !== null && archiveShardDirs.get(shardPath) === entry) archiveShardDirs.delete(shardPath)
    })
    try { w.unref?.() } catch {}
    if (token.stopped || currentToken !== token) {
      try { w.close() } catch {}
      return null
    }
    watchers.push(entry)
    activeWatcherEntries.add(entry)
    return entry
  }

  function attachShardWatcher(shardPath, token) {
    const entry = attachDirWatcher(shardPath, null, token, filename => {
      if (filename === null || filename === undefined || String(filename).endsWith('.json')) invalidate()
    }, shardPath)
    if (entry !== null) archiveShardDirs.set(shardPath, entry)
  }

  function syncArchiveShardWatchers(token, isInitial) {
    if (token.stopped || currentToken !== token) return
    let entries
    try { entries = readdirSync(archiveDir, { withFileTypes: true }) } catch { return }
    const currentShardPaths = new Set(entries
      .filter(d => d.isDirectory() && SHARD_DIR_RE.test(d.name))
      .map(d => join(archiveDir, d.name)))
    let added = 0
    for (const shardPath of [...currentShardPaths].sort()) {
      if (!archiveShardDirs.has(shardPath)) {
        attachShardWatcher(shardPath, token)
        if (archiveShardDirs.has(shardPath)) added += 1
      }
    }
    for (const [shardPath, entry] of [...archiveShardDirs.entries()]) {
      if (!currentShardPaths.has(shardPath)) {
        try { entry.w.close() } catch {}
        archiveShardDirs.delete(shardPath)
        removeWatcherEntry(entry)
      }
    }
    // 新挂上分片 watcher 后主动失效一次，覆盖根目录发现事件到 watcher 挂载之间的写入窗口
    if (added > 0) invalidate()
  }

  function stopInternal() {
    if (currentToken) currentToken.stopped = true
    stopped = true
    try { unsubscribe() } catch {}
    unsubscribe = () => {}
    for (const entry of watchers) { try { entry.w.close() } catch {} activeWatcherEntries.delete(entry) }
    watchers = []
    archiveShardDirs.clear()
  }

  return {
    view, synchronize, invalidate,
    /**
     * 开始监听源变化（返回内部自 catch 的 Promise，调用方 void 或 await 均可）：
     *  - 本进程写经 onLibraryWrite 即时失效；
     *  - 外部对 library.json、state.json 与 archive/<两位hex>/<id>.json 的改动经目录/分片 watcher 失效；
     *  - 外部直写 library/<id>/*.item.json 不承诺实时失效（仅下一次本进程写、显式 invalidate/synchronize({force:true}) 或重启可见）。
     */
    start(subscribe) {
      stopInternal()
      const token = { stopped: false }
      currentToken = token
      stopped = false
      started = true
      try {
        unsubscribe = typeof subscribe === 'function'
          ? (subscribe(() => { if (!token.stopped && currentToken === token) invalidate() }) ?? (() => {}))
          : () => {}
      } catch { unsubscribe = () => {} }
      // 同步先挂上 root 目录 watcher：start() 返回后调用方/临时目录清理立即可在登记表找到 entry 并触发
      // stopInternal（token.stopped=true），杜绝“清理扫描时表为空、随后异步 mkdir 重建已删目录再挂监听”的竞态。
      try { mkdirSync(root, { recursive: true }) } catch {}
      if (token.stopped || currentToken !== token) return Promise.resolve()
      attachDirWatcher(root, ['library.json', 'state.json'], token)
      return (async () => {
        try {
          await mkdir(archiveDir, { recursive: true })
          if (token.stopped || currentToken !== token) return
          attachDirWatcher(archiveDir, null, token, () => { invalidate(); syncArchiveShardWatchers(token, false) })
          syncArchiveShardWatchers(token, true)
        } catch {
          // mkdir/watch 失败只影响可选加速层，绝不产生 unhandledRejection
        }
      })()
    },
    stop() {
      stopInternal()
    },
  }
}
