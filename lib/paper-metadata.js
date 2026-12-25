import { effectiveBibliography, BIBLIOGRAPHIC_FIELDS, METADATA_FACT_FIELDS, metadataSourcesOf } from './bibliography.js'
import { citationMetadataOfRecord } from './citation-metadata.js'
import { recordIdentifier } from './metadata-enrichment.js'
import { documentPaths, hydrateDocument, readDocumentManifest } from './portable.js'

export const METADATA_FIELDS = METADATA_FACT_FIELDS
export const BIBLIOGRAPHY_SCHEMA = { type: 'object', additionalProperties: false, properties: Object.fromEntries(BIBLIOGRAPHIC_FIELDS.map(key => [key, { type: 'string' }])) }
const FIELD_SCHEMA = { type: 'object', additionalProperties: false, properties: Object.fromEntries(METADATA_FIELDS.map(key => [key,
  key === 'authors' ? { type: 'array', items: { type: 'string' } } : { type: 'string' }])) }
const SOURCE_SCHEMA = { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, identifier: { type: 'string' }, url: { type: 'string' }, checkedAt: { type: 'string' } } }
export const METADATA_SOURCES_SCHEMA = { type: 'array', items: { ...SOURCE_SCHEMA, properties: { field: { type: 'string' }, ...SOURCE_SCHEMA.properties } } }
export const metadataSourceRows = value => Object.entries(metadataSourcesOf(value)).map(([field, source]) => ({ field, ...source }))
export const ENRICHMENT_SCHEMA = { type: 'object', additionalProperties: false, properties: {
  dryRun: { type: 'boolean' }, status: { type: 'string' }, fields: FIELD_SCHEMA, proposed: FIELD_SCHEMA,
  // auto/matchedBy：题名完全相等且唯一时由系统自动认定，值为命中的来源（crossref / arxiv）。
  auto: { type: 'boolean' }, matchedBy: { type: 'string' },
  protected: { type: 'array', items: { type: 'string' } }, sources: { type: 'array', items: SOURCE_SCHEMA },
  // 显式标识与记录对不上的地方（题名改了 / 首位作者不同）：放行但要说出来，由人核对。
  warnings: { type: 'array', items: { type: 'string' } },
  // 本次查询**实际用的**规范标识，与 sources（溯源列表）分开放：保存时要把这一个原样传回来。
  // 传 sources[0] 会在「这篇已有 arXiv 标识、本次查到的是正式 DOI」时被判成换了身份而拒绝保存。
  queryIdentifier: { type: 'string', description: '本次查询实际使用的规范标识。' },
  queryIdentifierType: { type: 'string', description: '该标识的类型（arxiv / doi）。' },
  conflicts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { field: { type: 'string' }, current: { type: 'string' }, proposed: { type: 'string' } } } },
  candidates: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { identifier: { type: 'string' }, title: { type: 'string' }, authors: { type: 'array', items: { type: 'string' }, description: '候选摘要最多列前五位；指定 identifier 后查询完整名单。' }, year: { type: 'string' }, url: { type: 'string' },
    source: { type: 'string', description: 'crossref 或 arxiv。' }, match: { type: 'string', description: 'exact = 题名与当前论文完全一致；similar = 题名互为前缀。' } } } },
} }

/** The portable manifest owns publication facts; the state record is its recoverable index. */
export async function effectiveMetadata(record) {
  const raw = await readDocumentManifest(record, { validateArtifacts: false }) ?? record
  const document = hydrateDocument(raw)
  const derived = await citationMetadataOfRecord(raw, documentPaths(document).contentPath)
  return { ...derived, ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    clearedMetadata: raw.clearedMetadata ?? [], bibliography: effectiveBibliography(raw), metadataSources: metadataSourcesOf(raw.metadataSources) }
}

/** Validate every field before acquiring a write lock. Empty strings explicitly clear facts. */
export function validateMetadata(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) throw new Error('fields 必须包含要修改的书目字段。')
  for (const [key, value] of Object.entries(fields)) {
    if (!METADATA_FIELDS.includes(key)) throw new Error('不支持的元数据字段：' + key)
    if (key === 'authors') {
      if (!Array.isArray(value) || value.length > 500 || value.some(author => typeof author !== 'string' || author.trim() === '' || author.length > 1000)) throw new Error('authors 必须是非空作者名的数组（最多 500 位）。')
    } else if (typeof value !== 'string' || value.length > 65536) throw new Error(key + ' 必须是字符串且不超过 65536 字符。')
  }
  return fields
}

