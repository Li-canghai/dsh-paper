import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { citationLibrary } from './bibliography-formats.js'
import { replaceStateFile } from './storage.js'

let xmlDomParserClass
function xmlDomParser() {
  if (xmlDomParserClass === undefined) xmlDomParserClass = createRequire(import.meta.url)('@xmldom/xmldom').DOMParser
  return xmlDomParserClass
}

const BUNDLED = ['gb-t-7714', 'ieee', 'nature']
const DEFAULTS = ['apa', 'vancouver', 'harvard1']
const MAX_STYLE_BYTES = 2 * 1024 * 1024
const LOCALES = ['en-US', 'zh-CN', 'de-DE', 'fr-FR', 'es-ES', 'nl-NL']
const assets = new URL('./csl/', import.meta.url)
const digest = value => createHash('sha256').update(value).digest('hex')
const CSL_NS = 'http://purl.org/net/xbiblio/csl'

export function citationPreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['citationStyle', 'citationLocale'].includes(key))) throw new Error('引用偏好无效')
  const { citationStyle, citationLocale } = value
  if (citationStyle !== undefined && ![...DEFAULTS, ...BUNDLED].includes(citationStyle) &&
      !(typeof citationStyle === 'string' && /^custom-[a-f0-9]{24}$/.test(citationStyle))) throw new Error('引用样式无效')
  if (citationLocale !== undefined && !LOCALES.includes(citationLocale)) throw new Error('引用语言无效')
  return { ...value }
}

/** CSL files remain local data. DTDs and entities are rejected before passing XML to citeproc. */
export function describeStyle(xml, key) {
  if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml) > MAX_STYLE_BYTES) throw new Error('CSL 样式须为不超过 2 MiB 的 XML 文本')
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('CSL 样式不允许 DTD 或实体声明')
  const DOMParser = xmlDomParser()
  const doc = new DOMParser({ onError: (_level, message) => { throw new Error('CSL XML 无效：' + message) } }).parseFromString(xml, 'application/xml')
  if (doc.documentElement?.localName !== 'style' || doc.documentElement.namespaceURI !== CSL_NS) throw new Error('这不是有效的 CSL 样式文件')
  const elements = (node, name) => [...node.getElementsByTagNameNS(CSL_NS, name)]
  const info = elements(doc, 'info')[0]
  const id = info && elements(info, 'id')[0]?.textContent.trim(), title = info && elements(info, 'title')[0]?.textContent.trim()
  if (!id || !title || id.length > 2048 || title.length > 512) throw new Error('CSL 样式缺少有效的 id 或 title')
  const parent = elements(info, 'link').find(link => link.getAttribute('rel') === 'independent-parent')
  if (!parent) {
    if (!elements(doc, 'citation').length) throw new Error('CSL 独立样式缺少 citation')
    const macros = new Set(elements(doc, 'macro').map(node => node.getAttribute('name')))
    for (const node of doc.getElementsByTagName('*')) if (node.hasAttribute('macro') && !macros.has(node.getAttribute('macro'))) throw new Error('CSL 样式引用了不存在的宏：' + node.getAttribute('macro'))
  }
  return { key: key ?? 'custom-' + digest(id).slice(0, 24), id, title, ...(parent ? { parent: parent.getAttribute('href') } : {}) }
}

