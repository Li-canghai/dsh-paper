import { readItem, writeItem, itemPathOf, normalizeItem } from './library.js'

// 锁内显式 no-op 信号：transform 判定本次无需写入时返回它，在 writeItem 之前短路返回
export const SKIP_ITEM_WRITE = Symbol('dsh-paper.skipItemWrite')

async function runItemWrite(repository, documentId, transform, { allowMissingStore = false } = {}) {
  const state = await repository.snapshot()
  if (state.purgeTombstones?.[documentId]) {
    throw Object.assign(new Error('论文正在永久删除，条目未写入'), { code: 'PURGED' })
  }
  const raw = state.documents[documentId] ?? await repository.archivedDocument(documentId)
  if (!raw) throw Object.assign(new Error('论文不存在'), { code: 'NOT_FOUND' })
  const pdfName = typeof raw.pdfName === 'string' && raw.pdfName !== '' ? raw.pdfName : documentId
  const path = itemPathOf(repository.root, raw)
  if (path === '') {
    if (allowMissingStore) return { item: normalizeItem(null), stored: false, skipped: true, pdfName }
    throw Object.assign(new Error('这篇论文没有条目位置'), { code: 'NO_ITEM_STORE', pdfName })
  }
  const current = await readItem(path)
  const next = await transform(current, raw)
  if (next === SKIP_ITEM_WRITE) {
    return { item: current, stored: false, skipped: true, pdfName }
  }
  const item = await writeItem(path, next)
  return { item, stored: true, skipped: false, pdfName }
}

export async function updateItemUnderDocLock(repository, documentId, transform, options = {}) {
  if (!repository.holdsDocumentWrite(documentId)) {
    throw new Error('updateItemUnderDocLock 只能在持有该篇 withDocumentWrite 时调用')
  }
  return runItemWrite(repository, documentId, transform, options)
}

export async function updateItemWithDocLock(repository, documentId, transform, options = {}) {
  return repository.withDocumentWrite(documentId, () =>
    updateItemUnderDocLock(repository, documentId, transform, options))
}