export async function updateMetadata(repository, documentId, fields) {
  validateMetadata(fields)
  return repository.withDocumentWrite(documentId, () => repository.update(async state => {
    const stored = state.documents[documentId] ?? await repository.archivedDocument(documentId)
    if (!stored) throw new Error('论文不存在。')
    // A bad manifest is a write failure: never replace unreadable publication facts with defaults.
    const raw = await readDocumentManifest(stored) ?? stored
    const bibliography = effectiveBibliography(raw)
    const next = { ...raw, bibliography, metadata: { ...raw.metadata }, keptMetadata: { ...keptMetadataOf(raw) } }
    const cleared = new Set(Array.isArray(raw.clearedMetadata) ? raw.clearedMetadata : [])
    for (const [key, value] of Object.entries(fields)) {
      // 值被改写过，「这条我判断过」的前提就不成立了 —— 删掉它，下次补全照常比对。
      delete next.keptMetadata[key]
      if (['title', 'authors', 'year'].includes(key)) {
        next[key] = Array.isArray(value) ? value.map(author => author.trim()) : value.trim()
        delete next.metadata[key]
      }
      else {
        bibliography[key] = value.trim()
        delete next[key]
        delete next.metadata[key]
      }
    }
    for (const [key, value] of Object.entries(fields)) {
      if ((Array.isArray(value) ? value.length : value.trim().length) === 0) cleared.add(key)
      else cleared.delete(key)
    }
    next.clearedMetadata = [...cleared]
    next.metadataSources = metadataSourcesOf(raw.metadataSources)
    for (const key of Object.keys(fields)) next.metadataSources[key] = { provider: 'manual', checkedAt: new Date().toISOString() }
    bibliography.modifiedAt = new Date().toISOString()
    // Commit the authoritative manifest before the index. A failed state write is repaired by reads.
    await repository.writeArchivedDocument(next)
    if (state.documents[documentId]) state.documents[documentId] = next
    return { documentId, bibliography }
  }))
}

/** 「查询的是哪一篇」：与 resolve() 判定标识用的是同一个函数，编号与版本都留在键里。 */
function identityKey(record) {
  const identifier = recordIdentifier(record)
  return identifier === null ? '' : identifier.type + ':' + identifier.id
}

