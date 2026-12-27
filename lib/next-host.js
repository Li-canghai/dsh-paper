// Extra capabilities are loaded only for a complete, explicitly selected v6 library.
export { editableOriginals } from './next-originals.js'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { buildContextMessage, deliveredPaperState, isProducerSource } from './context.js'
import { createNextBibliography } from './next-bibliography.js'
import { libraryMutation } from './next-library.js'
import { COLLECTION_ACTIONS, runCollection } from './next-collections.js'
import { METADATA_ACTIONS, runMetadata } from './next-metadata.js'
import { createNextPage, verifyOriginal, viewerCopy } from './next-page.js'
import { parseOutlineFile } from './outline.js'
import { pageImageCacheRoot } from './store-paths.js'
export { translationService } from './next-translation-service.js'

function maintenance(store, { target, dryRun, documentIds }) {
  const ids = target === 'index' || !documentIds.length ? store.all().filter(r => r.kind !== 'bibliography').map(r => r.id) : documentIds
  const maintenance = { target, dryRun, count: ids.length }
  if (dryRun) return { ok: true, maintenance, notice: `预览：涉及 ${ids.length} 篇；传 dryRun=false 执行。` }
  if (target === 'index') {
    store.rebuildIndex()
    return { ok: true, maintenance, notice: '已重建全库检索索引。' }
  }
  if (target !== 'outline') throw new Error('未知重建目标。')
  const failures = []
  for (const id of ids) {
    try { store.rebuildOutline(id) } catch (error) {
      if (error.code === 'JOURNAL_COMMIT_PENDING') throw error
      failures.push(id + '：无法重建目录。')
    }
  }
  return { ok: !failures.length, maintenance, failures, notice: `已重建 ${ids.length - failures.length} 篇目录。` }
}

function injectionRef(store, id, selected) {
  const row = store.get(id)
  if (!row) return { documentId: id, error: '论文不在本机文献库', status: 409 }
  if (!selected) return { id }
  // A non-empty marked segment count already proves the Markdown is non-empty.
  const readable = !row.item.trashed && (row.readable || store.withReader(id, r => r.markdown.trim() !== ''))
  if (!readable) return { documentId: id, pdfName: row.pdfName, error: '正文不存在、为空或在回收站，不能注入', status: 409 }
  return { id, expected: row.version }
}

function selection(store, { sessionId, documentIds, action }, validId) {
  if (!validId(sessionId)) throw new Error('注入需要当前会话。')
  const selected = action === 'inject'
  const refs = documentIds.map(id => injectionRef(store, id, selected))
  if (refs.some(r => r.error)) throw new Error('无法注入：请确认每篇都有可读正文且不在回收站。')
  store.select(sessionId, refs, selected)
  return { ok: true, notice: `${selected ? '已注入' : '已取消注入'} ${refs.length} 篇，下一轮生效。` }
}

function sessionRoutes(store, validId, { sweep, json, batchDocumentIds, maxFailures, summarizeProgress, configured }) {
  return (request, url, path, body) => {
    if (path === '/state') {
      sweep()
      const owner = url.searchParams.get('sessionId')
      const queueOnly = url.searchParams.get('queueOnly') === '1'
      const selection = queueOnly ? undefined : validId(owner) ? store.session(owner).value
        : { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] }
      const documents = selection?.documentIds.map(id => store.get(id)).filter(Boolean).map(row => ({
        id: row.id, documentId: row.id, pdfName: row.pdfName, title: row.title, readable: row.readable, available: row.available,
      }))
      const present = configured()
      const { jobs, progress } = store.parseTasks.panel(owner, documents?.map(row => row.id), summarizeProgress)
      const { jobs: translations, ...translationState } = store.translations.panel(owner)
      return json({ storageNext: true, selection, documents, jobs: [...jobs, ...translations], progress, ...translationState, queue: store.parseTasks.queue(),
        mineru: { configured: present, status: present ? 'configured' : 'missing' } })
    }
    const { sessionId, selected } = body
    const remove = path === '/delete'
    if (!validId(sessionId) || (!remove && typeof selected !== 'boolean')) return json({ error: '选择参数无效' }, 400)
    const batch = batchDocumentIds(body)
    if (batch.error) return json({ error: batch.error }, 400)
    const { value, version } = store.session(sessionId)
    const attached = new Set(value.documentIds), desired = new Set(value.desired)
    const accepted = [], rejected = []
    for (const id of batch.ids) {
      const ref = remove && !attached.has(id) ? { documentId: id, error: '论文不在当前会话侧栏' }
        : injectionRef(store, id, !remove && selected)
      if (ref.error) rejected.push(ref)
      else accepted.push(ref)
    }
    if (!accepted.length) return json({ error: rejected[0].error }, remove ? 404 : 409)
    const report = { skipped: rejected.length, failures: rejected.slice(0, maxFailures) }
    if (remove) {
      store.detach(sessionId, accepted.map(ref => ref.id), version)
      return json({ ...report, ok: true, removed: accepted.length })
    }
    const updated = accepted.filter(ref => desired.has(ref.id) !== selected).length
    if (updated) store.select(sessionId, accepted, selected, version)
    return json({ ...report, updated, unchanged: accepted.length - updated, selection: store.session(sessionId).value })
  }
}

