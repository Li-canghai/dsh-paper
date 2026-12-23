    // ---- 作者-年份制引用(T25b,纯函数) ----
    // 很多论文的参考文献**不带编号**(实测抽查 4 篇里有 2 篇),正文改用 `(Zhang et al., 2020)`。
    // 这条链路独立于编号制:编号制未命中时才启用,两套规则不互相干扰。
    //
    // 🔴 与编号制最大的差别是**没有唯一键**。"姓氏 + 年份"在 AI 领域经常撞车(同一作者同年
    // 多篇),所以索引是一对多:命中几条就全列,由读者自己判断。宁可显示两条让人选,也不要
    // 挑一条赌对 —— 猜错时读者无从知道错。
    //
    // 🔴 参考文献有**两种排版**,两种都得认(实测一篇 AAAI 式论文 27 条全灭):
    //   · CS 式    `Zhang, Y. Title. 2020.`     —— 姓在前,后面跟逗号
    //   · AAAI 式  `Parth Sarthi, Salman Abdullah, …, and Christopher D. Manning. 2024.`
    //                                          —— 名在前姓在后,年份在整串作者**之后**
    // 所以不再拿正则硬抠"姓 + 逗号",改成**先按年份切开、再从作者串里取第一个人的最后一个词**。
    /** 整个括号。**不**要求里面只有一条引用:`(A et al., 2024; B et al., 2025)` 是常态。 */
    const AUTHOR_YEAR = /\(([^()]{1,240})\)/gu
    // 🔴 下面的正则都**必须带 u flag**:`\p{Lu}` / `\p{L}` 是 Unicode 属性转义,没有 u 时
    // 会被当成字面量 p / L / u,正则永远匹配不上而**不报错** —— 表现为索引恒为空、悬停全无反应。
    // 这条踩过一次(首版漏了 u,4 条作者-年份用例全挂)。
    /** `e.g.,` / `i.e.,` / `cf.` / `see` 这些前缀不属于引用本身,逐条匹配前先剥掉。 */
    const CITE_PREFIX = /^\s*(?:e\.g\.|i\.e\.|cf\.|see|also)\s*,?\s*/i
    /** 并列里的一条:`Surname, 2020` / `Surname et al., 2020` / `Surname and Other, 2020`。 */
    const CITE_ITEM =
      /^\s*([\p{Lu}][\p{L}'-]+)(?:\s+et\s+al\.?|\s*(?:&|and)\s+[\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+)?)?\s*,\s*((?:19|20)\d{2})[a-z]?\s*$/u
    /**
     * 条目里第一个年份。
     *
     * 🔴 尾巴上的年份后缀要一起吃掉:`\b\d{4}\b` 匹配不了 `2024a`,那种条目会整条掉出索引。
     * 以 `19` / `20` 开头也顺带挡掉了页码 `1234` 之类误判。
     */
    const REFERENCE_YEAR = /\b((?:19|20)\d{2})[a-z]?\b/
    /** 作者串里一个像姓的词。`O'Brien` / `Gutiérrez` / `Liu-Lin` 都要能过。 */
    const NAME_WORD = /^[\p{Lu}][\p{L}'-]*$/u

    /** 匹配键:姓氏折叠成小写 + 年份。作者大小写与变音符号不在这一层处理。 */
    function authorYearKey(surname, year) {
      return typeof surname === 'string' && surname !== '' && /^\d{4}$/.test(String(year))
        ? surname.toLowerCase() + '|' + year
        : ''
    }

    /**
     * 参考文献条目 → 第一作者的姓。
     *
     * 两步,顺序不能反:
     *   1. **先按年份切开**。年份之后是标题、期刊、卷号,里面全是首字母大写的词 ——
     *      不先切掉就会取到 `Cognition` / `Psychological` 这种,索引里凭空多出一条假条目。
     *   2. 再从作者串里取**第一个人的最后一个词**。第一个人的边界是 `and` / `&` / 逗号 ——
     *      三种排版都用它们分隔作者。
     *
     * 逗号在两种排版里含义不同(`Smith, John` 是"姓, 名",而 `Ge Bai, Jie Liu` 是作者分隔),
     * 但两种情况下第一个逗号之前都正好是第一作者的姓氏串,所以先切逗号两边都对。
     *
     * @param {unknown} source 参考文献原文。
     * @returns {string} 姓氏;认不出时为空串(那条引用只是悬停没反应,不会错配到别人)。
     */
    function referenceSurname(source) {
      const lead = String(source ?? '').replace(/^\s*\[\s*\d{1,5}\s*\]\s*/, '')
      if (lead === '') return ''
      const year = REFERENCE_YEAR.exec(lead)
      const authors = year === null ? lead : lead.slice(0, year.index)
      const pick = zone => {
        const first = zone.split(/\s+(?:and|&)\s+|,/)[0]
        // 🔴 尾部句点必须剥掉:`Leonard Talmy.` 里 `Talmy.` 带点,不剥就过不了 NAME_WORD,
        // 于是只剩 `Leonard` 当姓 —— 索引里多出一个"Leonard 1975",正文的 `Talmy, 1975` 全落空。
        const words = first.trim().replace(/[.,;:]+$/, '').split(/\s+/).filter(word => NAME_WORD.test(word))
        return words.length === 0 ? '' : words[words.length - 1]
      }
      // 年份在最前(极少数期刊把年份编进卷首)时作者串是空的,退回整条开头再试一次。
      return pick(authors) || pick(lead)
    }

    /**
     * 一个括号里解析出的全部引用。`;` 分隔并列,逐条剥掉 `e.g.,` 之类前缀。
     *
     * 🔴 任一条认不出就**整段作废**,与编号制同一口径(那个编号不在本篇就整段按纯文本):
     * 只标出认得的一半,读者会以为括号里只有那一半。
     *
     * @param {string} inner 括号内部(不含两侧圆括号)。
     * @returns {Array<{surname: string, year: string}>} 一条都认不出时为空数组。
     */
    function authorYearItems(inner) {
      const items = []
      for (const chunk of String(inner).split(';')) {
        const match = CITE_ITEM.exec(chunk.replace(CITE_PREFIX, ''))
        if (match === null) return []
        items.push({ surname: match[1], year: match[2] })
      }
      return items
    }

    /**
     * 从参考文献块建「姓氏|年份 → 块」的一对多索引。
     *
     * 学术期刊格式千差万别,这是**启发式**而不是解析器。认不出来的条目直接跳过:
     * 索引里少一条只是那条引用悬停没反应,不会错配到别的条目上。
     *
     * @param {unknown} blocks 阅读器的块列表。
     * @returns {Map<string, Array<{blockId: string, text: string}>>}
     */
    function authorYearIndex(blocks) {
      const index = new Map()
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block === null || typeof block !== 'object' || typeof block.id !== 'string') continue
        if (readerKindOf(block) !== 'references') continue
        const source = typeof block.sourceText === 'string' ? block.sourceText : ''
        const surname = referenceSurname(source)
        const year = REFERENCE_YEAR.exec(source)
        if (surname === '' || year === null) continue
        const key = authorYearKey(surname, year[1])
        if (key === '') continue
        const entry = { blockId: block.id, text: source.replace(REFERENCE_LEAD, '').trim() }
        const list = index.get(key)
        if (list === undefined) index.set(key, [entry])
        else if (!list.some(item => item.blockId === block.id)) list.push(entry)
      }
      return index
    }

    /**
     * 把段落切成「文字段 + 作者-年份标记」。
     *
     * 只产出**索引里真有**的标记:查不到的括号原样留在文本里。这一条与编号制同一口径 ——
     * 点了没反应/悬停了没内容,比没有标记更坏。
     *
     * 括号里并列多条时,**整段合成一个标记**(而不是拆成几个可点区域):读者看到的是
     * 一个括号,悬停展开全部条目才符合直觉;拆开还会让"哪几个字属于同一条引用"变得无法判断。
     * 标记上带 `items`(每条的 `姓氏|年份` 键),形状与编号制的多标号一致。
     *
     * 标记带 `ambiguous`:全部条目命中总数 > 1 时为真,渲染层据此提示"共 N 条可能匹配"。
     *
     * @param {unknown} text 段落文本。
     * @param {unknown} index {@link authorYearIndex} 的产物。
     * @returns {Array<{type: string, value: string, surname?: string, year?: string, items?: string[], ambiguous?: boolean, count?: number} | {type: 'text', text: string}>}
     */
    function inlineAuthors(text, index) {
      if (typeof text !== 'string' || text === '' || !(index instanceof Map) || index.size === 0) return []
      const parts = []
      let plain = ''
      const flush = () => {
        if (plain !== '') parts.push({ type: 'text', text: plain })
        plain = ''
      }
      let cursor = 0
      AUTHOR_YEAR.lastIndex = 0
      for (let match = AUTHOR_YEAR.exec(text); match !== null; match = AUTHOR_YEAR.exec(text)) {
        const items = authorYearItems(match[1])
        if (items.length === 0) continue
        // 先确认**每一条**都查得到,再决定要不要出标记:查到一半就放弃,才不会出现
        // "括号里两条、只标了一条"这种让人误解的部分标记。
        const keys = []
        let total = 0
        let known = true
        for (const item of items) {
          const key = authorYearKey(item.surname, item.year)
          const hits = key === '' ? undefined : index.get(key)
          if (hits === undefined || hits.length === 0) { known = false; break }
          keys.push(key)
          total += hits.length
        }
        if (!known) continue
        plain += text.slice(cursor, match.index)
        flush()
        const single = items.length === 1
        const part = { type: 'author', value: match[0] }
        // 单条的字段形状**保持不变**:既有 4 条用例按字段全等断言,多一个字段就红。
        if (single) {
          part.surname = items[0].surname
          part.year = items[0].year
        } else {
          part.items = keys
        }
        if (total > 1) {
          part.ambiguous = true
          part.count = total
        }
        parts.push(part)
        cursor = match.index + match[0].length
      }
      plain += text.slice(cursor)
      flush()
      return parts
    }
