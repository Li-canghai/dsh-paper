// Opt-in host: every read and mutation targets one store. No sidecars or legacy route handlers.
import { createAnnotateTool } from './annotate-tool.js'
import { effectiveBibliography, metadataSourcesOf } from './bibliography.js'
import { visibleHeadingIndexes } from './blocks.js'
import { appendThread, answerThread, deleteThread, resolveThreads } from './discussion.js'
import { MAX_TAG_LENGTH } from './library.js'
import { createLibraryTool } from './library-tool.js'
import { buildOutline, parseOutlineFile } from './outline.js'
import { metadataSourceRows } from './paper-metadata.js'
import { createReadTool } from './read-tool.js'
import { resolveMarks } from './reader-store.js'
import { typedName } from './next-rename.js'
import { legacyAddress } from './next-address.js'
import { normalizeBlockId } from './slicing.js'
import { readStructured, searchWith } from './tool-host.js'
import { DOCUMENT_ID_PATTERN, identifyDocument, normalizeReference } from './tool-identity.js'

const ITEM_WRITES = ['star', 'pin', 'status', 'tag', 'untag', 'trash', 'restore']

// The registry may not enforce input enums. Reject unimplemented actions and filters before any IO.
function restrict(tool, actions, keys, description) {
  const { properties } = tool.parameters
  for (const key of Object.keys(properties)) if (!keys.includes(key)) delete properties[key]
  properties.action.enum = actions
  properties.action.description = actions.join(' / ')
  tool.description = description
  const execute = tool.execute
  tool.execute = async (args, exec) => {
    const action = typeof args?.action === 'string' ? args.action.trim() : ''
    const bad = Object.keys(args ?? {}).find(key => !Object.hasOwn(properties, key)
      || (action === 'list' && ['paper', 'papers', 'name', 'pinned'].includes(key)))
    if (!actions.includes(action) || bad !== undefined) {
      return { ok: false, action, code: 'UNSUPPORTED_CAPABILITY',
        notice: '独立库不支持' + (bad !== undefined ? '参数 ' + bad : '动作 ' + action) + '。可用动作：' + actions.join(' / ') }
    }
    return execute(args, exec)
  }
  return tool
}

// Only exact document IDs or old library/<id>/<name>.md links can bypass competing records.
// A path's embedded ID narrows the lookup; it never authorizes matching on its own.
function candidates(store, references) {
  const refs = [...new Set(references.map(normalizeReference).filter(Boolean).map(id => id.toLowerCase()))]
  const ids = new Set(), aliases = new Map()
  let scan = false
  for (const ref of refs) {
    if (DOCUMENT_ID_PATTERN.test(ref)) { ids.add(ref); continue }
    const alias = legacyAddress(ref)
    if (!alias) { scan = true; continue }
    ids.add(alias.id)
    aliases.set(alias.key, ref)
  }
  const rows = scan ? store.all() : [...ids].map(id => store.get(id)).filter(Boolean)
  return rows.map(row => {
    const record = { ...paperRow(row), documentId: row.id }
    if (aliases.size && Array.isArray(row.legacyMarkdownKeys)) {
      record.addressAliases = row.legacyMarkdownKeys.map(key => aliases.get(key)).filter(Boolean)
    }
    return record
  })
}

function paperRow(row) {
  const value = typeof row.year === 'number' ? { ...row, year: String(row.year) } : row
  // A rename changes the catalog label. Keep the title presented to Paper_read,
  // citations and exports aligned unless the user has a distinct metadata title.
  if (!value.title && value.pdfName) return { ...value, title: value.pdfName.replace(/\.pdf$/i, '') }
  return value
}

// Only expose schema-approved publication facts. In particular a missing year must not become
// an explicit undefined property when createLibraryTool merges these fields into its receipt.
function metadataOf(row) {
  const { year, etal, metadataSources } = paperRow(row)
  return { year: typeof year === 'string' ? year : '', etal, bibliography: effectiveBibliography(row),
    metadataSources: metadataSourcesOf(metadataSources) }
}