export function createCitationStyles(repository) {
  const directory = join(repository.root, 'csl', 'styles')
  async function load() {
    const { plugins } = await citationLibrary()
    const config = plugins.config.get('@csl')
    const styles = DEFAULTS.map(key => ({ ...describeStyle(config.styles.get(key), key), xml: config.styles.get(key), builtin: true }))
    for (const key of BUNDLED) {
      const xml = await readFile(new URL(key + '.csl', assets), 'utf8')
      styles.push({ ...describeStyle(xml, key), xml, builtin: true })
    }
    const locale = await readFile(new URL('locales-zh-CN.xml', assets), 'utf8')
    config.locales.add('zh-CN', locale)
    const warnings = []
    const names = repository.styleFiles ? repository.styleFiles.styles() : await readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const name of names.filter(name => /^custom-[a-f0-9]{24}\.csl$/.test(name)).sort()) {
      try {
        const xml = repository.styleFiles ? repository.styleFiles.get(name).toString('utf8') : await readFile(join(directory, name), 'utf8')
        const style = describeStyle(xml)
        if (name !== style.key + '.csl') throw new Error('样式身份与文件名不符')
        styles.push({ ...style, xml, builtin: false })
      } catch (error) { warnings.push(name + '：' + error.message) }
    }
    return { styles, warnings, config }
  }
  function independent(style, styles, seen = new Set()) {
    if (seen.has(style.id)) throw new Error('CSL 父样式形成循环')
    if (!style.parent) return style
    seen.add(style.id)
    const parent = styles.find(candidate => candidate.id === style.parent)
    if (!parent) throw new Error('请先安装父样式：' + style.parent)
    return independent(parent, styles, seen)
  }
  async function list() {
    const { styles, warnings } = await load()
    const { settings } = await repository.snapshot()
    return { styles: styles.map(({ xml: _xml, ...style }) => style), warnings,
      selected: settings.citationStyle ?? 'gb-t-7714', locale: settings.citationLocale ?? 'zh-CN', locales: LOCALES }
  }
  async function render(items, { style, locale, mode = 'bibliography' } = {}) {
    if (!['bibliography', 'citation'].includes(mode)) throw new Error('CSL 排版类型必须是 bibliography / citation')
    if (!items.length) throw new Error('请选择要排版的文献')
    const { styles, config } = await load()
    const { settings } = await repository.snapshot()
    const key = style ?? settings.citationStyle ?? 'gb-t-7714'
    const language = locale ?? settings.citationLocale ?? 'zh-CN'
    if (!LOCALES.includes(language)) throw new Error('不支持的 CSL 语言：' + language)
    const requested = styles.find(row => row.key === key || row.id === key)
    if (!requested) throw new Error('CSL 样式尚未安装：' + key)
    const source = independent(requested, styles)
    const template = 'dsh-paper-' + digest(source.xml)
    if (!config.styles.has(template)) config.styles.add(template, source.xml)
    const { Cite } = await citationLibrary()
    const text = new Cite(items).format(mode, { template, lang: language, format: 'text' })
    return { format: 'csl', style: requested.key, styleTitle: requested.title, locale: language, mode, text }
  }
  async function install(xml) {
    const info = describeStyle(xml)
    return repository.withNamedWrite('citation-styles', async () => {
      const { styles, config } = await load()
      if (styles.some(style => style.builtin && style.id === info.id)) throw new Error('内置样式不能覆盖；请为自定义样式设置独立 id')
      const candidates = [...styles.filter(style => style.id !== info.id), { ...info, xml }]
      const source = independent({ ...info, xml }, candidates)
      const template = 'dsh-paper-' + digest(source.xml)
      const { Cite } = await citationLibrary()
      config.styles.add(template, source.xml)
      try { new Cite([{ id: 'validation', type: 'article-journal', title: 'Style validation', issued: { 'date-parts': [[2026]] } }]).format('citation', { template, format: 'text', lang: 'en-US' }) }
      catch (error) { throw new Error('CSL 样式无法排版：' + error.message) }
      if (repository.styleFiles) repository.styleFiles.put(info.key + '.csl', Buffer.from(xml))
      else {
        await mkdir(directory, { recursive: true })
        const file = join(directory, info.key + '.csl'), temporary = file + '.' + randomUUID() + '.tmp'
        try { await writeFile(temporary, xml, { encoding: 'utf8', flag: 'wx' }); await replaceStateFile(temporary, file) }
        catch (error) { await rm(temporary, { force: true }); throw error }
      }
      return { installed: info, ...await list() }
    })
  }
  async function select(style, locale) {
    const view = await list()
    const row = view.styles.find(row => row.key === style || row.id === style)
    if (!row) throw new Error('CSL 样式尚未安装：' + style)
    if (locale !== undefined && !LOCALES.includes(locale)) throw new Error('不支持的 CSL 语言：' + locale)
    await render([{ id: 'validation', type: 'article-journal', title: 'Style validation' }], { style: row.key, locale: locale ?? view.locale, mode: 'citation' })
    await repository.update(state => { state.settings.citationStyle = row.key; state.settings.citationLocale = locale ?? view.locale })
    return list()
  }
  async function validateInstalled() {
    const { styles, warnings } = await load()
    if (warnings.length) throw new Error('Invalid CSL inventory')
    const ids = new Set()
    for (const style of styles) {
      if (ids.has(style.id)) throw new Error('Duplicate CSL identity')
      ids.add(style.id)
      independent(style, styles)
    }
    await render([{ id: 'validation', type: 'article-journal', title: 'Style validation' }], { mode: 'citation' })
  }
  return { list, render, install, select, validateInstalled }
}
