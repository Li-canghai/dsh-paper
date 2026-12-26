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
import { sanitizeStemInput } from './rename.js'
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

// Use the original identity resolver for names, paths, prefixes and ambiguity. Only complete IDs
// can be narrowed without looking at competing records; a miss must never fall back to a title.
function candidates(store, references) {
  const ids = [...new Set(references.map(normalizeReference).filter(Boolean).map(id => id.toLowerCase()))]
  const rows = ids.every(id => DOCUMENT_ID_PATTERN.test(id)) ? ids.map(id => store.get(id)).filter(Boolean) : store.all()
  return rows.map(paperRow)
}

function paperRow(row) {
  return typeof row.year === 'number' ? { ...row, year: String(row.year) } : row
}

// Only expose schema-approved publication facts. In particular a missing year must not become
// an explicit undefined property when createLibraryTool merges these fields into its receipt.
function metadataOf(row) {
  const { year, etal, metadataSources } = paperRow(row)
  return { year: typeof year === 'string' ? year : '', etal, bibliography: effectiveBibliography(row),
    metadataSources: metadataSourcesOf(metadataSources) }
}

function nextLibrary(store) {
  const tool = createLibraryTool({
    list: request => {
      const page = store.list(request)
      return { ...page, items: page.items.map(paperRow) }
    },
    viewFor: args => {
      const refs = [args.paper, ...(Array.isArray(args.papers) ? args.papers : [])]
      const items = args.action.trim() === 'tags' ? store.all() : candidates(store, refs)
      return { library: store.library(), items }
    },
    // Do not invoke citationMetadataWithDisk: originals and metadata are independent of legacy paths.
    metadataOf: id => metadataOf(store.get(id)),
    run: request => {
      const { action, documentIds: ids, starred, pinned, status, tag } = request
      if (action === 'rename') {
        const result = sanitizeStemInput(request.name)
        if (!result.ok) throw new Error('名字为空、无效或过长。')
        const pdfName = result.stem + '.pdf'
        store.rename(ids[0], pdfName, request.expectedVersion)
        return { ok: true, items: [store.get(ids[0])], notice: '库内显示名已更新为「' + pdfName + '」，原件未改动。' }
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
  properties.collection.description = 'list 按集合名或「父 / 子」全路径筛选。'
  properties.pinned.description = 'pin 动作是否置顶（默认 true），不能用于筛选。'
  return restrict(tool, ['list', 'get', 'tags', 'collections', 'rename', ...ITEM_WRITES], keys,
    '独立库：分页查论文、标签和集合，修改条目。rename 只改库内显示名，trash 可还原。用 Paper_read notes 读笔记。')
}

function nextRead(store, mergeReaderBlocks) {
  const tool = createReadTool({
    papersFor: refs => candidates(store, refs),
    search: request => searchWith(request, normalized => store.search(normalized)),
    read: request => store.withReader(request.documentId, data => {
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
      const snapshot = store.withReader(id, ({ blocks, version, annotations }) => ({
        version, threads: annotations().threads, blockIds: blocks.map(b => b.id),
        headingIds: visibleHeadingIndexes(blocks).map(index => blocks[index].id),
      }))
      if (!snapshot) return { code: 'PAPER_NOT_FOUND', error: '找不到这篇论文。' }
      return { documentId: id, document: { id, sourceDir, ...snapshot } }
    },
    // Anchor validation, read and compare-and-swap all refer to this invocation's same snapshot.
    targetOf: document => document,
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

export function createNextTools(store, mergeReaderBlocks) {
  return [nextAnnotate(store), nextLibrary(store), nextRead(store, mergeReaderBlocks)]
}