function nextLibrary(store, host) {
  const tool = createLibraryTool({
    dirExists: host?.dirExists,
    list: async request => {
      if (host && (request.injected || request.unbound)) {
        const selected = request.injected ? host.selected(request.sessionId) : undefined
        let listed
        if (!request.unbound) listed = store.list({ ...request, injected: false, documentIds: selected })
        else {
          const all = [], pageSize = 400
          let total = 0
          do {
            const page = store.list({ ...request, injected: false, unbound: false, documentIds: selected, offset: all.length, limit: pageSize, order: request.order || 'added' })
            total = page.total
            all.push(...page.items)
            if (all.length >= total) break
          } while (all.length % pageSize === 0)
          const available = new Set((await Promise.all(all.map(async row => [row.id, row.sourceDir && await host.dirExists(row.sourceDir)])))
            .filter(([, exists]) => exists).map(([id]) => id))
          const missing = all.filter(row => !available.has(row.id))
          const limit = Math.max(1, Math.min(400, Math.floor(request.limit || 20)))
          const offset = Math.max(0, Math.floor(request.offset || 0))
          listed = { items: missing.slice(offset, offset + limit), total: missing.length, offset, limit, order: store.library().sort, library: store.library(), paged: true }
        }
        return { ...listed, items: listed.items.map(paperRow) }
      }
      const page = store.list(request)
      return { ...page, items: page.items.map(paperRow) }
    },
    viewFor: args => {
      const refs = [args?.paper, ...(Array.isArray(args?.papers) ? args.papers : [])]
      const selected = args?.action?.trim() === 'tags' ? store.all() : candidates(store, refs)
      const injectedIds = args?.action?.trim() === 'list' && args?.injected ? host?.selected(args?.sessionId) : undefined
      return { library: store.library(), items: selected, injectedIds, paged: false }
    },
    // Do not invoke citationMetadataWithDisk: originals and metadata are independent of legacy paths.
    metadataOf: id => metadataOf(store.get(id)),
    run: request => {
      const { action, documentIds: ids, starred, pinned, status, tag } = request
      if (host?.handlers.has(action)) return host.handlers.get(action)(request)
      if (action === 'rename') {
        const result = store.renamePaper(ids[0], typedName(request.name), request.expectedVersion)
        const notice = result.renamed || result.titleUpdated ? '库内显示名已更新为「' + result.pdfName + '」，原件未改动。' : '名字未变，未做改动。'
        return { ok: true, items: [store.get(ids[0])], notice }
      }
      if (!ITEM_WRITES.includes(action)) throw new Error('独立库不支持该写操作。')
      if (action === 'tag' && tag.trim().length > MAX_TAG_LENGTH) throw new Error('标签超过 ' + MAX_TAG_LENGTH + ' 个字符。')
      store.item(ids, { action, starred, pinned, status, tag })
      return { ok: true, items: ids.map(id => store.get(id)), notice: '已更新 ' + ids.length + ' 篇的条目。' }
    },
  })
  const keys = ['action', 'paper', 'papers', 'query', 'status', 'tag', 'collection', 'name', 'starred', 'pinned',
    'order', 'trashed', 'unfiled', 'compact', 'limit', 'offset']
  const { properties } = tool.parameters
  properties.name.description = 'rename 的库内显示名，.pdf 可省略。'
  properties.query.description = 'list 的关键词：篇名、标题、作者、年份或标签的子串；已迁移的 Markdown 或同名 PDF 可用完整旧库路径精确查找。'
  if (host) {
    const supported = new Set(['list','get','tags','collections','rename', ...ITEM_WRITES, ...host.handlers.keys()])
    if (properties.action.enum.some(name => !supported.has(name))) throw new Error('Incomplete library action registration')
    return tool
  }
  properties.collection.description = 'list 按集合名或「父 / 子」全路径筛选。'
  properties.pinned.description = 'pin 动作是否置顶（默认 true），不能用于筛选。'
  return restrict(tool, ['list', 'get', 'tags', 'collections', 'rename', ...ITEM_WRITES], keys,
    '独立库：分页查论文、标签和集合，修改条目。rename 只改库内显示名，trash 可还原。用 Paper_read notes 读笔记。')
}