/** manifest 里的「已裁定保留」记录；形状坏掉按空处理（它只是去重提示，不承载事实）。 */
function keptMetadataOf(raw) {
  const value = raw?.keptMetadata
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

/**
 * 两个书目值是不是同一个事实：数组逐项比，字符串按**归一空白**后比。
 *
 * 🔴 空白要归一而不是只 trim：Crossref 返回的题名里常年混着不间断空格（U+00A0），
 * 页面上一模一样、字节上不同 —— 实测一篇 LNCS 论文的题名与登记记录长度都是 73，
 * 差别只在 `with` 与后一个词之间那一个 NBSP，于是每次补全都报一条无法处理的「题名冲突」。
 * JS 的 `\s` 覆盖 NBSP / 窄空格 / 全角空格，折成一个普通空格即可。
 */
function sameFact(left, right) {
  const key = value => Array.isArray(value)
    ? JSON.stringify(value.map(item => String(item ?? '').replace(/\s+/gu, ' ').trim()))
    : String(value ?? '').replace(/\s+/gu, ' ').trim()
  return key(left) === key(right)
}

function planEnrichment(raw, lookup, dryRun) {
  const bibliography = effectiveBibliography(raw)
  const cleared = new Set(raw.clearedMetadata ?? [])
  const kept = keptMetadataOf(raw)
  const sources = metadataSourcesOf(raw.metadataSources)
  const fields = {}, conflicts = [], protectedFields = []
  const previewText = value => {
    const string = Array.isArray(value) ? value.join('; ') : String(value)
    return string.length > 1000 ? string.slice(0, 1000) + '…' : string
  }
  for (const [key, value] of Object.entries(lookup.fields)) {
    if (!METADATA_FIELDS.includes(key)) continue
    if (cleared.has(key)) { protectedFields.push(key); continue }
    // 裁定过「保持原样」的字段：来源这次给的还是同一个值就不再打扰（登记记录变了会重新报）。
    // 🔴 只跳过**同一个值**：来源真的更新了仍要报，否则用户永远看不到新的冲突。
    const keptRow = kept[key]
    if (keptRow !== undefined && sameFact(keptRow.value, value)) continue
    const current = ['title', 'authors', 'year'].includes(key) ? raw[key] : bibliography[key]
    const populated = Array.isArray(current) ? current.length > 0 : current !== undefined && current !== null && String(current).trim() !== ''
    if (populated) {
      if (!sameFact(current, value)) conflicts.push({ field: key,
        current: previewText(current), proposed: previewText(value) })
    } else if (sources[key]?.provider !== 'manual') fields[key] = value
    else protectedFields.push(key)
  }
  const currentPreprint = bibliography.itemType === 'preprint' || /^arxiv\b/i.test(bibliography.publicationTitle)
  const incomingPreprint = lookup.fields.itemType === 'preprint'
  // 版本差异已被裁定保留（keptMetadata 覆盖了版本证据字段、且来源值没变）就不再报：
  // 「记录是 ICLR 2025 会议版、来源是 arXiv 预印本」这种判断做过一次就够了，
  // 否则用户每点一次补全都要读一遍同一句「版本冲突」，而它已经没有可处理的内容。
  const keptMatches = key => {
    const row = kept[key]
    return row !== undefined && lookup.fields[key] !== undefined && sameFact(row.value, lookup.fields[key])
  }
  const versionJudged = keptMatches('itemType') || keptMatches('publicationTitle')
  const versionConflict = ((lookup.fields.itemType && (bibliography.itemType || currentPreprint || bibliography.publicationTitle) && currentPreprint !== incomingPreprint)
    || conflicts.some(row => ['year', 'itemType'].includes(row.field))) && !versionJudged
  return { dryRun, status: versionConflict ? 'version-conflict' : lookup.candidates ? 'candidates' : Object.keys(fields).length ? 'ready' : 'unchanged',
    fields: versionConflict ? {} : fields, conflicts, protected: protectedFields, sources: lookup.sources,
    // 🔴 本次查询**实际用的**规范标识，与 sources 分开报：sources 是溯源列表（arXiv→正式 DOI 时
    // 正式 DOI 排在前面），拿 sources[0] 当"本次查询身份"回传，会在记录只绑了 arXiv 时被后端
    // 以「与已有标识不同」拒绝 —— 预览说 ready、点保存却失败。名字里带 query 就是为了提醒这一点。
    ...(lookup.identifier ? { queryIdentifier: lookup.identifier.id, queryIdentifierType: lookup.identifier.type } : {}),

    ...(versionConflict || conflicts.length ? { proposed: lookup.fields } : {}),
    ...(lookup.candidates ? { candidates: lookup.candidates } : {}),
    ...(lookup.auto ? { auto: true } : {}),
    ...(lookup.matchedBy ? { matchedBy: lookup.matchedBy } : {}),
    ...(Array.isArray(lookup.warnings) && lookup.warnings.length > 0 ? { warnings: lookup.warnings } : {}) }
}

/**
 * 记下「这些字段保持原样」—— 冲突裁定保留时的落点。
 *
 * 🔴 存的是**本次来源值**，不是字段本身：下次补全只要来源还是这个值就不再报冲突，
 * 登记记录一更新（值变了）立刻重新冒出来。所以这不是"忽略该字段"，是"这回判断过"。
 *
 * 与 clearedMetadata（手动清空）互不替代：清空的字段本来就不参与比对。
 */
export async function keepMetadata(repository, documentId, fields, resolver, { identifier } = {}) {
  const keys = [...new Set((Array.isArray(fields) ? fields : []).filter(key => typeof key === 'string' && key !== ''))]
  if (keys.length === 0) throw new Error('keep 必须包含要保留的书目字段。')
  for (const key of keys) if (!METADATA_FIELDS.includes(key)) throw new Error('不支持的元数据字段：' + key)
  // 来源值在**锁外**查（网络 IO 不该占着论文写锁），锁内只做写入与冲突校验。
  const stored = (await repository.snapshot()).documents[documentId] ?? await repository.archivedDocument(documentId)
  if (!stored) throw new Error('论文不存在。')
  const original = await readDocumentManifest(stored) ?? stored
  const lookup = await resolver.resolve(original, { identifier })
  const source = Array.isArray(lookup.sources) ? lookup.sources[0] ?? {} : {}
  return repository.withDocumentWrite(documentId, () => repository.update(async state => {
    const current = state.documents[documentId] ?? await repository.archivedDocument(documentId)
    if (!current) throw new Error('论文不存在。')
    const raw = await readDocumentManifest(current) ?? current
    const next = { ...raw, bibliography: effectiveBibliography(raw), keptMetadata: { ...keptMetadataOf(raw) } }
    const keptAt = new Date().toISOString()
    const recorded = []
    for (const key of keys) {
      const value = lookup.fields?.[key]
      // 来源这次没给这个字段：没有可"保留"的对照值，跳过而不是记一条空记录。
      if (value === undefined || value === null || String(value).trim() === '') continue
      next.keptMetadata[key] = { value, provider: source.provider ?? '', identifier: lookup.identifier?.id ?? '', keptAt }
      recorded.push(key)
    }
    if (recorded.length > 0) await repository.writeArchivedDocument(next)
    if (recorded.length > 0 && state.documents[documentId]) state.documents[documentId] = next
    return { documentId, kept: recorded }
  }))
}

/** Fetch without a write lock, then re-read and plan under the paper lock before committing. */
export async function enrichMetadata(repository, documentId, resolver, { identifier, dryRun = true, search = true } = {}) {
  const stored = (await repository.snapshot()).documents[documentId] ?? await repository.archivedDocument(documentId)
  if (!stored) throw new Error('论文不存在。')
  const original = await readDocumentManifest(stored) ?? stored
  const lookup = await resolver.resolve(original, { identifier, search })
  if (Object.keys(lookup.fields).length === 0) return planEnrichment(original, lookup, dryRun)
  // CR-15：逐字段校验，超限字段（如 >500 作者的合作组名单）整字段跳过并说明，绝不 slice 截前 500 冒充完整
  const safeFields = {}
  const skippedFields = {}
  for (const [key, value] of Object.entries(lookup.fields)) {
    try { validateMetadata({ [key]: value }); safeFields[key] = value } catch { skippedFields[key] = true }
  }
  const skippedKeys = Object.keys(skippedFields)
  const skipWarnings = skippedKeys.map(key => key === 'authors'
    ? '来源作者人数超过 500 人上限（合作组超大型名单），为避免截断错误书目事实，本次未自动填充 authors 字段；如需可手工核对添加'
    : '来源字段 ' + key + ' 校验未通过，为避免写入错误书目事实，本次未自动填充该字段')
  const withSkips = plan => skippedKeys.length === 0 ? plan : {
    ...plan,
    protected: [...new Set([...(plan.protected ?? []), ...skippedKeys])],
    warnings: [...(plan.warnings ?? []), ...skipWarnings],
  }
  const lookupForPlan = { ...lookup, fields: safeFields }
  if (Object.keys(safeFields).length === 0) return withSkips(planEnrichment(original, { ...lookup, fields: {} }, dryRun))
  if (dryRun) return withSkips(planEnrichment(original, lookupForPlan, true))
  return repository.withDocumentWrite(documentId, () => repository.update(async state => {
    const stored = state.documents[documentId] ?? await repository.archivedDocument(documentId)
    if (!stored) throw new Error('论文不存在。')
    const raw = await readDocumentManifest(stored) ?? stored
    for (const key of ['title', 'authors', 'year']) {
      if (JSON.stringify(raw[key]) !== JSON.stringify(original[key])) throw new Error('查询期间论文元数据已改变，请重新预览。')
    }
    if (effectiveBibliography(raw).doi !== effectiveBibliography(original).doi) throw new Error('查询期间 DOI 已改变，请重新预览。')
    // 标识不止 DOI 一种：arXiv 直入的记录标识在 bibliography.archiveId 里，查询用的就是它。
    // 只比 DOI 会在「查询期间改了 arXiv 编号」时恒等通过（两侧 DOI 都是空串），
    // 于是旧编号的年份与网址被写到了新编号名下。这里比的是 resolve() 认标识的同一个函数：
    // 无显式 identifier 时它就以记录标识为准，有显式 identifier 时 resolve() 已核对两者一致，
    // 所以「标识没变」等价于「这次结果仍属于这篇」。编号与版本一起比 —— 换了版本，事实可能就不同。
    if (identityKey(raw) !== identityKey(original)) throw new Error('查询期间论文标识已改变，请重新预览。')
    const plan = withSkips(planEnrichment(raw, lookupForPlan, false))
    if (plan.status !== 'ready') return plan
    const next = { ...raw, bibliography: effectiveBibliography(raw), metadataSources: metadataSourcesOf(raw.metadataSources) }
    const checkedAt = new Date().toISOString()
    for (const [key, value] of Object.entries(plan.fields)) {
      if (['title', 'authors', 'year'].includes(key)) next[key] = value
      else next.bibliography[key] = value
      const source = ['repository', 'archiveId'].includes(key) ? lookup.sources.find(row => row.provider === 'arxiv') ?? lookup.sources[0] : lookup.sources[0]
      next.metadataSources[key] = { ...source, checkedAt }
    }
    next.bibliography.modifiedAt = checkedAt
    await repository.writeArchivedDocument(next)
    if (state.documents[documentId]) state.documents[documentId] = next
    return plan
  }))
}
