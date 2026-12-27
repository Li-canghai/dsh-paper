// A window contains at most three adjacent pages of one immutable reader snapshot.
// Navigation supersedes pending requests. A version conflict never splices snapshots.
export function createNextNavigation(api, initial, publish) {
  let state = { list: initial, pages: [], headings: [], busy: false, error: 0, changed: false }
  let request = 0, probe, controller, probeError = false
  function update(patch) { state = { ...state, ...patch }; publish(state) }
  function stop() { request++; probe?.abort(); probe = null; controller?.abort() }
  async function run(path, commit, redirect) {
    stop()
    probeError = false
    const ticket = request
    controller = new AbortController()
    update({ busy: true, error: 0 })
    try {
      const { signal } = controller
      let data = await api(path, { signal })
      if (ticket !== request) return
      const retry = redirect?.(data)
      if (retry) data = await api(retry, { signal })
      if (ticket === request) update({ ...commit(data), busy: false })
    } catch (error) {
      if (ticket === request) {
        const status = error.body?.status || 500
        update({ busy: false, error: status, changed: state.changed || status === 409 })
      }
    }
  }
  function list(query = '', offset = 0) {
    const path = start => '/next-list?' + new URLSearchParams({ query, offset: start })
    return run(path(offset), data => ({ list: data }), data => {
      // Another window may have removed the last page. Retry at most once.
      if (offset && offset >= data.total) return path(Math.max(0, Math.ceil(data.total / data.limit) - 1) * data.limit)
    })
  }
  function open(id, block, refresh) {
    const args = new URLSearchParams({ id })
    if (block) args.set('block', block)
    if (refresh) args.set('version', refresh.version)
    return run('/next-window?' + args, page => {
      if (page.documentId !== id || !page.blocks?.length || (block && page.blocks[0].id !== block)) throw new Error()
      if (refresh) {
        // Only the probed translation version is safe. Do not rewind a reader who scrolled while fetching.
        if (page.version !== refresh.version) throw Object.assign(new Error(), { body: { status: 409 } })
        if (refresh.anchor() !== block) return {}
      }
      return { pages: [page], headings: refresh ? state.headings : page.headings, changed: false, jump: page, background: !!refresh }
    })
  }
  function extend(direction) {
    const { pages, busy, changed } = state
    if (busy || changed || !pages.length) return
    const before = direction < 0, edge = before ? pages[0] : pages.at(-1)
    const offset = before ? Math.max(0, edge.offset - 24) : edge.offset + edge.blocks.length
    if (offset === edge.offset || offset >= edge.total) return
    const args = { id: edge.documentId, version: edge.version, offset, limit: before ? edge.offset - offset : 24 }
    return run('/next-window?' + new URLSearchParams(args), page => {
      if (page.version !== edge.version || page.documentId !== edge.documentId || page.total !== edge.total ||
          page.offset !== offset || page.blocks?.length !== Math.min(args.limit, edge.total - offset)) {
        throw Object.assign(new Error(), { body: { status: 409 } })
      }
      return { pages: before ? [page, ...pages].slice(0, 3) : [...pages, page].slice(-3), jump: null }
    })
  }
  async function check(anchor) {
    const first = state.pages[0]
    if (!first || state.busy || state.changed || probe) return
    const ticket = probe = new AbortController()
    try {
      const info = await api('/next-version?id=' + first.documentId + '&from=' + first.version, { signal: ticket.signal })
      if (ticket !== probe) return
      if (probeError) { probeError = false; update({ error: 0 }) }
      if (info.translated && anchor && info.version !== first.version) {
        const block = anchor()
        if (block) return open(first.documentId, block, { version: info.version, anchor })
      }
      if (info.version !== first.version) update({ changed: true })
    } catch (error) {
      if (ticket === probe && (!state.error || probeError)) {
        probeError = true
        update({ error: error.body?.status || 500 })
      }
    } finally { if (ticket === probe) probe = null }
  }
  // A search result returns to the same results, not to the underlying library.
  // Capture the anchor before dropping pages, and never write from a stale snapshot.
  function leave(block, toResults, save) {
    const page = !state.error && !state.changed && block && state.pages.find(p => p.blocks.some(b => b.id === block))
    const progress = page ? { documentId: page.documentId, block, version: page.version,
      ratio: (page.offset + page.blocks.findIndex(b => b.id === block) + 1) / page.total } : null
    if (toResults) back()
    else stop()
    return save(progress, toResults)
  }
  async function select(row, onOpen) {
    if (!onOpen) return open(row.documentId, row.blockId)
    stop()
    const ticket = request
    update({ busy: true })
    try {
      const ok = await onOpen(row.documentId, row.blockId)
      if (ticket !== request) return
      if (ok) return open(row.documentId, row.blockId)
      update({ busy: false, error: 500 })
    } catch { if (ticket === request) update({ busy: false, error: 500 }) }
  }
  function back() {
    const refresh = state.error === 404
    stop()
    update({ pages: [], headings: [], busy: false, changed: false, error: 0, jump: null })
    if (refresh) return list(state.list.query, state.list.offset)
  }
  return { list, open, extend, check, stop, back, leave, select, current: () => state }
}

