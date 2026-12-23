import { createHash } from 'node:crypto'
import { cslOfRecord, serializeBibliography, BIBLIOGRAPHY_FORMATS } from './bibliography-formats.js'
import { createBibliographyImporter } from './bibliography-import.js'
import { createCitationStyles } from './citation-styles.js'
import { readDocumentManifest } from './portable.js'

export function createBibliographyService({ repository, allDocuments, libraryService }) {
  const styles = createCitationStyles(repository)
  const importer = createBibliographyImporter({ repository, allDocuments, libraryService })
  async function exportRecords(documentIds, format = 'csl-json', options = {}) {
    if (!Array.isArray(documentIds) || !documentIds.length || documentIds.length > 5000 || documentIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('请选择 1–5000 条有效书目')
    const ids = [...new Set(documentIds)]
    const items = []
    const state = await repository.snapshot()
    for (const id of ids) {
      const record = state.documents[id] ?? await repository.archivedDocument(id)
      if (!record) throw new Error('书目不存在：' + id)
      const raw = await readDocumentManifest(record, { validateArtifacts: false }).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      }) ?? record
      items.push(await cslOfRecord(raw))
    }
    const exportId = createHash('sha256').update(ids.join('\n')).digest('hex')
    if (BIBLIOGRAPHY_FORMATS.includes(format)) return { format, count: items.length, exportId,
      extension: { bibtex: 'bib', ris: 'ris', 'csl-json': 'json' }[format], text: await serializeBibliography(items, format) }
    if (!['csl', 'apa', 'gb-t-7714'].includes(format)) throw new Error('导出格式必须是 bibtex / ris / csl-json / csl / apa / gb-t-7714')
    const rendered = items.map(item => item.DOI ? { ...item, URL: undefined } : item)
    const output = await styles.render(rendered, { ...options, ...(['apa', 'gb-t-7714'].includes(format) ? { style: format } : {}) })
    return { ...output, format, count: items.length, exportId, extension: 'txt' }
  }
  async function run(request) {
    if (request.action === 'styles') return { ok: true, notice: '已读取 CSL 样式。', styleCatalog: await styles.list() }
    if (request.action === 'style-install') return { ok: true, notice: 'CSL 样式已安装。', styleCatalog: await styles.install(request.data) }
    if (request.action === 'style-select') return { ok: true, notice: '默认 CSL 样式已保存。', styleCatalog: await styles.select(request.style, request.locale) }
    if (request.action === 'import') {
      const report = await importer.run(request)
      return { ok: report.failures.length === 0, notice: (report.dryRun ? '预览：' : '已处理：') + '新增 ' + report.imported + ' 条，补全 ' + report.updated + ' 条，保留 ' + report.unchanged + ' 条，失败 ' + report.failures.length + ' 条。', importReport: report }
    }
    throw new Error('不支持的书目操作')
  }
  return { run, exportRecords, styles }
}
