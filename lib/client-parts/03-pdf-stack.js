    // ---- PDF 原页页栈（连续滚动）----
    /**
     * 一篇论文的页身份键：`文档|页|裁边档`。
     *
     * 🔴 **裁边是身份的一部分**：同一页裁与不裁拿到的坐标不是一套（宿主 readPdfPage 按满页口径
     * 缓存、cropPdfGroups 在读出后换算），拿裁边的文字层去配整页的位图，选字框会整片偏出页面。
     * 所以 key 里必须带它，改 key 就等于换一份数据，与旧实现在 pdfData.cropped 上做的判定同源。
     *
     * @param {unknown} documentId 本篇 documentId
     * @param {unknown} page 页码（1 起）
     * @param {unknown} crop 是否裁边
     * @returns {string} 空串 = 这个身份不成立（文档 id 为空或页码不是正整数）
     */
    function pdfStackKey(documentId, page, crop) {
      const id = typeof documentId === 'string' ? documentId : ''
      const number = Number(page)
      if (id === '' || !Number.isSafeInteger(number) || number < 1) return ''
      return id + '|' + number + '|' + (crop ? '1' : '0')
    }

    /**
     * 该挂载哪几页：当前页 ± radius，并夹在 [1, pageCount] 里。
     *
     * 🔴 **这是连续滚动唯一的性能闸门**。一页的文字层约 4300 个 DOM 节点（逐字符对齐的代价，
     * 见 client.js 里 pdfPageView 的说明），12 页全挂就是 5 万个节点 —— 滚动与重涂都会被拖死。
     * 只挂「当前页 ± 半径」把常驻节点数钉在 (2·radius+1) 页的量级，滚出窗口的页整页卸载。
     *
     * radius = 1 是**滑动手感**的下限：滚到一页底部时下一页必须已经在 DOM 里，否则会先看到
     * 一屏骨架再等 JSON。再大只是白烧节点，滚一页用不到第三页。
     *
     * @param {unknown} page 当前页
     * @param {unknown} pageCount 总页数
     * @param {unknown} radius 前后各挂几页
     * @returns {number[]} 升序页码；参数不成立时空数组（**不编一圈默认页**）
     */
    function pdfPageWindow(page, pageCount, radius = 1) {
      const current = Number(page)
      const total = Number(pageCount)
      if (!Number.isSafeInteger(current) || current < 1) return []
      if (!Number.isSafeInteger(total) || total < 1) return []
      const span = Number.isSafeInteger(Number(radius)) && Number(radius) >= 0 ? Number(radius) : 1
      const from = Math.max(1, current - span)
      const to = Math.min(total, current + span)
      const pages = []
      for (let number = from; number <= to; number++) pages.push(number)
      return pages
    }

    /**
     * 页框宽高比，**按 CSS `aspect-ratio` 的口径给（宽 / 高）**（纯函数）。
     *
     * 🔴 为什么可以篇内统一：实测同一篇论文各页尺寸逐页相同（PDF 页面框固定），所以一篇之内
     * 用同一个比例不会让任何一页变形；换来的是**不必等每页位图加载完就能定高度** ——
     * 否则滚动条会随着每一页加载完毕而跳动，而连续滚动最刺眼的就是这种跳。
     *
     * 🔴 方向别搞反：CSS 的 `aspect-ratio` 写的是**宽 / 高**。给成高 / 宽时，
     * A4 那种竖版页会被排成横版（0.77 与 1.29 差了 67%），整篇高度全错。
     * 换算不出正数时返回 null，调用方退回「按图片自然尺寸」而不是编一个比例。
     *
     * @param {unknown} width 页面宽（PDF 点）
     * @param {unknown} height 页面高（PDF 点）
     * @returns {number|null} 宽 / 高；无效是 null
     */
    function pdfPageAspectOf(width, height) {
      const w = Number(width)
      const h = Number(height)
      if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) return null
      return w / h
    }

    /**
     * 从滚动位置反推"现在是第几页"（纯函数）。
     *
     * 🔴 用**页顶坐标**而不是"视口中心落在谁身上"：连续滚动下用户可能正停在两页交界处，
     * 中心判据在那一瞬间会来回跳（页码跟着闪），而"最后一个页顶已经滚过视口上沿的页"
     * 单调、稳定，滚过一页才前进一页。
     *
     * @param {number[]} tops 各页页顶的 scrollTop 偏移（升序）
     * @param {unknown} pages 与 tops 一一对应的页码
     * @param {unknown} scrollTop 当前滚动位置
     * @returns {number|null} 页码；参数不成立是 null
     */
    function pdfPageAt(tops, pages, scrollTop) {
      if (!Array.isArray(tops) || !Array.isArray(pages) || tops.length !== pages.length) return null
      if (tops.length === 0) return null
      const position = Number(scrollTop)
      if (!Number.isFinite(position)) return null
      // 留 2px 容差：滚动容器的 scrollTop 是整数化的，页顶算出来可能带小数，
      // 差这一线就会让"刚滚到下一页"判成还在上一页。
      let found = Number(pages[0])
      for (let index = 0; index < tops.length; index++) {
        if (Number(tops[index]) <= position + 2) found = Number(pages[index])
        else break
      }
      return Number.isSafeInteger(found) && found > 0 ? found : null
    }