function contextMessage(store, session) {
  const desiredIds = store.selected(session.id)
  const deliveredState = deliveredPaperState(session)
  // Resolve only the selected keys. Unchanged injections never open a pack; changed
  // ones materialize their outline on demand, without holding the other outlines.
  const documents = store.contextDocuments([...new Set([...desiredIds, ...deliveredState.active, ...deliveredState.unavailable])])
  for (const [id, doc] of documents) {
    if (doc.unavailable) continue
    const { outline, ...metadata } = doc
    let truncated = false
    documents.set(id, { ...metadata, get outlineText() {
      const { text } = parseOutlineFile(outline())
      truncated = text.includes('…目录已截断')
      return text
    }, get outlineTruncated() { return truncated } })
  }
  return buildContextMessage({ desiredIds, deliveredState, documents, id: randomUUID(),
    contextBudgetBytes: store.preference('settings').value.contextBudgetBytes })
}

export function fullHost(ctx, store, { base, merge, validId, fontDir, mineruCommand, renderPageImages, metadataResolver, legacy, sessions }) {
  const bibliography = createNextBibliography(store, { base, merge })
  const page = createNextPage(store, { ctx, fontDir, pageImageCacheDir: pageImageCacheRoot(store.root), mineruCommand, renderPageImages })
  const handlers = new Map()
  for (const action of COLLECTION_ACTIONS) handlers.set(action, request => runCollection(store, request))
  for (const action of METADATA_ACTIONS) handlers.set(action, request => runMetadata(store, request, { metadataResolver, legacy }))
  for (const action of bibliography.actions) handlers.set(action, bibliography.run)
  for (const action of ['inject', 'uninject']) handlers.set(action, request => selection(store, request, validId))
  handlers.set('rebuild', request => maintenance(store, request))
  // A delivered row is for the sidebar only. Context decisions always follow the active DSH surface.
  ctx.on('session/event', (session, event) => {
    if (!validId(session?.id) || event?.type !== 'user/message' || !isProducerSource(event.data?.source, 'dsh-paper') ||
        !event.data.source.sections?.some(section => section?.name === 'dsh-paper-state')) return
    try {
      const { active, unavailable } = deliveredPaperState({ snapshotEvents: () => [event] })
      store.delivered(session.id, active, unavailable)
    } catch { ctx.logger?.warn('dsh-paper: 无法记录投递状态。') }
  })
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (!decision || decision.kind === 'reject' || step !== 1 || signal?.aborted || !validId(agent?.session?.id)) return decision
    try {
      const message = contextMessage(store, agent.session)
      if (message) return { ...decision, messages: [message, ...(decision.messages ?? [])] }
    } catch { ctx.logger?.warn('dsh-paper: 无法读取会话论文选择。') }
    return decision
  }, { prepend: true })
  return { page, verifyOriginal, viewerCopy, handlers, sessions: sessionRoutes(store, validId, sessions),
    libraryMutation: body => libraryMutation(store, handlers, body),
    bibliographyHttp: bibliography.http,
    downloads: { '/page-image': page.respond, '/font-file': page.font },
    dirExists: async dir => isAbsolute(dir) && await stat(dir).then(info => info.isDirectory(), () => false),
    selected(owner) {
      if (!validId(owner)) throw new Error('查询注入清单需要当前会话。')
      return store.selected(owner)
    } }
}
