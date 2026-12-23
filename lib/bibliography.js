export const BIBLIOGRAPHIC_FIELDS = Object.freeze([
  'itemType', 'citationKey', 'titleTranslation', 'abstract', 'abstractTranslation',
  'publicationTitle', 'publisher', 'volume', 'issue', 'pages', 'category',
  'repository', 'archiveId', 'place', 'date', 'series', 'seriesNumber',
  'doi', 'url', 'sourceUrl', 'accessDate', 'archive', 'archiveLocation',
  'shortTitle', 'language', 'libraryCatalog', 'callNumber', 'rights', 'extra', 'modifiedAt',
])

export const METADATA_FACT_FIELDS = Object.freeze(['title', 'authors', 'year', ...BIBLIOGRAPHIC_FIELDS.filter(key => key !== 'modifiedAt')])

/** Persist only recognized field provenance; it contains public URLs, never asset paths. */
export function metadataSourcesOf(value) {
  return Object.fromEntries(METADATA_FACT_FIELDS.flatMap(field => {
    const source = value?.[field]
    if (!source || !['manual', 'acl', 'crossref', 'doi', 'arxiv'].includes(source.provider)) return []
    const row = { provider: source.provider }
    for (const key of ['identifier', 'checkedAt']) if (typeof source[key] === 'string' && source[key].length < 2048) row[key] = source[key]
    if (typeof source.url === 'string') {
      try {
        const url = new URL(source.url)
        if (url.protocol === 'https:' && !url.username && !url.password) row.url = url.href
      } catch {}
    }
    return [[field, row]]
  }))
}

/** Bibliographic values are recorded facts; missing values stay empty. */
export function bibliographyOf(...sources) {
  return Object.fromEntries(BIBLIOGRAPHIC_FIELDS.map(field => [field,
    sources.map(source => source?.[field]).find(value => typeof value === 'string' && value.trim() !== '')?.trim() ?? '',
  ]))
}

/** Canonical fields include explicit empty values; fallbacks fill only absent fields. */
export function effectiveBibliography(record) {
  const result = bibliographyOf(record?.metadata?.bibliography, record?.metadata, record)
  for (const field of BIBLIOGRAPHIC_FIELDS) {
    if (typeof record?.bibliography?.[field] === 'string') result[field] = record.bibliography[field].trim()
  }
  return result
}
