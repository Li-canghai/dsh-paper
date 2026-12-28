import { isDeepStrictEqual } from 'node:util'
import { buildGlossaryBlock } from './glossary.js'
import { translationScopeOf } from './paper-preferences.js'
import { createTranslateQueue } from './translate-queue.js'
import { pendingForIncremental, selectScope, sourceHashOf, TABLE_SKIPPED_REASON, translateDocument } from './translate.js'

function indexOf(rows) {
  const result = new Map()
  for (const row of rows ?? []) {
    if (typeof row?.id !== 'string' || !row.id || result.has(row.id)) throw new Error('Ambiguous translation identity')
    result.set(row.id, row)
  }
  return result
}

// Materialize just the selected fields before releasing the SQLite snapshot.
export function translationPlan(reader, scope) {
  if (!(reader.length ?? reader.blocks.length)) throw new Error('No parsed blocks to translate')
  const { mode = 'all', pageFrom, pageTo } = scope ?? {}
  if (!['all', 'pages', 'body'].includes(mode) || (mode !== 'pages' && (pageFrom != null || pageTo != null)) ||
      (mode === 'pages' && (!Number.isSafeInteger(pageFrom) || pageFrom < 1 || !Number.isSafeInteger(pageTo) || pageTo < pageFrom))) {
    throw new Error('Invalid translation scope')
  }
  const candidates = mode !== 'pages' ? reader.blocks
    : reader.pageRange?.(pageFrom, pageTo) ?? reader.blocks.filter(b => b.page >= pageFrom && b.page <= pageTo)
  const { selected } = selectScope(candidates, scope)
  const blocks = selected.map(({ id, type, page, level, sourceText, html }) => ({ id, type, page, level, sourceText, html }))
  const previous = indexOf(reader.translation(blocks).blocks)
  const existing = Object.create(null)
  for (const block of blocks) {
    const row = previous.get(block.id)
    if (!row) continue
    // pendingForIncremental normally skips any non-empty zh. Stale translations
    // must be eligible, but a failed retry must not erase the old record.
    existing[block.id] = typeof row.sourceHash === 'string' && row.sourceHash !== sourceHashOf(block)
      ? { revision: row.revision } : row
  }
  return { blocks, existing, previous, sourceChange: reader.sourceChange, version: reader.version }
}

export function translationCount(reader, options) {
  const { blocks, existing } = translationPlan(reader, options.scope)
  return options.translateAll ? blocks.length : pendingForIncremental(blocks, existing).length
}

function durableChanges(entries, previous, model) {
  const changes = []
  for (const entry of entries) {
    const prior = previous.get(entry.id)
    if (entry.status !== 'ok' && (prior?.zh || (entry.status === 'skipped' &&
        (entry.error !== TABLE_SKIPPED_REASON || prior?.error === TABLE_SKIPPED_REASON && prior.sourceHash === entry.sourceHash)))) continue
    // Keep host config and raw provider errors out of the durable event.
    const { provider, model: name } = model
    const row = { ...entry, model: { provider, model: name } }
    if (entry.status === 'failed') row.error = 'Translation failed'
    changes.push(row)
  }
  return changes
}

export async function translateInStore(store, id, deps = {}) {
  const { value: settings, version: settingsVersion } = store.preference('settings')
  const { signal, model = settings.translationModel ?? {}, scope = settingsVersion ? translationScopeOf(settings) : undefined,
    targetLanguage = settings.translationLanguage, batchPages, maxBlocksPerBatch, protocol = settings.translationProtocol,
    glossary = buildGlossaryBlock(store.preference('glossary').value.entries), translateAll, incremental = true } = deps
  signal?.throwIfAborted()
  if (typeof deps.llm?.prepareCall !== 'function') throw new Error('Missing translation provider')
  const start = store.withReader(id, reader => translationPlan(reader, scope))
  if (!start || (deps.task && (start.version !== deps.task.expected || start.sourceChange !== deps.task.source))) {
    throw new Error('Unknown paper or changed translation target')
  }
  const { blocks, existing, previous } = start
  // A normal batch only needs the indexed document version. Decode the previous
  // translations again only if an independent writer actually changed the paper.
  let version = start.version, written = 0, concurrent = false
  function checkedVersion(changes) {
    if (!concurrent && store.get(id)?.version === version) return version
    // A concurrent edit could target a later batch, not just this one.
    concurrent = true
    return store.withReader(id, reader => {
      if (reader.sourceChange !== start.sourceChange) throw new Error('Parse changed during translation')
      if (changes.length) {
        const now = indexOf(reader.translation(changes).blocks)
        for (const row of changes) {
          if (!isDeepStrictEqual(now.get(row.id), previous.get(row.id))) throw new Error('Translation version conflict')
        }
      }
      return reader.version
    })
  }
  function onBatch(entries, index, attempts) {
    signal.throwIfAborted()
    const changes = durableChanges(entries, previous, model)
    const next = store.translations.publish(deps.task.task, checkedVersion(changes), { index, attempts,
      count: entries.length, failed: entries.filter(entry => entry.status === 'failed').length, changes })
    if (changes.length) version = next
    written += changes.length
  }
  const outcome = await translateDocument({ blocks, existing, targetLanguage, batchPages, maxBlocksPerBatch,
    protocol, glossary, translateAll, incremental }, { ...deps, model, concurrency: deps.concurrency ?? settings.translateConcurrency,
      onBatch: deps.task ? onBatch : undefined })
  signal?.throwIfAborted()
  if (!deps.task) {
    const changes = durableChanges(outcome.blocks, previous, model)
    const latest = checkedVersion(changes)
    version = changes.length ? store.edit(id, latest, { translations: changes }) : latest
    written = changes.length
  }
  return { version, written, stats: outcome.stats }
}

// Queue payloads carry only addresses and scope. Providers stay in the closure.
export function createStoreTranslationQueue(store, deps, options = {}) {
  return createTranslateQueue({ ...options, async runBatch({ id, scope, translateAll }, { signal }) {
    const combined = deps.signal ? AbortSignal.any([signal, deps.signal]) : signal
    const result = await store.translate(id, { ...deps, scope: scope ?? deps.scope, translateAll, signal: combined })
    return result.stats.failed ? { ok: false, error: `${result.stats.failed} translation blocks failed` } : { ok: true }
  } })
}