function NextLibrary({ initial, locale, target, onExit, onOpen, translationTab }) {
  const [lang, setLang] = React.useState(() => locale?.getSnapshot?.().active ?? 'zh')
  React.useEffect(() => locale?.subscribe?.(() => setLang(locale.getSnapshot().active)), [locale])
  const t = (zh, en) => lang.startsWith('zh') ? zh : en
  const [state, set] = React.useState(null)
  const [nav] = React.useState(() => createNextNavigation(api, initial, set))
  const { list, pages, headings, busy, error, changed, jump } = state ?? nav.current()
  const [draft, setDraft] = React.useState('')
  const pane = React.useRef(null), anchor = React.useRef(null), previousTop = React.useRef(0)
  const returning = React.useRef(null)
  const first = pages[0], last = pages.at(-1), id = first?.documentId
  const before = first?.offset > 0, after = last && last.offset + last.blocks.length < last.total
  React.useEffect(() => {
    if (target?.documentId) void nav.open(target.documentId, target.cursor?.block ?? target.block)
    else if (target) void nav.list(target.query || '')
    return () => nav.stop()
  }, [nav, target])
  React.useEffect(() => {
    if (!id) return
    const refresh = () => { if (!document.hidden) void nav.check(() => visible()?.block) }
    window.addEventListener('focus', refresh)
    const timer = setInterval(refresh, 10000)
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [nav, id])

  // Keep a visible stable block at the same pixel when prepending or evicting pages.
  function visible() {
    const node = pane.current
    if (!node) return
    const top = node.getBoundingClientRect().top
    for (const item of node.querySelectorAll('[data-next-block]')) {
      const box = item.getBoundingClientRect()
      if (box.bottom > top) return { item, block: item.dataset.nextBlock, y: box.top - top }
    }
  }
  function extend(direction) {
    if (busy || changed) return
    anchor.current = visible()
    void nav.extend(direction)
  }
  React.useLayoutEffect(() => {
    const node = pane.current, saved = anchor.current
    if (!node) return
    if (jump) {
      node.scrollTop = 0
      if (!translationTab && !state.background) node.focus({ preventScroll: true })
    } else if (!first) {
      const resume = returning.current
      node.scrollTop = resume?.top ?? 0
      if (resume) {
        const target = Array.from(node.querySelectorAll('[data-next-entry]')).find(el => el.dataset.nextEntry === resume.key)
        ;(target ?? node).focus({ preventScroll: true })
        returning.current = null
      }
    } else if (saved?.item.isConnected) {
      node.scrollTop += saved.item.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.y
    }
    if (translationTab && first) target.cursor.block = visible()?.block ?? first.blocks[0].id
    previousTop.current = node.scrollTop
    anchor.current = null
  }, [pages, list])
  function scroll(event) {
    const node = event.currentTarget, delta = node.scrollTop - previousTop.current
    previousTop.current = node.scrollTop
    if (translationTab && first) target.cursor.block = visible()?.block ?? target.cursor.block
    if (!first || changed || error) return
    if (anchor.current) anchor.current = visible()
    if (busy) return
    if (delta < 0 && before && node.scrollTop < 180) extend(-1)
    else if (delta > 0 && after && node.scrollHeight - node.clientHeight - node.scrollTop < 180) extend(1)
  }
  const button = (text, onClick, disabled = false) => h('button', { type: 'button', className: 'paper-btn', onClick, disabled }, text)
  const bar = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }
  const noteStyle = { background: 'var(--paper-card)', padding: '8px 12px', marginTop: 8, borderInlineStart: '3px solid var(--paper-accent)' }
  const details = { color: 'var(--paper-muted)', fontSize: 12 }
  const go = (query, offset) => { setDraft(query ?? ''); void nav.list(query, offset) }
  const reload = () => id ? nav.open(id, visible()?.block) : go(list.query, list.offset)
  function leave() {
    if (!onExit) return nav.back()
    return nav.leave(first && visible()?.block, !!(first && !target?.documentId), onExit)
  }
  const header = first ? h('div', { style: bar },
    !translationTab && button(target?.documentId ? t('返回文献库', 'Back to library') : t('返回列表', 'Back to results'), leave),
    h('strong', { style: { flex: '1 1 150px', overflowWrap: 'anywhere' } }, first.title),
    headings.length > 0 && h('select', { value: '', className: 'paper-input', 'aria-label': t('跳转章节', 'Jump to section'),
      style: { maxWidth: 300, flexBasis: 140 }, onChange: e => nav.open(id, e.target.value) },
      h('option', { value: '', disabled: true }, t('跳转章节', 'Jump to section')),
      headings.map(entry => h('option', { key: entry.id, value: entry.id }, entry.title || entry.id))),
    button(t('刷新当前位置', 'Refresh here'), reload, busy))
    : target?.documentId ? h('div', { style: bar },
      onExit && button(t('返回文献库', 'Back to library'), leave),
      error !== 0 && error !== 404 && (error === 416
        ? button(t('从头打开', 'Open from start'), () => nav.open(target.documentId), busy)
        : button(t('重试', 'Retry'), () => nav.open(target.documentId, target.cursor?.block ?? target.block), busy)))
    : h('form', { style: bar, onSubmit: e => { e.preventDefault(); go(draft.trim(), 0) } },
      onExit && button(t('返回文献库', 'Back to library'), leave),
      h('input', { className: 'paper-input', type: 'search', maxLength: 512, value: draft,
        placeholder: t('搜索原文，双引号匹配词组', 'Search original text; quote a phrase'),
        'aria-label': t('搜索原文', 'Search original text'), onChange: e => setDraft(e.target.value) }),
      h('button', { className: 'paper-btn', type: 'submit' }, t('搜索', 'Search')),
      list.query && button(t('全部论文', 'All papers'), () => go('', 0)),
      button(t('刷新', 'Refresh'), reload, busy))

  function article(page, block) {
    const { sourceText, displayTitle, imagePath, zh } = block
    const source = displayTitle || sourceText
    const markup = block.type === 'table' ? tableToGfm(block.html) : block.type === 'code' ? codeSource(block.html) : ''
    const image = imagePath && API + '/next-image?' + new URLSearchParams({ id, version: page.version, name: imagePath })
    return h('article', { key: block.id, 'data-next-block': block.id, style: { paddingBlock: 12 } },
      h('div', { style: details }, t('第 ' + block.page + ' 页', 'Page ' + block.page) + ' · ' + block.id),
      image && h('img', { key: image, loading: 'lazy', src: image, style: { maxWidth: '100%' }, alt: source || t('插图', 'Figure') }),
      (!translationTab || !zh) && source && h(block.type === 'heading' ? 'h3' : 'div', { style: { whiteSpace: 'pre-wrap' } }, renderSelectionText(source)),
      (!translationTab || !zh) && (markup || block.html) && h('pre', { style: { overflowX: 'auto' } }, markup || block.html),
      block.footnote && h('div', { style: details }, block.footnote),
      zh && h('div', { lang: 'zh', style: { marginTop: 8, whiteSpace: 'pre-wrap' } }, renderSelectionText(zh)),
      block.translationStale && h('div', { style: details }, t('原文已变，旧译文已隐藏', 'Outdated translation hidden')),
      page.marks.filter(m => m.blockId === block.id).map(m => h('aside', { key: m.id, style: noteStyle },
        m.stale && t('引文已变化 · ', 'Quote changed · '), m.quote, m.note && h('div', null, m.note), m.gloss && h('div', null, m.gloss))),
      page.threads.filter(q => q.blockId === block.id).map(q => h('aside', { key: q.id, style: noteStyle },
        q.quote && h('div', { style: details }, q.quote), q.question, q.answer && h('div', null, q.answer))))
  }
  const count = list.items.length ? `${list.offset + 1}–${list.offset + list.items.length} / ${list.total}` : '0'
  const catalog = !first && !target?.documentId && h('div', null,
    h('div', { style: bar }, button(t('上一页', 'Previous'), () => go(list.query, Math.max(0, list.offset - list.limit)), busy || !list.offset),
      h('span', null, (list.query ? t('命中块 ', 'Matches ') : t('论文 ', 'Papers ')) + count),
      button(t('下一页', 'Next'), () => go(list.query, list.offset + list.limit), busy || list.offset + list.limit >= list.total)),
    list.query && h('p', null, (list.degraded ? t('部分匹配：', 'Partial matches: ') : t('搜索：', 'Search: ')) + list.query),
    !list.items.length && h('p', null, list.query ? t('没有命中，请换个关键词。', 'No matches. Try different words.') : t('此页暂无论文。', 'No papers on this page.')),
    list.items.map(row => h('button', { key: row.documentId + ':' + row.blockId, className: 'paper-btn', disabled: busy || !row.readable,
      style: { display: 'block', width: '100%', textAlign: 'start', marginTop: 10, padding: 12, whiteSpace: 'normal', overflowWrap: 'anywhere' },
      'data-next-entry': row.documentId + ':' + row.blockId,
      onClick: e => {
        returning.current = { top: pane.current.scrollTop, key: e.currentTarget.dataset.nextEntry }
        void nav.select(row, onOpen)
      } }, row.title,
      !row.readable && t(' · 暂无正文', ' · No text yet'), row.snippet && h('div', { style: details }, row.blockId + ' · ' + row.snippet))))
  return h('div', { 'data-dsh-paper': true, 'data-conversation-composer-overlay': '', style: { minHeight: 0, isolation: 'isolate' } },
    h('div', { className: 'paper-head' }, header,
      h('div', { role: 'status', style: details }, translationTab ? t('译文与笔记', 'Translation and notes') : onExit ? t('文献库', 'Library') : t('独立库 · 只读', 'Separate library · Read only'), busy && t(' · 加载中…', ' · Loading…'),
        changed && t(' · 内容已更新，请刷新当前位置。', ' · Content changed. Refresh here.')),
      error !== 0 && h('div', { role: 'alert' }, error === 416 ? t('原定位已失效。', 'Location no longer exists.')
        : error === 404 ? t('论文不可用，请刷新列表。', 'Paper unavailable. Refresh results.')
          : error !== 409 && t('读取失败，请刷新重试。', 'Read failed. Refresh to retry.'),
        first && (!translationTab && error === 404 ? button(t('刷新列表并返回', 'Refresh results and return'), leave)
          : button(t('从头打开', 'Open from start'), () => nav.open(id))))),
    h('div', { ref: pane, onScroll: scroll, tabIndex: 0, role: 'region', 'aria-busy': busy,
      'aria-label': id || target?.documentId ? t('论文正文', 'Paper text') : t('论文列表', 'Paper list'),
      style: { overflow: 'auto', minHeight: 0, flex: 1, overflowAnchor: 'none' } },
      h('div', { style: { maxWidth: 820, marginInline: 'auto', padding: '16px 20px 80px', fontSize: 15, lineHeight: 1.75, overflowWrap: 'anywhere' } },
        catalog, before && button(t('加载前文', 'Load earlier'), () => extend(-1), busy || changed),
        pages.flatMap(page => page.blocks.map(block => article(page, block))),
        after && button(t('继续阅读', 'Load more'), () => extend(1), busy || changed))))
}