function nextRead(store, mergeReaderBlocks, host) {
  const tool = createReadTool({
    papersFor: refs => candidates(store, refs),
    search: request => searchWith(request, normalized => store.search(normalized)),
    read: request => request.action === 'page' && host ? host.page(request) : store.withReader(request.documentId, data => {
      const { action } = request
      const { blocks, row } = data
      if (action === 'meta') {
        const { item } = row
        const { etal, bibliography, metadataSources } = metadataOf(row)
        const { version, budget, text } = parseOutlineFile(data.outline)
        return { ok: true, metadata: { blocks: blocks.length, tags: item.tags, starred: item.starred === true,
          ...(etal === true ? { authorsEtal: true } : {}), bibliography, metadataSources: metadataSourceRows(metadataSources),
          outline: { version, budget, truncated: text.includes('…目录已截断') } } }
      }
      if (action === 'outline') {
        const text = blocks.length ? buildOutline(data.markdown, Number.MAX_SAFE_INTEGER, blocks).text : parseOutlineFile(data.outline).text
        return readStructured(request, { blocks, text })
      }
      if (action === 'notes') {
        const notes = data.annotations()
        const ids = new Set(notes.marks.map(mark => mark?.blockId))
        const targets = blocks.filter(block => ids.has(block.id))
        const merged = mergeReaderBlocks(targets, data.translation(targets))
        return { ok: true, marks: resolveMarks(notes, merged), threads: resolveThreads(notes, blocks) }
      }
      if (action === 'translation') {
        return readStructured(request, { blocks, merge: selected => mergeReaderBlocks(selected, data.translation(selected)) })
      }
      return readStructured(request, { blocks })
    }) ?? { ok: false, notice: '找不到这篇论文。' },
  })
  if (host) return tool
  return restrict(tool, ['outline', 'section', 'blocks', 'notes', 'translation', 'meta', 'search', 'audit'],
    Object.keys(tool.parameters.properties).filter(key => key !== 'page' && key !== 'width'),
    '独立库：按 ID、文件名或标题读章节、块、笔记和译文。search 检索原文，命中带 blockId；不提供原页渲染。')
}

function nextAnnotate(store) {
  return createAnnotateTool({
    findPaper: reference => {
      const hit = identifyDocument(candidates(store, [reference]), reference)
      if (!hit.document) return hit
      const { id, sourceDir } = hit.document
      if (hit.document.kind === 'bibliography') return { documentId: id, document: { id, sourceDir } }
      const snapshot = store.withReader(id, ({ blocks, version, annotations }) => ({
        writable: blocks.length > 0,
        version, threads: annotations().threads, blockIds: blocks.map(b => b.id),
        headingIds: visibleHeadingIndexes(blocks).map(index => blocks[index].id),
      }))
      if (!snapshot) return { code: 'PAPER_NOT_FOUND', error: '找不到这篇论文。' }
      return { documentId: id, document: { id, sourceDir, ...snapshot } }
    },
    // Anchor validation, read and compare-and-swap all refer to this invocation's same snapshot.
    targetOf: document => document.writable ? document : '',
    readPayload: ({ threads }) => {
      const ids = new Set(threads.map(thread => thread?.id))
      if (ids.size !== threads.length || [...ids].some(id => typeof id !== 'string' || !id)) {
        throw new Error('边注标识缺失或重复，已停止写入以保留原数据。')
      }
      return { threads }
    },
    writePayload: ({ id, version }, { threads }) => store.edit(id, version, { threads }),
    appendThread, deleteThread,
    answerThread: (payload, input) => {
      const result = answerThread(payload, input)
      // answerThread returns a display projection. Preserve extension fields on the stored thread.
      if (result.found) {
        const index = payload.threads.findIndex(thread => thread.id === input.id)
        const { answer, answeredAt, status } = result.thread
        result.payload.threads[index] = { ...payload.threads[index], answer, answeredAt, status }
      }
      return result
    },
    normalizeBlockId,
    blockIdsOf: ({ blockIds }) => blockIds,
    headingIdsOf: ({ headingIds }) => headingIds,
  })
}

export function createNextTools(store, mergeReaderBlocks, host) {
  return [nextAnnotate(store), nextLibrary(store, host), nextRead(store, mergeReaderBlocks, host)]
}
