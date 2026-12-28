    // 侧栏标题下的 MinerU 状态文案。三态:还没拿到 /state 时说"检查中",拿到后只看
    // `configured`(桥接配置是否解得出来)。纯函数,单测直接调。
    function mineruText(state) {
      if (state?.mineru === undefined || state?.mineru === null) return '检查中'
      return state.mineru.configured === true ? '已配置' : '未配置'
    }

    // 进度条右侧的文案(纯函数,单测直接调):没有在跑但存在失败任务时要说清是"要手动重试"。
    function progressNote(progress) {
      const pending = progress?.pending ?? 0
      const running = progress?.running ?? 0
      const blocked = progress?.blocked ?? 0
      const remaining = pending + running
      if (remaining === 0 && blocked === 0 && (progress?.total ?? 0) > 0) return '全部完成'
      const parts = [remaining > 0 ? `待处理 ${remaining}（进行中 ${running}）` : '待处理 0']
      if (blocked > 0) parts.push(`需手动重试 ${blocked}`)
      return parts.join(' · ')
    }

    function elapsedText(job) {
      const started = Date.parse(job?.attempts?.at(-1)?.startedAt ?? job?.updatedAt ?? '')
      if (!Number.isFinite(started)) return ''
      const seconds = Math.max(0, Math.round((Date.now() - started) / 1000))
      if (seconds < 60) return `${seconds} 秒`
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
      return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`
    }

    // 面板两组列表共用的状态口径(卡片列表 / 重试口径分开,免得两处数组漂移)。
    const UNRESOLVED_STATUSES = ['queued', 'running', 'failed', 'interrupted']
    const RETRYABLE_STATUSES = ['failed', 'interrupted']
    // 「还没结算」的两个状态：任务条与「入队后跟结局」的轮询都靠它区分"在跑"和"已落地"。
    const ACTIVE_JOB_STATUSES = ['queued', 'running']
    const UNRESOLVED_CARDS = 8

    // 任务类别。缺 kind 的老记录读作解析 —— 与宿主侧 jobKindOf 同一套语义,两边不能各认各的。
    const JOB_KINDS = Object.freeze({ parse: 'parse', translate: 'translate' })
    function jobKindOf(job) {
      return job?.kind === JOB_KINDS.translate ? JOB_KINDS.translate : JOB_KINDS.parse
    }
    function jobsOfKind(jobs, kind) {
      return (Array.isArray(jobs) ? jobs : []).filter(job => jobKindOf(job) === kind)
    }
    // 卡片左上角的类别角标:两种任务共用一套 status 文案(queued / running / …),不标出来
    // 就分不清"排队中"指的是解析还是翻译 —— 它们是两条互不相干的队列。
    function jobKindLabel(job) {
      return jobKindOf(job) === JOB_KINDS.translate ? '翻译' : '解析'
    }

    // 卡片副标题:失败/中断时给原因,在跑时给「后台处理中」,并在有任务编号时把它露出来。
    //
    // 🔴 为什么要把编号显示给用户:模型回执里给的是**任务编号**,用户拿着它去问
    // 「那批解析到哪了」时,得有个地方能看见同一个编号 —— 否则那个编号只存在于
    // 聊天记录里,和面板对不上。翻译任务没有编号(不进任务清单),所以只加在解析卡片上。
    function jobMetaText(job) {
      const reason = typeof job?.error === 'string' && job.error !== ''
        ? job.error
        : (jobKindOf(job) === JOB_KINDS.translate ? '后台翻译中' : '后台处理中')
      if (jobKindOf(job) === JOB_KINDS.translate && job.blocks) {
        const label = job.paused ? '已暂停' : job.status === 'queued' ? '等待翻译' : reason
        return `${label} · ${job.blocks.processed}/${job.blocks.total} 块`
      }
      // 只有解析任务进任务清单，翻译任务的编号即使被塞进来也不显示 —— 那个编号查不到东西。
      const taskId = jobKindOf(job) === JOB_KINDS.parse && typeof job?.taskId === 'string' && job.taskId !== ''
        ? job.taskId
        : ''
      return taskId === '' ? reason : reason + ' · 编号 ' + taskId
    }

    // 一条翻译任务当前能做什么。纯函数,单测直接断言。
    //
    // 翻译是远程模型调用、有成本,所以按钮比解析那边收敛:
    //   queued / running    → 只能暂停与取消(取消是两段式确认)
    //   failed / interrupted→ 允许重新触发与只重试失败的那部分
    //   ready               → 允许整篇重译
    // 不认识的 status 一律不给按钮 —— 宁可少一个入口,也不给一个点了会 500 的按钮。
    function translationActions(job) {
      if (jobKindOf(job) !== JOB_KINDS.translate) return []
      const status = job?.status
      if (status === 'queued' || status === 'running') return [job.paused ? 'resume' : 'pause', 'cancel']
      if (status === 'failed' || status === 'interrupted') return ['translate', 'retryFailed']
      if (status === 'ready') return ['translateAll']
      return []
    }

    // 侧栏搜索:大小写不敏感的子串匹配,标题(pdfName)与磁盘路径(pdfPath /
    // markdownPath,论文卡片与解析任务卡片各有一种)任一命中即算匹配;查询为空时
    // 原样返回。纯函数,test/search.test.js 直接断言。
    function filterPapers(papers, query) {
      if (!Array.isArray(papers)) return []
      const needle = String(query ?? '').trim().toLowerCase()
      if (needle === '') return papers
      return papers.filter(paper => [paper?.pdfName, paper?.pdfPath, paper?.markdownPath]
        .some(value => String(value ?? '').toLowerCase().includes(needle)))
    }

    // 一次快照算出三组要渲染的列表:先按搜索词过滤、再对任务卡片分组并各自截断,这样
    // "匹配到但排在第 9 位"的任务不会被 8 条上限吞掉;matched/total 供搜索框右侧显示
    // 命中数(查询为空时两者相等)。
    //
    // 任务按 kind 分成两组卡片:状态过滤与搜索完全相同,只是分开展示。合在一张列表里
    // 会让翻译任务被解析的"全部重试"按钮顺手重排 —— 那条解析路径不认识翻译记录。
    // total 计入两种 kind:搜索框右侧的"匹配 N / 共 M"是这个会话的全部任务。
    /**
     * 每个 **(kind, documentId)** 只留**最新那一条** —— 与宿主 summarizeProgress 的口径相同。
     *
     * 🔴 不这么做，侧栏就会自相矛盾（D158：「都翻译完了为什么还有排队」）：进度条按
     * "每篇最新一条"算，于是显示「全部完成」；而卡片列表把历史上每一条失败都渲染出来，
     * 于是同一屏里既写着 4/4 全部完成、又堆着几张「翻译失败」的旧卡片。
     * 同一篇论文的旧记录是被后一轮取代的（重试/重跑），它答的不是"这篇现在怎么了"。
     *
     * 🔴 **键里必须带 kind**：宿主 summarizeProgress 是**先按 kind 过滤、再按 documentId
     * 折叠**（见 index.js 的那个 Map），而解析与翻译任务**共用一个 documentId 命名空间**
     * （同一个哈希既是文档 id 也是翻译队列的 taskId）。只按 documentId 折叠会把两种任务
     * 折进同一个桶，于是较新的那条（无论哪种 kind）会把另一种整个吃掉：
     *   - 一篇解析失败的论文，用户一点「翻译」→ 更新的翻译记录把解析记录挤掉，
     *     「待重试」卡片消失（而宿主 progress 仍报 blocked=1，两处自相矛盾）；
     *   - 一次翻译在跑时重解析 → 翻译卡片消失（宿主 translationProgress 仍报 running=1）。
     * 这两种都实测复现过。按 kind 折叠后与宿主逐字同口径。
     */
    function newestPerKindAndDocument(jobs) {
      const newest = new Map()
      for (const job of [...jobs].sort((left, right) => String(right?.createdAt ?? '').localeCompare(String(left?.createdAt ?? '')))) {
        const key = `${jobKindOf(job)}:${job?.documentId ?? job?.id}`
        if (!newest.has(key)) newest.set(key, job)
      }
      return [...newest.values()]
    }
    function visibleLists(state, query) {
      const documents = state?.documents ?? []
      // 🔴 顺序不能反：必须**先在全部任务上折叠**，再按状态筛。
      // 反过来（先筛未结算再折叠）等于把"这一篇最新的那条是 ready"整个丢掉，
      // 于是它更早的那条 failed 摇身一变成了"最新"，照样渲染出一张失败卡片 ——
      // 这正是 D158 那个"全部完成却还有排队"的残留形态，本模块的回归用例盯着它。
      const live = newestPerKindAndDocument(state?.jobs ?? []).filter(job => UNRESOLVED_STATUSES.includes(job.status))
      const matchedDocuments = filterPapers(documents, query)
      const matchedParses = filterPapers(jobsOfKind(live, JOB_KINDS.parse), query)
      const matchedTranslations = filterPapers(jobsOfKind(live, JOB_KINDS.translate), query)
      return {
        documents: matchedDocuments,
        jobs: matchedParses.slice(0, UNRESOLVED_CARDS),
        translationJobs: matchedTranslations.slice(0, UNRESOLVED_CARDS),
        matched: matchedDocuments.length + matchedParses.length + matchedTranslations.length,
        // total 也用折叠后的数：它是"共 M"的分母，与被渲染的卡片集合必须同一口径，
        // 否则搜索框右侧会报出一个比列表大得多的数。
        total: documents.length + live.length,
      }
    }
    // 「选文件夹」扫描结果的侧栏文案(纯函数,test/scan-report.test.js 直接断言)。
    // 计数是宿主按"文件"给的口径:同一篇论文的两个副本会各算一次入队,队列里仍是一条。
    function scanReport(result) {
      const found = result?.found ?? 0
      const parts = []
      if (found === 0) parts.push('所选文件夹及其下两层子目录里没有 PDF')
      else {
        parts.push(`扫描到 ${found} 个 PDF`)
        if (result.queued > 0) parts.push(`${result.queued} 个已排队解析`)
        if (result.reused > 0) parts.push(`${result.reused} 个复用已有解析结果`)
        if (result.blocked > 0) parts.push(`${result.blocked} 个待手动重试`)
        if (result.failed > 0) parts.push(`${result.failed} 个没能添加`)
      }
      if ((result?.unreadable ?? 0) > 0) parts.push(`${result.unreadable} 个子目录读不了（详见宿主日志）`)
      // unattached 是"已入队但没挂上侧栏"，与上面四个桶正交（found 仍等于四桶之和）：
      // 远端可能已受理计费，必须单独说出来并给回收办法，不能混进"没能添加"。
      const unattached = result?.unattached ?? 0
      if (unattached > 0) parts.push(`${unattached} 个已入队但没显示出来`)
      const failures = result?.failures ?? []
      // 失败清单只列前 5 条:整目录扫描可能上百篇,错误块要能一眼看完。
      const listed = failures.slice(0, 5).map(item => `${String(item?.path ?? '').split(/[\\/]/).pop()}：${item?.error ?? ''}`)
      // 未列出的数量按宿主给的失败总数算:宿主明细最多回 10 条,拿明细长度当总数会把"30 个失败"
      // 说成"另有 5 个",与上一行的"30 个没能添加"自相矛盾。
      const hidden = (result?.failed ?? failures.length) - listed.length
      if (hidden > 0) listed.push(`…另有 ${hidden} 个`)
      if (unattached > 0) {
        const names = (result?.unattachedDetail ?? []).map(item => String(item?.path ?? '').split(/[\\/]/).pop())
        listed.push(`${unattached} 个已排队但没能显示到侧栏${names.length > 0 ? `（${names.join('、')}${unattached > names.length ? ' 等' : ''}）` : ''}：再点一次「选择文件夹」扫同一目录，或用路径「添加并解析」即可回收，不会重复解析`)
      }
      // 标题只在真有失败时才说"没能加入队列"：unattached 是"已入队但没显示"，用同一个标题会自相矛盾。
      const header = failures.length > 0 ? '以下 PDF 没能加入队列：' : '扫描结果需要留意：'
      return { notice: parts.join('，'), error: listed.length > 0 ? `${header}\n${listed.join('\n')}` : '' }
    }

    /**
     * 「浏览文件」选完之后的回执（D182）。
     *
     * 🔴 这条链路**成功时曾经一句话都不说**：系统窗口关掉、面板刷新一下，用户只能去看列表
     * 判断「到底进了几篇」。而文献库列表是全库、不是「本次新增」，看起来就像「文件夹里的
     * PDF 都被选进来了」。回执必须点名，让「进了哪几篇」变成可对照的事实。
     *
     * @param {{added?: string[], failures?: {path: string, error: string}[]}} result
     *     `added` 是**真正加进来**的那些路径，`failures` 是失败明细。
     * @returns {{notice: string, error: string}} 取消选择时两者都是空串。
     */
    function addReport({ added = [], failures = [] } = {}) {
      // 🔴 只点名**真正加进来的**：拿选择窗口那张全尺寸清单当回执，会把失败的那几篇
      // 也写成「已添加」—— 那正是这条链路要消灭的错觉。
      const names = (Array.isArray(added) ? added : [])
        .map(path => String(path ?? '').split(/[\\/]/).pop())
        .filter(name => name !== '')
      const count = names.length
      const parts = []
      if (count > 0) {
        // 只列前三篇：Ctrl 多选几十篇时，回执要说清「进了几篇」，不必把文件名铺满一行。
        const listed = names.slice(0, 3)
        const tail = `：${listed.join('、')}${count > listed.length ? ` 等 ${count} 篇` : ''}`
        parts.push(`已添加 ${count} 篇${tail}`)
        if (failures.length > 0) parts.push(`${failures.length} 篇没能加入（见下方）`)
      }
      const listed = failures.slice(0, 5).map(item => `${String(item?.path ?? '').split(/[\\/]/).pop()}：${item?.error ?? ''}`)
      const hidden = failures.length - listed.length
      if (hidden > 0) listed.push(`…另有 ${hidden} 篇`)
      return {
        notice: parts.join('，'),
        error: listed.length > 0 ? `以下 PDF 没能加入：\n${listed.join('\n')}` : '',
      }
    }

    // ---- 鼠标滑动多选(纯函数,test/batch-ui.test.js 直接断言) ----
    // 拖动划过的区间:锚点卡片与指针当前所在卡片之间(含两端)的 id,方向无关。两端都必须
    // 在"当前列表"里,所以搜索过滤掉的论文不会被区间顺带选上,列表外(已删除/换会话)也一样。
    function rangeIds(ids, anchorId, hoverId) {
      const list = Array.isArray(ids) ? ids : []
      const from = list.indexOf(anchorId)
      const to = list.indexOf(hoverId)
      if (from === -1 || to === -1) return []
      const [start, end] = from <= to ? [from, to] : [to, from]
      return list.slice(start, end + 1)
    }

    // 拖动只增不减:整段区间并入按下之前的选择,所以按"先选先到"的顺序去重。
    // 去重用 Set:一次滑动可能划过几百张卡片,O(n²) 的 includes 会让重渲染比划动还慢。
    function unionIds(...groups) {
      const merged = []
      const seen = new Set()
      for (const group of groups) {
        for (const id of Array.isArray(group) ? group : []) if (!seen.has(id)) { seen.add(id); merged.push(id) }
      }
      return merged
    }

    // Ctrl/⌘ 点击:切换单篇。
    function toggleId(ids, id) {
      return (Array.isArray(ids) ? ids : []).includes(id) ? ids.filter(value => value !== id) : [...(Array.isArray(ids) ? ids : []), id]
    }

    // 已经不在当前列表里的 id 不参与批量动作:批量删除后刷新、换会话、搜索过滤都走这一条,
    // 所以选中集合是派生值而不是清理出来的状态。
    function visiblePicked(picked, documents) {
      const attached = new Set((Array.isArray(documents) ? documents : []).map(document => document?.id))
      return (Array.isArray(picked) ? picked : []).filter(id => attached.has(id))
    }

    // 从事件目标拿到所在论文卡片:拖动靠它判断指针划到了哪张卡片上。
    function cardIdOf(target) {
      const card = typeof target?.closest === 'function' ? target.closest('[data-paper-id]') : null
      return String(card?.getAttribute?.('data-paper-id') ?? card?.dataset?.paperId ?? '')
    }

    // 批量动作后的侧栏文案(纯函数):计数一律用宿主给的口径,失败明细最多列 5 篇。
    // "注入 N 篇"要说清是下一轮才生效,以及每篇都会带一份章节目录——批量注入最容易踩的
    // 就是上下文长度。
    function batchReport(action, result) {
      const updated = action === 'delete' ? (result?.removed ?? 0) : (result?.updated ?? 0)
      const unchanged = result?.unchanged ?? 0
      const failures = result?.failures ?? []
      const skipped = result?.skipped ?? failures.length
      const subject = action === 'delete' ? '移除' : action === 'uninject' ? '取消注入' : '注入'
      const parts = [action === 'delete'
        ? `已从当前会话面板移除 ${updated} 篇论文（解析结果仍留在插件数据目录里）`
        : action === 'uninject'
          ? `已取消注入 ${updated} 篇论文，下一轮起模型不再收到它们的章节目录`
          : `已把 ${updated} 篇论文的章节目录排进下一轮${unchanged > 0 ? `，另有 ${unchanged} 篇本来就在注入集合里` : ''}`]
      if (action === 'inject' && updated >= 10) parts.push('每篇都会带一份章节目录，上下文会明显变长')
      if (skipped > 0) parts.push(`${skipped} 篇没能${subject}`)
      const lines = failures.slice(0, 5).map(item => {
        const name = String(item?.pdfName ?? '').trim() || `${String(item?.documentId ?? '').slice(0, 8)}…`
        return `${name}：${item?.error ?? ''}`
      })
      if (skipped > lines.length) lines.push(`…另有 ${skipped - lines.length} 篇`)
      return { notice: parts.join('；'), error: lines.length > 0 ? `没能${subject}的论文：\n${lines.join('\n')}` : '' }
    }

    // ---- 一键翻译的文案（D177,纯函数）----
    // 与 batchReport 分开：那个的动作是「关联」，语义（移除 / 取消注入 / 注入）与翻译无关；
    // 硬塞进去只会让一个函数里出现两套互不相干的 subject 映射。
    // 📌 不说「已翻译」，只说「已排队」—— 这次请求只做到入队，真实进度由任务条跟（与 P12 同一口径：
    // 200 不代表译完）。
    // 📌 「已翻完」用 unchanged 的口径：宿主判「零个待译块」用的就是真正翻译那一套判据，
    // 不是「文件存在」。没译文而翻不了的（缺 Markdown / 缺块列表）在 failures 里单独说。
    function batchTranslateReport(result, scope = '这个分类') {
      const queued = result?.queued ?? 0
      const blocks = result?.blocks ?? 0
      const unchanged = result?.unchanged ?? 0
      const already = result?.skipped ?? 0
      const failures = Array.isArray(result?.failures) ? result.failures : []
      const parts = []
      if (queued === 0 && unchanged === 0 && already === 0 && failures.length === 0) {
        parts.push(`${scope}里没有论文`)
      } else if (queued === 0) {
        parts.push(`${scope}里的论文都已翻译完成`)
      } else {
        parts.push(`已排队翻译 ${queued} 篇论文的 ${blocks} 个待译块`)
      }
      if (unchanged > 0) parts.push(`另有 ${unchanged} 篇本来就没有待译的块`)
      if (already > 0) parts.push(`${already} 篇已经在翻译队列里`)
      if (failures.length > 0) parts.push(`${failures.length} 篇没能排队`)
      const lines = failures.slice(0, 5).map(item => {
        const name = String(item?.pdfName ?? '').trim() || `${String(item?.documentId ?? '').slice(0, 8)}…`
        return `${name}：${item?.error ?? ''}`
      })
      if (failures.length > lines.length) lines.push(`…另有 ${failures.length - lines.length} 篇`)
      return {
        notice: parts.join('；'),
        error: lines.length > 0 ? `没能排队的论文：\n${lines.join('\n')}` : '',
      }
    }

    // ---- 阅读器(T16b 折行 + T17a 块渲染器,纯函数) ----
    // 把 /reader 的 blocks 折成渲染行:每行给出元素标签(heading → h3,其余 → p)、要显示的文字
    // 与"这段还没译"的标记。译文优先,zh 为空(缺字段、空串、纯空白)就退回原文并标 raw ——
    // 与 lib/outline.js 同一套 level 口径:text_level 1 是 h3,其余是 h4。
    //
    // T16b 的 key / id / tag / text / raw / sourceText 六个字段原样保留(既有调用方按它们读),
    // T17a 在其上补渲染类型与载荷:kind 是 9 类块类型之一(认不出的 type 一律按 para),
    // payload 是这一行怎么画,zhText / zhRaw / zhTranslated / sourceRaw 是两段各自的显示文本。
    // 纯文本行(图注等不成文的那几类)只带 text / sourceText,不写 payload —— 下游读不到
    // payload 就按原来的字符串渲染,不会把 undefined 当成一种渲染类型。
    //
    // 块两两之间至少有一行非空:**不跳过**没有可显示文本的块(空段落等),否则相邻的两块
    // 在渲染层里会挨到一起,块标记(data-block-id)就对不上页内位置了。
    //
    // 富渲染载荷(callback / kind / payload / inline / math)是**视图区**才要的:`options.render`
    // 为真才带上。缺省返回 T16b 的六字段形状 —— 在那里多挂字段会让按字段全等的既有断言全红,
    // 而只想要文字的那几个调用方本来也不需要载荷。
    function readerRows(blocks, options) {
      const rich = options?.render === true
      // 全文里真实存在的编号只扫一遍:每行都重新扫全篇是 O(n²),长论文里页面会卡死。
      const numbers = options?.numbers ?? readerNumbers(blocks)
      return (Array.isArray(blocks) ? blocks : [])
        .filter(block => block !== null && block !== undefined)
        .map((block, index) => {
          const sourceText = String(block.sourceText ?? '')
          // id 既当 key 也当 data-block-id:后续定位(划线/页面高亮)按它锚段落。缺 id 的块
          // 退回行号,免得整个列表的 key 都是 undefined。
          const id = typeof block.id === 'string' && block.id !== '' ? block.id : `block-${index}`
          const row = readerRowOf(block, index, id, sourceText, numbers)
          return rich ? row : pickReaderFields(row)
        })
    }

    /** T16b 的六字段形状:同一行剥掉渲染载荷。字段名与顺序都别动,既有调用方按它们读。 */
    function pickReaderFields(row) {
      return { key: row.key, id: row.id, tag: row.tag, text: row.text, raw: row.raw, sourceText: row.sourceText }
    }

    /**
     * 这一行**画不出任何东西**吗(空段落、没有正文的表格……)。
     *
     * MinerU 对双栏与图表页会产出**无文本的占位条目**(实测一篇 498 条里 31 条)。块模型照收
     * —— sourceText 为空仍产块,因为 id / page / bbox 是重解析对齐的指纹(见 blocks.js)。
     * 它们渲染成高度为 0 的 flex item,**仍然吃两边的 gap**:卷面上一片空白,却把前后段的
     * 间距撑开,还把「已显示 N 段」这个数抬高 31。
     *
     * 🔴 判据是「**任何一路渲染都出不来内容**」,不能只看 text:代码块走 payload.markdownText
     * (sourceText 为空也有围栏代码)、图块走 payload.imagePath(图注为空也有图)。只按 text 判
     * 会把这两类**有内容**的块一起折掉 —— 实测那 31 个空块里有 2 个代码块和 1 个图块。
     *
     * 纯函数,不改入参;没有渲染载荷时(T16b 六字段形状)只剩 text 可判。
     *
     * @param {unknown} row readerRows 的产物。
     * @returns {boolean}
     */
    function blankReaderRow(row) {
      if (row === null || typeof row !== 'object') return true
      if (String(row.text ?? '') !== '') return false
      const payload = row.payload
      if (payload === null || typeof payload !== 'object') return true
      for (const key of ['markdownText', 'imagePath', 'caption']) {
        if (typeof payload[key] === 'string' && payload[key] !== '') return false
      }
      return true
    }

    /** 单块 → 渲染行。拆出来只为让 readerRows 保持一行一块的形状;入参已由调用方归一到字符串。 */
    function readerRowOf(block, index, id, sourceText, numbers) {
      const translated = sourceDisplayOf(block)
      const row = {
        key: id,
        id,
        tag: block.type === 'heading' ? (block.level === 1 ? 'h3' : 'h4') : null,
        text: translated.text,
        raw: translated.raw,
        // 不做归一化:不是字符串就按 String() 的口径给(与 T16b 一致),不把非字符串静默吃成空串。
        sourceText,
      }
      row.kind = readerKindOf(block)
      // 定位(T18):页码供"跳到这一段所在的页",bbox 供原页高亮框。两者都按存在带上:
      // 缺 page / 没有合法 bbox 就留 null,**不编造坐标**。
      row.page = Number.isInteger(block?.page) && block.page >= 1 ? block.page : null
      row.bbox = Array.isArray(block?.bbox) && block.bbox.length === 4
        && block.bbox.every(value => typeof value === 'number' && Number.isFinite(value))
        ? block.bbox.slice()
        : null
      // 公式块:本体是 math.tex(blocks.js 已经剥掉外层 $$ 与 \tag),原文与译文指向同一个串。
      // 没有 tex 的 math 块(**只可能是手工构造的**)退回段落口径,不渲染成一行空白。
      const math = readerMathOf(block)
      if (math !== null) {
        const formula = sourceDisplayOf({ zh: block.zh, sourceText: math.tex })
        row.math = math
        row.text = formula.text
        row.raw = formula.raw
        row.sourceText = math.tex
        row.zhText = formula.text
        row.zhRaw = formula.raw
        row.zhTranslated = formula.raw === false
        row.sourceRaw = true
        row.payload = readerPayloadOf(block, sourceText, id)
        row.inline = { parts: [], source: '' }
        return row
      }
      const payload = readerPayloadOf(block, sourceText, id)
      // 参考文献块自己**就是**跳转目标:它的 [7] 指向自己,标出来只会让人点了个原地不动。
      //
      // 🔴 **编号制没认出任何标记时才走作者-年份制**,判据是「有没有非 text 片段」而不是
      // 「数组是不是空的」:没有编号的段落,inlineRefs 返回的是 `[{type:'text', …}]` ——
      // 数组非空,但一个标记都没有。早先按长度判,于是作者-年份那一路在生产路径上**永远
      // 不执行**:测试直接调 inlineAuthors 所以一直是绿的,界面上却怎么点都没反应。
      let parts = []
      if (payload.markdown === true && row.kind !== 'references') {
        const numbered = inlineRefs(sourceText, numbers)
        const cited = numbered.some(part => part.type !== 'text')
          ? numbered
          : inlineAuthors(sourceText, numbers?.authorYears)
        parts = cited.map((part, at) => inlinePart(part, index, at))
      }
      row.inline = { parts, source: parts.length > 0 ? sourceText : '' }
      row.zhText = translated.text
      row.zhRaw = translated.raw
      row.zhTranslated = translated.raw === false
      row.sourceRaw = true
      row.payload = payload
      return row
    }

    /** 块类型:表内 9 类之外的 type 一律按段落走,不抛错 —— 少一类样式远好过整篇打不开。 */
    function readerKindOf(block) {
      const type = typeof block?.type === 'string' ? block.type : ''
      return READER_KINDS.includes(type) ? type : 'para'
    }

    /** 公式块照 blocks.js 的口径独立剥掉外层 $$ 与 \tag{n};不是 math 块、tex 不是字符串时返回 null。 */
    function readerMathOf(block) {
      if (readerKindOf(block) !== 'math') return null
      const tex = block.math?.tex
      if (typeof tex !== 'string') return null
      return { tex, tag: typeof block.math?.tag === 'string' ? block.math.tag : '' }
    }

    /**
     * 行内片段的稳定 key:块 id + 下标就够定位,同一块的两段各自的片段也不会撞。
     *
     * 🔴 **必须把 raw / items 原样带过来**:这两个字段由 {@link inlineRefs} 给多标号
     * (`[41, 44, 13, 16]`)产出好后,这一层是通往悬停预览的**唯一通道**。
     * 早先只复制 key/type/value/text,它们在这里被静默丢掉 —— 下游 {@link paintCiteSpans}
     * 于是退回用 value 拼 `[41,44,13,16]`(无空格)去正文里找,而页面上真实的字带空格,
     * 结果单编号 `[23]` 能悬停、多标号一律没反应。丢字段不报错,所以肉眼查不出来。
     */
    function inlinePart(part, index, at) {
      const shape = {
        key: `${index}-${at}-${part.type}-${part.value ?? ''}`,
        type: part.type,
        value: part.value ?? '',
        text: part.text ?? '',
      }
      // 不带的字段**不补空值**:既有断言按字段全等,多一个 raw: undefined 也会红。
      if (part.raw !== undefined) shape.raw = part.raw
      if (part.items !== undefined) shape.items = part.items
      // 🔴 作者-年份制靠这两项才能落到 DOM 上:paintCiteSpans 把它们写成 data-cite-surname /
      // data-cite-year,showCite 再用这对键查浮层。丢了就只有标记没有内容 —— 悬停毫无反应,
      // 而且不报错。与 raw/items 被丢是同一类问题,只是那一次丢的是编号制。
      if (part.surname !== undefined) shape.surname = part.surname
      if (part.year !== undefined) shape.year = part.year
      return shape
    }

    // 阅读器布局(D46 + D75):右栏未展开 —— 或读不到展开状态 —— 恒定单栏,这时宽度再大也不并排;
    // 展开后按容器实际宽度与阈值判定,阈值默认 900 且含等号(正好 900 就是双栏)。
    // ---- 译文 / 对照开关与可见行(T17a,纯函数) ----
    // 作用面是"译文段 + 原文段",与并排布局(D46/D75)的"译文列 + 原文列"正交:并排时每一行
    // 本来就并排显示两份,这个开关再叠上去只会多出一份重复的原文,所以 layout 为 split 时
    // 它一律不生效。
    const READER_MODES = Object.freeze(['zh', 'bi'])
    function readerMode(value) {
      return READER_MODES.includes(value) ? value : 'zh'
    }

    /**
     * 原文 / 译文的显示文本:译文是空白(缺字段、空串、纯空白)视为没有译文;原文照给。
     * 与 T16b 的 readerRows 同一口径,两处必须一起改 —— 一边说"有译文"、另一边说"没有",
     * 用户就会看到同一行既显示译文又标着"未翻译"。
     *
     * @param {unknown} block /reader 的块。
     * @returns {{text: string, raw: boolean}}
     */
    function sourceDisplayOf(block) {
      const translated = typeof block?.zh === 'string' ? block.zh : ''
      return {
        text: translated.trim() === '' ? String(block?.sourceText ?? '') : translated,
        raw: translated.trim() === '',
      }
    }

    /**
     * 脚注（`note` 块）在正文流里的位置：**收拢到它所在页的最后一块之后**（用户裁定：页尾脚注带）。
     *
     * 为什么必须挪：块序是 MinerU 的阅读顺序，`page_footnote` 常落在左栏末尾 —— 于是它正好
     * 夹在两段正文中间（实测 SCM4LLMs 第 1 页：脚注画在页底，块序里却紧接「To address this
     * limitation…」）。译文段被合并重排后，这条只剩 URL 的短行横在中间尤其扎眼。
     * 同一判断在 PDF 文字层那侧早就有（`pdf-page.js` 的 MARGIN_KINDS 把页眉页脚脚注排到正文
     * 之后），这里是把它搬进正文流：判据是块类型，不是几何位置。
     *
     * 判据只看**块自带的页码**：没有页码的块（旧产物、手工构造）留在原位，不猜。
     * 🔴 幂等：已经是页末的脚注再过一遍仍落到页末，所以调用方可以重复用。
     *
     * @param {unknown} rows readerRows 的产物（按块序）。
     * @returns {object[]} 脚注收拢后的新数组，原数组不动。
     */
    function groupPageNotes(rows) {
      const list = Array.isArray(rows) ? rows : []
      const out = []
      let pending = []
      let pendingPage = null
      const flush = () => {
        for (const row of pending) out.push(row)
        pending = []
        pendingPage = null
      }
      for (const row of list) {
        if (row === null || row === undefined) continue
        const page = Number.isInteger(row.page) && row.page >= 1 ? row.page : null
        if (row.kind === 'note' && page !== null) {
          // 脚注按页暂存，换页时才落盘 —— 于是它永远接在该页最后一块之后。
          if (pendingPage !== null && pendingPage !== page) flush()
          pendingPage = page
          pending.push(row)
          continue
        }
        // 走到别的页了：上一页的脚注落在这里，正好接在该页最后一块之后。
        if (pendingPage !== null && page !== null && page !== pendingPage) flush()
        out.push(row)
      }
      flush()
      return out
    }

    /**
     * 给脚注行盖章：`note` 让渲染层画成脚注样式，`band` 标出**一段连续脚注的第一条**
     * （带子头「本页脚注」只插这一条之前）。
     *
     * 不是脚注行时**一个字段都不补** —— 既有断言按字段全等，多一个 `note: undefined` 也会红。
     */
    function noteLineOf(line, isNote, previous) {
      if (!isNote) return line
      line.note = true
      if (previous?.note !== true) line.band = true
      return line
    }

    /**
     * 把渲染行摊成真正要画的段列表。一行的标(标题 / 公式)只有一份:标在译文段上;没有译文时
     * 标连同原文一起退到原文段,免得原文段顶着正文样式。
     *
     * 行里没有标记位(没有标、也没有译文)时**不**按旧口径补一份原文 —— 那会让一个已经被
     * 渲染层收起来的块凭空多出一段。
     *
     * @param {unknown} rows readerRows 的产物。
     * @param {unknown} value 'src' 只出原文,'zh' 只出译文段,'bi' 逐段附原文;取值非法按 'zh'。
     * @param {unknown} layout 'split' 时本开关不生效(并排列已经逐段配好了对)。
     * @returns {Array<{key: string, id: string, tag: string|null, text: string, raw: boolean, column: string, drawFigure: boolean}>}
     */
    function visibleRows(rows, value, layout) {
      // 脚注先收拢到页末（见 groupPageNotes），再摊段 —— 三档视图因此看到同一份顺序。
      const list = groupPageNotes(rows)
      const bilingual = layout !== 'split' && readerMode(value) === 'bi'
      const visible = []
      for (const row of list) {
        if (row === null || row === undefined) continue
        // 'src' = 纯英文正文档（D183）。整段只出 sourceText，不带任何译文 —— 它与双语档
        // 的原文段共用同一条 readerLine，但**标题标照挂**：这一档里英文就是唯一正文，
        // 标题不该退化成段落样式（双语档里标挂译文段，因为那里译文才是主层）。
        const note = row.kind === 'note'
        if (value === 'src') {
          visible.push(noteLineOf(readerLine(row, row.sourceText, true, 'src'), note, visible[visible.length - 1]))
          continue
        }
        // 译否只看 zhTranslated:公式块的原文与译文是同一个 TeX,拿文本内容判不出来。
        if (row.zhTranslated === true) {
          // 🔴 双语恒定**原文在上、译文在下**（D135，用户裁定：不给顺序开关）。
          // 图块只画一次：这一档里同一块出**两条行**，两条都画图就是同一张图上下各一份
          // （用户截图报过）。图跟着译文段走，与"标挂在译文段上"同一口径。
          // 🔴 脚注在双语档只出一条（用户裁定）：脚注多是 URL / 致谢标记，同一句上下抄两遍
          // 只是把带子撑长。有译文用译文，没译文退回原文 —— 与译文档那一支同一口径。
          if (bilingual && !note) visible.push(readerLine(row, row.sourceText, true, 'src', false))
          visible.push(noteLineOf(readerLine(row, row.zhText, false, 'zh'), note, visible[visible.length - 1]))
        } else {
          visible.push(noteLineOf(readerLine(row, row.sourceText, true, 'src'), note, visible[visible.length - 1]))
        }
      }
      return visible
    }

    /**
     * 双栏布局的两列。🔴 **按块一一对应:每一块在两列里都各有一条。**
     *
     * 少了这一条,没译的段落只会出现在原文列 —— 译文列凭空缺一段,它后面的全部段落
     * 相对原文整体上移,读者看到的译文与原文不再是同一段。T16b 就是这个行为(两列都画
     * 全部块,缺译文那侧退回原文并标 raw),不能因为加了开关重构而丢掉。
     *
     * @param {unknown} rows readerRows 的富渲染产物。
     * @returns {{zh: object[], src: object[]}} 两条等长、按同一块顺序对齐的列。
     */
    function splitLines(rows) {
      const list = groupPageNotes(rows)
      const zh = []
      const src = []
      for (const row of list) {
        if (row === null || row === undefined) continue
        // 译否只看 zhTranslated:公式块的原文与译文是同一个 TeX,拿文本内容判不出来。
        const translated = row.zhTranslated === true
        const note = row.kind === 'note'
        // 两列各自算带子头：并排时两列是两条独立的流（见 readerBlockNode 的 data-footnote-band）。
        zh.push(noteLineOf(readerLine(row, translated ? row.zhText : row.sourceText, !translated, 'zh'), note, zh[zh.length - 1]))
        src.push(noteLineOf(readerLine(row, row.sourceText, true, 'src'), note, src[src.length - 1]))
      }
      return { zh, src }
    }
    // ---- 目录抽屉(T20,纯函数) ----
    /** 目录行的形状:`缩进 + "- " + 标题`,标题后面可能缀着 `[b:start .. b:end]`。 */
    const OUTLINE_ITEM = /^([ \t]*)-[ \t](.*?)(?:[ \t]*\[b:(\S+)[ \t]*\.\.[ \t]*b:(\S+)\])?[ \t]*$/

    /**
     * 把宿主下发的目录文本拆成**可点的行**。
     *
     * 🔴 为什么要拆:这一份原来是原样丢进 pre 的,一行都点不动 —— 用户实测报的就是
     * 「目录块的每一行不可点击并跳转」。可点的前提是每行知道自己对应**哪一块**,
     * 而这件事只有行尾那个 `[b:start .. b:end]` 说得出来,所以解析放在客户端,
     * 宿主那一侧的目录文本格式一个字节都不动。
     *
     * 三种行各有各的去处:
     *   1. 解析成条目**且**带块 id → 可点,点了跳到 startId;
     *   2. 解析成条目但**没有**块 id(降级路径 lineOutline:老产物 / MinerU 降级 /
     *      块列表缺失)→ 画成一行文字,**不可点** —— 跳不到东西的按钮比没有按钮更坏;
     *   3. 解析不出条目(「…目录已截断」那条尾巴)→ 当说明文字画,同样不可点。
     *
     * 缩进按**空格数**折成层级(2 空格一档,封顶 6 档):不认 tab 宽度这类渲染期才知道的
     * 东西,纯函数才测得动。层级只影响缩进多少,不影响能不能点。
     *
     * @param {unknown} text 宿主下发的目录文本。
     * @returns {Array<{key: string, label: string, blockId: string, depth: number, note: boolean}>}
     */
    function outlineEntries(text) {
      if (typeof text !== 'string' || text === '') return []
      return text.replace(/\r\n?/g, '\n').split('\n').map((line, index) => {
        const key = 'outline-' + String(index)
        const parsed = OUTLINE_ITEM.exec(line)
        if (parsed === null) return { key, label: line.trim(), blockId: '', depth: 0, note: true }
        return {
          key,
          label: parsed[2].trim(),
          blockId: parsed[3] ?? '',
          depth: Math.min(6, Math.floor(parsed[1].replace(/\t/g, '  ').length / 2)),
          note: false,
        }
      }).filter(entry => entry.note === false || entry.label !== '')
    }

    /**
     * 把待滚动目标**标记到 DOM 上**,真正的滚动交给后面那条 effect。
     *
     * 🔴 为什么不能在这里直接滚:`jumpToBlockId` 里 `setReaderPage` 会把正文整块换掉,
     * 同步 `scrollIntoView` 滚的是**换掉之前**那批节点 —— 位置随即被新节点顶走。
     * 所以顺序必须是「改状态 → 等这一帧 DOM → 再滚」,这正是 pendingScrollRef 那条
     * effect 的形态。它原来的依赖 `[reader, paneView]` 对目录跳转**不成立**(块还是那批块),
     * 于是这里先把目标落到 DOM 的 data 属性上,再由依赖里带上目标的那条 effect 接手。
     *
     * 已经在目标上(`data-current="true"` 那一行)就不登记:再滚一次只会把读者往下拽半屏。
     * 找不到这一块也照样登记 —— 正文可能还没换页,effect 那一轮会落空,但目标不丢。
     *
     * @param {unknown} container 正文滚动容器(.paper-reader-layout)。
     * @param {string} blockId 目标块 id。
     * @returns {boolean} 是否登记了待滚动目标。
     */
    function markScrollTarget(container, blockId) {
      if (typeof blockId !== 'string' || blockId === '') return false
      if (container !== null && typeof container?.querySelectorAll === 'function') {
        for (const node of container.querySelectorAll('[data-block-id]')) {
          if (typeof node?.getAttribute !== 'function') continue
          if (node.getAttribute('data-block-id') !== blockId) continue
          if (node.getAttribute('data-current') === 'true') return false
          break
        }
      }
      if (typeof container?.setAttribute === 'function') container.setAttribute('data-scroll-target', blockId)
      return true
    }

    // ---- 划线与笔记(T19,纯函数) ----
    /**
     * 把 /reader 下发的划线按**块**归并:一块 → 它的全部划线。
     *
     * 视图按块取"这块有没有划线、取什么色"即可,不必每行都扫一遍整张划线表
     * (一篇几十条划线 × 几百个块,每次渲染都是平方级)。
     *
     * 🔴 只认 `anchor === 'exact'` 的划线:orphan(块已不在)与 stale(原话找不到)都**不能**
     * 画在正文上 —— 画了就是在断言一个已经对不上的位置。它们照常进笔记面板(带标记),
     * 用户能看见、能删,只是不落在正文里。
     *
     * @param {unknown} marks /reader 的 marks(resolveMarks 的产物)。
     * @returns {Map<string, object[]>} blockId → 该块的划线,按面板顺序。
     */

    /**
     * 将 PDF 原生字形宽度和后继词的物理空隙分别映射到 CSS。
     * 不能把 (字框 + gap) 一起分摊给字形：这会把本词最后一个字母推向下一个词，
     * 而浏览器的选区、插入光标又按实际字形推进量走，最终表现为蓝色选区水平偏移。
     *
     * 有尾空格时，letter-spacing 也会作用于这个空格，所以 word-spacing 必须减掉它。
     * 返回的长度遵循：字形 = wordWidth；字形 + 尾空格 = wordWidth + gap。
     */
    function pdfWordMetrics(text, wordWidth, gap, measure) {
      const raw = String(text ?? '')
      const glyphs = raw.replace(/\s+$/, '')
      const count = Array.from(glyphs).length
      if (!(wordWidth > 0) || count === 0 || typeof measure !== 'function') return null
      const glyphWidth = measure(glyphs)
      const trailingWidth = measure(raw) - glyphWidth
      if (!Number.isFinite(glyphWidth) || !Number.isFinite(trailingWidth)) return null
      const letterSpacing = (wordWidth - glyphWidth) / count
      return {
        letterSpacing,
        wordSpacing: glyphs.length !== raw.length ? gap - trailingWidth - letterSpacing : 0,
      }
    }

    /**
     * 一个块在某一页上的**完整正文**（所有 part 合起来）。
     *
     * 🔴 块可能被拆成多段 DOM（见宿主 pdf-page.js 的 splitRuns），但划线校验、
     * 高亮定位、引用识别都按**整块**做 —— 只取第一段会漏掉被图或公式隔开的另一半。
     * 与宿主 pdfBlockText 同口径：有 fullText 就用它，否则把各段拼起来。
     */
    function pdfBlockTextOf(groups, blockId) {
      const parts = (Array.isArray(groups) ? groups : []).filter(group => group?.id === blockId)
      if (parts.length === 0) return ''
      return parts[0].fullText ?? parts.map(part => part.text).join(' ')
    }

    /**
     * 将 PDFium 原生字符的每个起点转换成浏览器可渲染的字符推进宽度。
     * 单词字体、字重、连字均不可假定等于浏览器 serif，所以不能再让
     * 所有字母平分整词宽差。非法、倒序、叠字或不匹配的字符回退整词布局。
     */
    function pdfGlyphAdvances(word, scale) {
      const raw = String(word?.text ?? '')
      const core = raw.replace(/\s+$/, '')
      const trailing = raw.slice(core.length)
      const chars = word?.chars
      const box = word?.bbox
      if (!Array.isArray(chars) || chars.length === 0 || !Array.isArray(box) || !(scale > 0)
        || (trailing !== '' && trailing !== ' ')
        || !chars.every(char => typeof char?.text === 'string'
          && Array.from(char.text).length === 1 && Array.isArray(char.bbox)
          && char.bbox.length === 4 && char.bbox.every(Number.isFinite))
        || chars.map(char => char.text).join('') !== core) return null
      const left = box[0], right = box[2]
      if (!Number.isFinite(left) || !Number.isFinite(right) || !(right > left)
        || Math.abs(chars[0].bbox[0] - left) > 0.1) return null
      const spans = []
      for (let i = 0; i < chars.length; i++) {
        const start = chars[i].bbox[0]
        const end = i + 1 < chars.length ? chars[i + 1].bbox[0] : right
        if (start < left - 0.1 || end > right + 0.1 || end - start < 0.01) return null
        spans.push({ text: chars[i].text, advance: (end - start) * scale })
      }
      if (trailing) spans.push({ text: ' ', advance: Math.max(0, Number(word.gap) || 0) * scale })
      return spans
    }

    function selectionCount(text) {
      const source = String(text ?? '')
      const characters = (source.match(/\p{Script=Han}/gu) ?? []).length
      const words = (source.replace(/\p{Script=Han}/gu, ' ')
        .replace(/(\p{L})[-\u00ad]\s*\n\s*(?=\p{L})/gu, '$1')
        .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’\u2010\u2011-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu) ?? []).length
      return [characters ? characters + ' 字' : '', words ? words + ' 词' : ''].filter(Boolean).join(' · ') || '0 字'
    }

    /** 选区释义的防抖。松手之后等一小会儿再发 —— 拖动选区的 mouseup 可能连着来两次。 */
    const GLOSS_DEBOUNCE_MS = 250
    /** 超过这么久还没回就换一句更准的话:多半是整篇翻译正占着全局闸门的并发名额。 */
    const GLOSS_SLOW_MS = 1500

    /**
     * 选区里有没有**可翻译的文字**:至少要有一个 Unicode 字母或数字。
     *
     * 🔴 与宿主 lib/gloss.js 的 hasTranslatableText 逐字同口径,两处都挡一次:客户端挡是为了
     * 不白发一次请求,宿主挡是因为那条路由是**对外唯一入口** —— 绕过界面直接 POST 也得挡住。
     *
     * 这条不是防御式编程,是实测出来的(见 gloss.js 的模块注释):参考段里带着论文标题时,
     * 选中一个纯符号会让本地的 1.8B 无视选区、直接把论文标题翻出来当答案。
     */
    function hasTranslatableText(text) {
      return typeof text === 'string' && TRANSLATABLE_TEXT.test(text)
    }
    const TRANSLATABLE_TEXT = /[\p{L}\p{N}]/u

    /**
     * 一次释义的状态键:**论文** + 块 id + 原话。
     *
     * 🔴 论文 id 是键里不可省的一段：块 id 在不同论文之间重复是**正常情况**（每篇都从
     * `p1-p1` 开始）。只按块 id + 原话取键时，先看 A 的 "The bank manages deposits."、
     * 再切到 B 的同名块 "The river bank is covered in grass." 选同一个 bank，会直接命中
     * A 的"银行"—— 错误释义不只停在屏幕上，还会随 B 的划线一起落盘。
     *
     * 这个键同时是"晚到的回复还是不是当前这一条"的判据，所以换篇时必须让旧键整体失效
     * （openReader / closeReader 里清缓存，见那边的注释）。
     */
    function glossKeyOf(documentId, blockId, quote) {
      return [documentId, blockId, quote].map(value => String(value ?? '')).join('\u0000')
    }

    /** 新划线的默认颜色。与 reader-store.js 的 DEFAULT_READER_COLOR 同值(那边是落盘口径)。 */
    const DEFAULT_MARK_COLOR = 'yellow'

    /** 四种划线颜色与它们的中文名。取值必须与 reader-store.js 的 READER_COLORS 一致。 */
    const MARK_COLORS = Object.freeze([
      { value: 'yellow', label: '黄' },
      { value: 'green', label: '绿' },
      { value: 'blue', label: '蓝' },
      { value: 'pink', label: '粉' },
    ])

    /**
     * 把 /reader 下发的边注按块归并:一块 → 它的全部讨论线程。
     *
     * 与 markGroups 同样只做一次遍历,视图按块取"这块有没有讨论"即可。
     * 🔴 **不筛 orphan**:块不在的边注照样要在面板里列出来(用户能看到、能删),
     * 只是不挂在正文的块上 —— 与划线同一口径。
     *
     * @param {unknown} threads /reader 的 threads(resolveThreads 的产物)。
     * @returns {Map<string, object[]>} blockId → 该块的线程。
     */
    function threadGroups(threads) {
      const groups = new Map()
      for (const thread of Array.isArray(threads) ? threads : []) {
        if (thread === null || typeof thread !== 'object') continue
        if (typeof thread.blockId !== 'string' || thread.blockId === '') continue
        const list = groups.get(thread.blockId)
        if (list === undefined) groups.set(thread.blockId, [thread])
        else list.push(thread)
      }
      return groups
    }

    /** 一条线程的状态文案。待回答要显眼,已回答不必再提醒。 */
    function threadStatus(thread) {
      if (thread?.orphan === true) return '段落已不在'
      return thread?.status === 'answered' ? '' : '等待回答'
    }

    /**
     * 用量面板那一行的文案（T24）。
     *
     * 数字缺失一律当 0:老宿主不下发 usage、或账本被删过,面板显示 0 而不是 undefined。
     * 计数口径与宿主 TokenUsage 一致 —— totalTokens 是**含缓存**的合计,不是 input+output。
     */
    function usageText(usage) {
      if (usage === null || typeof usage !== 'object') return ''
      const count = value => (Number.isFinite(value) && value > 0 ? value : 0)
      return `翻译用量 · ${count(usage.calls)} 次调用 · 输入 ${count(usage.inputTokens)} · 输出 ${count(usage.outputTokens)} · 合计 ${count(usage.totalTokens)} tokens`
    }

    /**
     * 把 /library 的 items 按用户标记分组（T21）。
     *
     * 四组各自独立（用户裁定：多标签 + 星标 / 阅读状态 / 置顶各自独立），所以一篇可以同时出现在
     * 星标组与某个标签组里 —— 这不是重复，是两个不同的视角。
     * 已进回收站的条目**不进任何正常分组**，只出现在回收站组；否则"删了还在"会让人以为没删掉。
     *
     * 纯函数、不改入参，缺字段一律按"没有"处理（老宿主 / 手改坏的文件都不该让列表炸掉）。
     *
     * @param {unknown} items /library 返回的 items
     * @returns {{starred: object[], pinned: object[], unread: object[], reading: object[], read: object[],
     *   trashed: object[], tags: Map<string, object[]>}}
     */
    function libraryGroups(items) {
      const groups = {
        starred: [], pinned: [], unread: [], reading: [], read: [], trashed: [],
        tags: new Map(),
      }
      for (const entry of Array.isArray(items) ? items : []) {
        if (entry === null || typeof entry !== 'object') continue
        const item = entry.item ?? {}
        if (item.trashed === true) { groups.trashed.push(entry); continue }
        if (item.starred === true) groups.starred.push(entry)
        if (item.pinned === true) groups.pinned.push(entry)
        const status = ['unread', 'reading', 'read'].includes(item.status) ? item.status : 'unread'
        groups[status].push(entry)
        for (const tag of Array.isArray(item.tags) ? item.tags : []) {
          if (typeof tag !== 'string' || tag === '') continue
          const list = groups.tags.get(tag)
          if (list === undefined) groups.tags.set(tag, [entry])
          else list.push(entry)
        }
      }
      return groups
    }

    /**
     * 库列表的排序（T21）。置顶**恒定在最前**，与排序方式无关 —— 否则"置顶"在一换排序后
     * 就失去意义。同一档内按所选方式排；方式认不出时退回「最近加入」。
     *
     * 时间缺失（还没落过 item.json 的论文 added 是空串）排在最后，而不是当成"很久以前"：
     * 它表达的是"还没登记"，不是"很旧"。
     *
     * 年份两支（`year-desc` 新→旧 / `year-asc` 旧→新）与宿主 catalog 同一条规则：取书目年份的
     * 第一段四位数字，**缺年份的论文两个方向都排最后**（升序时顶到最前等于宣称「它最早」）。
     */
    function librarySort(items, mode) {
      const list = [...(Array.isArray(items) ? items : [])]
      const timeOf = value => (typeof value === 'string' && value !== '' ? Date.parse(value) : NaN)
      const yearOf = value => {
        const found = /(\d{4})/.exec(String(value ?? ''))
        return found === null ? null : Number(found[1])
      }
      const compare = (left, right) => {
        if (mode === 'title') return String(left.pdfName ?? '').localeCompare(String(right.pdfName ?? ''), 'zh')
        if (mode === 'year-desc' || mode === 'year-asc') {
          const a = yearOf(left.year)
          const b = yearOf(right.year)
          if (a === null && b === null) return 0
          if (a === null) return 1
          if (b === null) return -1
          return mode === 'year-asc' ? a - b : b - a
        }
        if (mode === 'opened') {
          const a = timeOf(left.item?.lastOpened)
          const b = timeOf(right.item?.lastOpened)
          if (Number.isNaN(a) && Number.isNaN(b)) return 0
          if (Number.isNaN(a)) return 1
          if (Number.isNaN(b)) return -1
          return b - a
        }
        const a = timeOf(left.item?.added)
        const b = timeOf(right.item?.added)
        if (Number.isNaN(a) && Number.isNaN(b)) return 0
        if (Number.isNaN(a)) return 1
        if (Number.isNaN(b)) return -1
        return b - a
      }
      return list.sort((left, right) => {
        const pin = (right.item?.pinned === true ? 1 : 0) - (left.item?.pinned === true ? 1 : 0)
        if (pin !== 0) return pin
        return compare(left, right)
      })
    }

    function markGroups(marks) {
      const groups = new Map()
      for (const mark of Array.isArray(marks) ? marks : []) {
        if (mark === null || typeof mark !== 'object') continue
        if (mark.anchor !== 'exact' || typeof mark.blockId !== 'string' || mark.blockId === '') continue
        const list = groups.get(mark.blockId)
        if (list === undefined) groups.set(mark.blockId, [mark])
        else list.push(mark)
      }
      return groups
    }

    /**
     * 笔记面板的线性列表:**按原文顺序**,与正文的先后一致。
     *
     * 与 markGroups 相反,这里**不筛 anchor** —— 面板正是用户找回"对不上的划线"的地方,
     * 筛掉就等于把用户的笔记弄丢了。每条带一个状态文案,由视图渲染。
     *
     * 🔴 **一组划线合并成一行**（D46）：一次跨块拖选在用户眼里是**一次选择**，不是 N 条碎片。
     * 合并后的行：
     *   · `quote` 按段顺序拼起来（段间一个空格）；
     *   · `gloss` 也按段拼（每段各存自己那段译文，这里只是显示时合起来）；
     *   · `anchor` / `status` 取**最坏**的那一档 —— 组里有一段对不上，这一行就该带标记；
     *   · `id` 用组里第一条：宿主按 `groupId` 解析整组，改笔记/删除都作用于它。
     *
     * 单条（没有 `groupId`）原样返回，一行一条 —— 与加多段之前逐字节一致。
     *
     * @param {unknown} marks /reader 的 marks。
     * @returns {Array<{mark: object, status: string}>} 按 resolveMarks 已排好的顺序。
     */
    function noteRows(marks) {
      const list = Array.isArray(marks) ? marks : []
      const rows = []
      const at = new Map()
      for (const mark of list) {
        if (mark === null || typeof mark !== 'object') continue
        const groupId = typeof mark.groupId === 'string' ? mark.groupId : ''
        if (groupId === '') { rows.push({ mark, status: markStatus(mark) }); continue }
        const index = at.get(groupId)
        if (index === undefined) {
          at.set(groupId, rows.length)
          rows.push({ mark, status: markStatus(mark), members: [mark] })
        } else {
          rows[index].members.push(mark)
        }
      }
      return rows.map(row => {
        if (row.members === undefined || row.members.length < 2) {
          return { mark: row.mark, status: row.status }
        }
        const members = row.members
        const worst = members.map(markStatus).includes('段落已不在') ? 'orphan'
          : members.map(markStatus).includes('译文已改') ? 'stale' : row.mark.anchor
        return {
          mark: {
            ...row.mark,
            quote: members.map(member => member.quote).filter(Boolean).join(' '),
            gloss: members.map(member => String(member.gloss ?? '')).filter(gloss => gloss !== '').join('\n'),
            anchor: worst,
          },
          status: worst === 'orphan' ? '段落已不在' : worst === 'stale' ? '译文已改' : '',
          members,
        }
      })
    }

    /** 一条划线的状态文案。三档互斥,只认 anchor,不猜。 */
    function markStatus(mark) {
      if (mark?.anchor === 'orphan') return '段落已不在'
      if (mark?.anchor === 'stale') return '译文已改'
      return ''
    }

    // ---- 划线的文本级高亮(D167) ----
    /** 代码围栏:含围栏的显示文本整段跳过 —— 围栏里是逐字内容,<mark> 进去会渲染成字面量。 */
    const QUOTE_FENCE = String.fromCharCode(96).repeat(3)

    /**
     * 在一段文本里定位原话,口径与宿主 reader-store.js 的 locateQuoteInText **一致**:
     * 唯一命中直接用;多处命中逐处用 prefix/suffix 校验,取第一个上下文对得上的;
     * 都对不上退回第一处(消歧失败不算不命中)。原话不在 → -1。
     *
     * 🔴 不共用那一份实现:客户端半的 require 表只给 react 与 PLATFORM_MODULES,引不到
     * 宿主侧模块 —— 镜像一份,两边注释都钉住「改一处要改两处」。
     */
    function locateQuoteInText(text, quote, prefix, suffix) {
      if (text === '' || quote === '') return -1
      const first = text.indexOf(quote)
      if (first < 0) return -1
      if (text.indexOf(quote, first + 1) < 0) return first
      for (let at = first; at >= 0; at = text.indexOf(quote, at + 1)) {
        const before = prefix === '' || (at >= prefix.length && text.slice(at - prefix.length, at) === prefix)
        const after = suffix === '' || text.slice(at + quote.length, at + quote.length + suffix.length) === suffix
        if (before && after) return at
      }
      return first
    }

    /**
     * Unicode 上/下标字形 → ASCII。判命中前，原话与屏上文字必须先折到同一形态：
     * 用户框选到的是**屏上渲染后**的字形（`attaⁱns`），而 D150/D165 之后屏上真正显示的
     * 是 `attains` —— 不折就永远对不上。折回是等长替换，所以折出来的下标仍能直接用。
     *
     * 🔴 与宿主 reader-store.js 的同一张表镜像（改一处要改两处）。
     */
    const SCRIPT_FOLD = Object.freeze({
      '\u2070': '0', '\u00b9': '1', '\u00b2': '2', '\u00b3': '3', '\u2074': '4', '\u2075': '5',
      '\u2076': '6', '\u2077': '7', '\u2078': '8', '\u2079': '9',
      '\u207a': '+', '\u207b': '-', '\u207c': '=', '\u207d': '(', '\u207e': ')', '\u207f': 'n', '\u2071': 'i',
      '\u2080': '0', '\u2081': '1', '\u2082': '2', '\u2083': '3', '\u2084': '4', '\u2085': '5',
      '\u2086': '6', '\u2087': '7', '\u2088': '8', '\u2089': '9',
      '\u208a': '+', '\u208b': '-', '\u208c': '=', '\u208d': '(', '\u208e': ')',
    })
    /** 上/下标折回 ASCII；等长，所以折出来的下标能直接当显示文本的下标用。 */
    const foldScript = value => Array.from(String(value), ch => SCRIPT_FOLD[ch] ?? ch).join('')
    /** Markdown 反斜杠转义还原：`lives\_in` → `lives_in`（渲染之后屏上就是这个）。 */
    const unescapeMarkdown = value => String(value).replace(/\\([!-/:-@\[-\x60{-~])/g, '$1')

    /**
     * 原话的候选形态，**按优先级**：原样 → 折上下标 → 还原 Markdown 转义 → 两者都做。
     * 逐个拿去屏上文字里试，第一个命中的就是它。去重，避免同一个串试两遍。
     */
    function quoteCandidates(quote) {
      const list = [quote, foldScript(quote), unescapeMarkdown(quote), foldScript(unescapeMarkdown(quote))]
      return [...new Set(list)]
    }

    /** 短于这个长度的原话不用括号法判（太短，首尾随便就对上一堆）。与宿主同值。 */
    const BRACKET_MIN_QUOTE = 32
    /** 首尾两截各自至少要这么长。 */
    const BRACKET_MIN_SIDE = 8
    /** 首尾两截合起来至少要盖住原话的这个比例。 */
    const BRACKET_MIN_COVERAGE = 0.6

    /**
     * 括号法：原话的**首尾两截**都在屏上文字里、合起来盖住原话的大部分，就判命中。
     *
     * 🔴 为什么必须有它：公式段在屏上是 KaTeX 渲染出来的，MathML 臂与 HTML 臂**都会留在**
     * textContent 里，用户框选到的是这两臂拼起来的串，而屏上正文里那一处是渲染后的另一串。
     * 逐字永远对不上，但句子首尾那两截大白话两边都有 —— 用它们夹出区间即可。
     *
     * 缺口必须**长得像渲染噪声**（含数学/标记字符）：否则就是在把两个被换掉的词硬桥过去。
     * 与宿主 reader-store.js 的 bracketSpan 同口径（改一处要改两处）。
     */
    function bracketSpan(text, quote) {
      if (text === '' || quote.length < BRACKET_MIN_QUOTE) return null
      const head = quoteHeadInText(quote, text)
      const tail = quoteTailInText(quote, text)
      if (head.length < BRACKET_MIN_SIDE || tail.length < BRACKET_MIN_SIDE) return null
      if (head.length + tail.length < Math.ceil(quote.length * BRACKET_MIN_COVERAGE)) return null
      const start = text.indexOf(head)
      const end = text.lastIndexOf(tail) + tail.length
      if (end <= start) return null
      const gap = text.slice(start + head.length, end - tail.length)
      if (gap.trim() !== '' && /[$\\{}^_]/.test(gap) === false) return null
      return { start, end, head, tail }
    }

    /**
     * 把一条划线按**屏上这份显示文本**算出文本级高亮区间:原话定位到了返回
     * `{ quote, start, end }`(start/end 是区间在显示文本里的下标,不含自身),
     * 定位不到返回 null —— 调用方退回块级色带(横线画不出来时的兜底)。用户看到哪份(译文 / 原文 / 图注)
     * 就按哪份算,单栏与双语共用同一份计划。
     *
     * 🔴 在**显示文本**里找,不用宿主算好的 offset:offset 是原文坐标,屏上画的可能是译文;
     * 相反,译文上划的线(offset = -1)照样能在 zhText 里精确定位。围栏内容整段跳过 ——
     * 高亮 Range 落进代码块没有视觉语义,还会把行号 / 高亮会话搅乱。
     */
    /** 空白字符集：行接缝的补空格、软连字符、零宽字符。与宿主 pdfQuoteInText 同口径。 */
    const spaceRun = () => /[\s\u00ad\u200b\u200c\u200d\ufeff]+/gu
    /** 单个字符是不是空白（含软连字符、零宽字符）。逐字符判断，不碰正则状态。 */
    const isSpaceChar = ch => ch === undefined || /[\s\u00ad\u200b\u200c\u200d\ufeff]/.test(ch)

    /**
     * 忽略空白地在一段文本里定位原话，返回在**原文本**里的起止下标。
     *
     * 🔴 为什么绘制侧也需要它：PDF 档的文字层是逐词、逐字符的 span 拼出来的，行与行之间
     * **一个分隔符都没有**（每行是 display:block 的绝对定位元素），而 mark.quote 来自服务端
     * 的 group.text —— 那份在**行接缝补一个空格**。于是同一次拖选在两侧差着几个空格：
     * 实测 ResNet 第 2 页 `…problem by introducing…`（702 字）对 `…problem byintroducing…`
     * （693 字），`display.indexOf(quote)` 必然落空，划线画不出来。
     *
     * 做法：把两侧的空白都去掉再找，然后用一张「去空白后的下标 → 原文本下标」的表把结果
     * 换算回去。区间两端向外吸附到完整词元，避免高亮停在半个词上。
     *
     * @param {string} text 屏上显示文本（原样，含它自己的空白）
     * @param {string} quote 原话（可能带另一种空白）
     * @returns {{start: number, end: number}|null} 原文本里的区间；对不上返回 null
     */
    function locateQuoteIgnoringSpace(text, quote) {
      if (text === '' || quote === '') return null
      // squeezed 去掉空白，index 记录每个保留字符在原文本里的下标。
      let squeezed = ''
      const index = []
      for (let at = 0; at < text.length; at++) {
        if (isSpaceChar(text[at])) continue
        squeezed += text[at]
        index.push(at)
      }
      const target = quote.replace(spaceRun(), '')
      if (target === '' || squeezed === '') return null
      const hit = squeezed.indexOf(target)
      if (hit < 0) return null
      const start = index[hit]
      const end = index[hit + target.length - 1] + 1
      return { start, end }
    }

    /** 行内公式的源码形态：`$…$`（不跨行）。两端锚定量词，避免跨段乱匹配。 */
    const formulaSource = () => /(\$[^$\n]+\$)/g

    /**
     * 把原话按**行内公式**切成「文字段 / 公式段」，再把公式当**通配**去匹配显示文本。
     *
     * 🔴 为什么要这样：同一条划线在两侧的文字形态不同，公式是其中唯一的硬分界。
     *  · 原文栏的显示文本里，公式是 KaTeX 渲染物被 {@link formulaSelectionText} 换回的
     *    **LaTeX 源码**（`$\mathcal{H}(\mathbf{x})$`）；
     *  · PDF 档的显示文本里，公式是**渲染后的字形**（`H(x)`）；
     *  · 两边的**普通文字**逐字相同（只差空白）。
     *
     * 实测 ResNet 第 2 页 `p2-p2`：原话来自 PDF 字形，含 `H(x)`；原文栏那份是
     * `$\mathcal{H}(\mathbf{x})$`。整串逐字对不上，但公式**之间**的文字段四段全中
     * （0 / 254 / 316 / 353）。所以只要认定「这一段是公式」，两侧就能对齐 ——
     * 不必去猜公式该渲染成什么。
     *
     * 用户裁定：公式是**原子单位**——选区碰到公式的任何一部分，整个公式一起高亮。
     * 通配区间的两端就落在公式边界上，天然满足这条。
     *
     * @param {string} text 屏上显示文本（原样）
     * @param {string} quote 原话（公式是 `$…$` 源码形态）
     * @returns {{start: number, end: number}|null} 显示文本里的区间；对不上返回 null
     */
    /** 去掉空白，同时留一张「压缩下标 → 原文下标」的表。 */
    function squeezeWithIndex(text) {
      let squeezed = ''
      const index = []
      for (let at = 0; at < text.length; at++) {
        if (isSpaceChar(text[at])) continue
        squeezed += text[at]
        index.push(at)
      }
      return { squeezed, index }
    }

    /**
     * 按 `$…$` 把一段文字切成「文字段 / 公式段」，返回**文字段**（公式段为 null）。
     * 奇数下标是公式。没有公式时返回 null —— 调用方据此判断这一侧能不能当模板。
     */
    function formulaSplit(text) {
      const pattern = formulaSource()
      if (!pattern.test(text)) return null
      // 🔴 正则**必须带捕获组**：String.split 在没有捕获组时会把分隔符整个丢掉，
      // 返回的只是文字段（['A ', ' B ', ' C']），公式位置根本没占位。
      // 旧实现用 map((p, i) => i % 2 === 0 ? p : null) 于是把下标 1 的**真文字**判成公式、
      // 三处公式全部丢失 —— 实测把 7 段切成 4 段，所有跨公式的划线定位失败。
      // 带捕获组后 split 返回 [文字, 公式, 文字, 公式, …]，奇数位才是公式。
      return text.split(formulaSource()).map((piece, at) => at % 2 === 1 ? null : piece)
    }

    /**
     * 一侧含行内公式、另一侧不含时，把**含公式的那侧**当模板切段，另一侧逐段定位。
     *
     * 🔴 方向是**双向**的，实测两种都真实存在：
     *  · 划线取自 PDF 档 —— quote 是字形 `H(x)`（无 `$…$`），原文栏的 display 是
     *    LaTeX 源码（3 处 `$…$`）。此时模板是 display。
     *  · 划线取自原文栏 —— quote 带 `$…$` 源码，PDF 档的 display 是字形。此时模板是 quote。
     *
     * 先把模板的公式段换成通配，再用公式**之间**的文字段去另一侧依次定位；两侧都在
     * 压缩坐标（去空白）里走，最后换算回**目标文本**的原下标。
     *
     * 公式是原子单位（用户裁定）：通配区间横跨整个公式，选区碰到哪一部分都整块高亮。
     *
     * @param {string} text 屏上显示文本（定位目标）
     * @param {string} quote 原话
     * @returns {{start: number, end: number}|null} 目标文本里的区间；对不上返回 null
     */
    function locateQuoteAcrossFormulas(text, quote) {
      if (text === '' || quote === '') return null
      const target = squeezeWithIndex(text)
      if (target.squeezed === '') return null
      // 两侧是否含 $…$。含公式的那一侧当**模板**切段，另一侧当**定位目标**。
      const quoteParts = formulaSplit(quote)
      const textParts = formulaSplit(text)
      if (quoteParts === null && textParts === null) return null
      const isText = piece => typeof piece === 'string' && piece !== ''
      const textPiecesOf = parts => parts.map(piece => piece === null ? null : piece.replace(spaceRun(), ''))

      /**
       * 在 needle 里依次找 template 的各个文字段，返回覆盖到的**压缩坐标**区间。
       * 公式位不推进 —— 它只表示"这里跳过任意内容"。
       */
      const align = (needle, template) => {
        const wanted = textPiecesOf(template)
        const first = wanted.findIndex(isText)
        const last = wanted.length - 1 - [...wanted].reverse().findIndex(isText)
        if (first < 0) return null
        let cursor = needle.squeezed.indexOf(wanted[first])
        if (cursor < 0) return null
        const startAt = cursor
        cursor += wanted[first].length
        let endAt = cursor
        for (let at = first + 1; at <= last; at += 1) {
          const piece = wanted[at]
          if (piece === null) continue
          const found = needle.squeezed.indexOf(piece, cursor)
          if (found < 0) return null
          cursor = found + piece.length
          endAt = cursor
        }
        return { startAt, endAt }
      }

      // 🔴 两种情形方向相反，必须分开写 —— 混用会让区间落在错误的坐标系上。
      let from
      let to
      if (textParts !== null && quoteParts === null) {
        // ① display 含公式、quote 不含（划线取自 PDF 档）。
        //    quote 那侧的文字就是 display 文字段压缩后来的一份，先在 quote 里确认
        //    「这条划线覆盖到 display 的第几段」——对不上就说明不是同一段文字。
        const quoteTarget = squeezeWithIndex(quote)
        if (align(quoteTarget, textParts) === null) return null
        // 🔴 区间取 **display 自己**的范围：从第一段文字的开头到最后一段文字的结尾。
        //    中间那些公式段原样落在区间里，天然被整块包住 —— 这正是「公式是原子」
        //    要的效果，也不需要任何坐标换算（换算过一次，两次都算错）。
        // 带捕获组的 split 直接给出 [文字, 公式源码, 文字, …]，按真实长度累加即可 ——
        // 不需要再猜公式段有多长。
        const shape = text.split(formulaSource())
        const isTextSeg = (piece, at) => at % 2 === 0 && piece !== ''
        const firstIdx = shape.findIndex(isTextSeg)
        const lastIdx = shape.length - 1 - [...shape].reverse().findIndex(isTextSeg)
        if (firstIdx < 0 || lastIdx < firstIdx) return null
        let cursorAt = 0
        let startPx = -1
        let endPx = -1
        for (let at = 0; at < shape.length; at += 1) {
          if (at === firstIdx) startPx = cursorAt
          cursorAt += shape[at].length
          if (at === lastIdx) { endPx = cursorAt; break }
        }
        if (startPx < 0 || endPx <= startPx) return null
        from = startPx
        to = endPx
      } else if (quoteParts !== null && textParts === null) {
        // ② quote 含公式、display 不含（划线取自原文栏）。
        //    用 quote 的文字段去 **display** 里定位，直接得到 display 区间。
        const hit = align(target, quoteParts)
        if (hit === null) return null
        from = target.index[hit.startAt]
        to = target.index[hit.endAt - 1] + 1
        // 🔴 划线**以公式开头/结尾**时，那个公式在 display 里是 KaTeX 渲染后的纯文本
        // （没有 `$…$`），所以 align 只能从公式**之后**的那段文字起算 —— 起点于是落在
        // 公式右边，公式本身永远进不了区间。实测 ResNet p2-p3：整段划线以
        // `$\mathcal{F}(\mathbf{x})+\mathbf{x}$` 开头，区间被算成 `[40,228)`，公式被排除在外。
        // 判据是模板的**首/尾段为空串**：空 = 划线是从那个公式开始的（结束的）。
        // 把区间扩到 display 的对应端点 —— 不猜长度，只是把「公式被当成光标位置」补回来。
        if (quoteParts[0] === '') from = 0
        if (quoteParts[quoteParts.length - 1] === '') to = text.length
      } else {
        return null
      }
      if (!(to > from)) return null
      // 🔴 **公式原子化**（用户裁定）：选区碰到公式的任何一部分，整个公式一起高亮。
      for (let guard = 0; guard < 32; guard += 1) {
        let grown = false
        // 🔴 正则**必须在循环外建一次**：每次 new 一个带 g 的正则，lastIndex 永远从 0 起，
        // exec 每次都返回第一个匹配 —— 这是死循环（实测把测试跑成超时、日志 0 字节）。
        const pattern = formulaSource()
        let hit
        while ((hit = pattern.exec(text)) !== null) {
          const formulaFrom = hit.index
          const formulaTo = hit.index + hit[0].length
          if (!(formulaFrom < to && formulaTo > from)) continue
          if (formulaFrom < from) { from = formulaFrom; grown = true }
          if (formulaTo > to) { to = formulaTo; grown = true }
        }
        if (!grown) break
      }
      return { start: from, end: to }
    }

    function quoteSpanPlan(mark, text) {
      if (mark === null || typeof mark !== 'object' || mark.anchor !== 'exact') return null
      const display = typeof text === 'string' ? text : ''
      const quote = typeof mark.quote === 'string' ? mark.quote : ''
      if (quote === '' || display === '' || display.indexOf(QUOTE_FENCE) >= 0 || display.indexOf('~~~') >= 0) return null
      const prefix = typeof mark.prefix === 'string' ? mark.prefix : ''
      const suffix = typeof mark.suffix === 'string' ? mark.suffix : ''
      // 逐字命中:原话按候选形态逐个试,命中即用它自己的长度定区间。
      for (const candidate of quoteCandidates(quote)) {
        const at = locateQuoteInText(display, candidate, prefix, suffix)
        if (at >= 0) return { quote: candidate, start: at, end: at + candidate.length }
      }
      // 🔴 逐字对不上先试**忽略空白**:PDF 文字层的行接缝没有分隔符,而原话那份有空格,
      // 同一次拖选两侧差着几个空格。这一步只放宽空白,别的字仍然要逐字对上。
      for (const candidate of quoteCandidates(quote)) {
        const span = locateQuoteIgnoringSpace(display, candidate)
        if (span !== null) return { quote: display.slice(span.start, span.end), start: span.start, end: span.end }
      }
      // 🔴 再试**公式通配**:同一条划线在两侧的文字形态不同 —— 原文栏把公式还原成 LaTeX
      // 源码($\mathcal{H}(\mathbf{x})$),PDF 档是渲染后的字形(H(x))。公式之间的普通文字
      // 逐字相同,所以只认「这一段是公式」、把它当通配,两侧就能对齐(见
      // {@link locateQuoteAcrossFormulas})。用户裁定公式是**原子单位**:选区碰到哪一部分,
      // 整个公式一起高亮。
      for (const candidate of quoteCandidates(quote)) {
        const span = locateQuoteAcrossFormulas(display, candidate)
        if (span !== null) return { quote: display.slice(span.start, span.end), start: span.start, end: span.end }
      }
      // 🔴 再试括号法:公式段的选区串是 KaTeX 两条渲染臂拼的,永远逐字对不上。
      // 只有**长原话**才走这一步 —— 短原话的首尾两截谁都能对上,夹出来的区间没有意义。
      for (const candidate of quoteCandidates(quote)) {
        const span = bracketSpan(display, candidate)
        if (span !== null) return { quote: display.slice(span.start, span.end), start: span.start, end: span.end }
      }
      return null
    }

    // ---- 中英划线匹配(D171) ----
    /** 句末标点后的常见缩写:它们后面的点不是句号(否则 "et al. 2024" 会把一句切成两句)。 */
    const SENTENCE_ABBR = /\b(?:et al|e\.g|i\.e|etc|cf|vs|Fig|Eq|Ref|Sec|No|Dr|Mr|Ms|al|approx|resp)\.$/i

    /**
     * 把一段屏上文字切成句子,给出各自在**这段文字里的**起止下标(不含两侧空白)。
     *
     * 中英两套句末标点一起认:英文 `. ! ?`,中文 `。！？；`。英文那个点还要过三道闸:
     *   1. 后面必须跟空白或串尾;
     *   2. 这一句不能以常见缩写结尾(`et al.` / `e.g.` / `Fig.`);
     *   3. 🔴 **不能在行内公式里**。`$...$` / `$$...$$` 里的点是 LaTeX 的小数点与宏分隔,
     *      不是句末 —— 少了这道闸,`$( 9 7 .` `5 0 \% , \kappa = 0 .` 这类公式碎片会被切成
     *      独立"句子"。实测一篇论文的一个块因此被切成 17 句(其中 8 句是公式碎片),
     *      而中文只有 6 句 —— 句数对比整个失真,跨列映射跟着错位。
     */
    function sentenceSpans(text) {
      const spans = []
      const push = (from, to) => {
        let head = from
        let tail = to
        while (head < tail && /\s/.test(text[head])) head += 1
        while (tail > head && /\s/.test(text[tail - 1])) tail -= 1
        if (tail > head) spans.push({ start: head, end: tail })
      }
      let start = 0
      // 行内/行间公式区间:里面的句末标点一律不算。`$$` 优先于 `$`(先配对长的)。
      const math = []
      for (let at = 0; at < text.length; at += 1) {
        if (text[at] !== '$') continue
        const doubled = text[at + 1] === '$'
        const marker = doubled ? '$$' : '$'
        const close = text.indexOf(marker, at + marker.length)
        if (close < 0) continue
        math.push([at, close + marker.length])
        at = close + marker.length - 1
      }
      const inMath = at => math.some(([from, to]) => at >= from && at < to)
      for (let at = 0; at < text.length; at += 1) {
        const ch = text[at]
        if (inMath(at)) continue
        if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
          push(start, at + 1)
          start = at + 1
          continue
        }
        if (ch !== '.' && ch !== '!' && ch !== '?') continue
        const next = text[at + 1]
        if (next !== undefined && /\s/.test(next) === false) continue
        if (ch === '.' && SENTENCE_ABBR.test(text.slice(start, at + 1).trim())) continue
        push(start, at + 1)
        start = at + 1
      }
      push(start, text.length)
      return spans
    }

    /**
     * 句序对齐:把 N 个 own 句摊到 M 个 other 句上,每句 own 拿到**连续**的一段 other。
     *
     * 按**字符长度比例**定位:第 i 句 own 的累计长度 × (other 总长 / own 总长) 得到它在 other
     * 里的落点区间,再**吸附到 other 的句边界**(左端吸到所在句的开头、右端吸到所在句的结尾)。
     *
     * 🔴 为什么不用单调 DP:DP 在"本列句更多"时要么无解(N > M 且要求每句至少占一句 other),
     * 要么把几句 own 摊给同一段 other、靠前的那些 own 分到空区间。实测两者的精度差:
     *   本列句更多 —— 英文列 91% vs **96%**、中文列 95% vs **99%**;
     *   其余档位持平(99%–100%)。
     * 而且比例法**每句都拿得到非空区间**(100% 映射),没有"借不到邻段就返回 null"那种洞。
     *
     * 单调性天然成立:落点由累计长度决定,后一句的区间不会跑到前一句之前。
     */
    function proportionalSentenceSpan(own, other, index) {
      if (own.length === 0 || other.length === 0) return null
      if (index < 0 || index >= own.length) return null
      let totalOwn = 0
      let totalOther = 0
      for (const span of own) totalOwn += span.end - span.start
      for (const span of other) totalOther += span.end - span.start
      if (totalOwn === 0 || totalOther === 0) return null
      const ratio = totalOther / totalOwn
      let before = 0
      for (let i = 0; i < index; i += 1) before += own[i].end - own[i].start
      // 本句在 other 里的落点区间(按累计字符长度换算)。
      const low = before * ratio
      const high = (before + (own[index].end - own[index].start)) * ratio
      // 吸附到 other 的句边界。用相对偏移(减掉首句起点)是因为 low/high 是在**文字**坐标系里
      // 算的,而 span 带的是绝对下标。
      // 🔴 单句之间的区间**可能重叠**(落点按字符比例算,而句边界是离散的):这里不做钳制 ——
      // 试过"起点不早于上一句终点",它把映射率从 100% 砍到 9–65%(实测),是更坏的取舍。
      // 这是完整句子的近似范围；单词与短语不能用这个结果代替对应译词。
      let cursor = 0
      let start = other[0].start
      let end = other[other.length - 1].end
      let placedStart = false
      let placedEnd = false
      for (const span of other) {
        const size = span.end - span.start
        const to = cursor + size
        if (placedStart === false && low < to) {
          start = span.start
          placedStart = true
        }
        cursor += size
        if (placedEnd === false && high <= cursor) {
          end = span.end
          placedEnd = true
        }
      }
      return end > start ? { start, end } : null
    }

    /**
     * 中英划线匹配:把一条划在**这一列**上的原话区间,映射到**同一块另一列**的对应句子上。
     *
     * 两种情形共用一条路径:
     *   · 两列句数相等 —— 逐句一一对应(实测句序对应成立:515 个带数字锚点的句对里 88%
     *     锚点落在同一序号、0 例冲突);
     *   · 句数相等 —— 逐句一一对应;
     *   · 句数不等 —— 按长度比例定位再吸附到句边界(见 {@link proportionalSentenceSpan})。
     *
     * 🔴 **两侧都拿得到映射**,不再有"本列句更多就没有解"的洞。实测(排除参考文献/表格/代码/
     * 公式/图注,判据认中文数字与上标字形):
     *   本列句数相等 100% / 99–100%;本列句更多 100% / 96–99%;本列句更少 100% / 97–100%。
     * 对照:此前的单调 DP 在"本列句更多"时英文列只有 91%、中文列 95%,且 N−M ≥ 2 时整个块无解。
     *
     * @param {string} ownText 原话所在那一列的屏上文字。
     * @param {string} otherText 要映射过去的另一列。
     * @param {{start: number, end: number}} ownSpan 原话在 ownText 里的区间。
     * @returns {{start: number, end: number}|null} 另一列里的区间;不该映射时 null。
     */
    // Shared unique facts partition the two paragraphs before length-based fallback.
    function sentenceAnchorPairs(ownText, otherText, own, other) {
      const tokens = (text, spans) => {
        const found = new Map()
        spans.forEach((span, index) => {
          for (const match of text.slice(span.start, span.end).matchAll(/\d+(?:[.,]\d+)*(?:[%％])?|\b[A-Za-z][A-Za-z0-9-]{2,}\b/g)) {
            const token = match[0].toLowerCase().replace('％', '%')
            const indexes = found.get(token) ?? new Set()
            indexes.add(index); found.set(token, indexes)
          }
        })
        return found
      }
      const a = tokens(ownText, own), b = tokens(otherText, other), pairs = []
      for (const [token, indexes] of a) {
        if (indexes.size !== 1 || b.get(token)?.size !== 1) continue
        pairs.push([[...indexes][0], [...b.get(token)][0]])
      }
      const unique = [...new Map(pairs.map(pair => [pair.join(':'), pair])).values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])
      // Conflicting anchors can mean reordered sentences; do not force that alignment.
      if (unique.some((pair, index) => index > 0 && (pair[0] === unique[index - 1][0] || pair[1] <= unique[index - 1][1]))) return []
      return unique
    }

    function crossSentenceSpan(ownText, otherText, ownSpan) {
      if (typeof ownText !== 'string' || typeof otherText !== 'string') return null
      if (ownSpan === null || typeof ownSpan !== 'object') return null
      const own = sentenceSpans(ownText)
      const other = sentenceSpans(otherText)
      if (own.length === 0 || other.length === 0) return null
      const overlaps = span => ownSpan.start < span.end && ownSpan.end > span.start
      const first = own.findIndex(overlaps)
      if (first < 0) return null
      let last = first
      for (let at = first; at < own.length; at += 1) if (overlaps(own[at])) last = at
      const anchors = sentenceAnchorPairs(ownText, otherText, own, other)
      if (anchors.length) {
        const map = index => {
          const exact = anchors.find(pair => pair[0] === index)
          if (exact) return other[exact[1]]
          const before = [...anchors].reverse().find(pair => pair[0] < index) ?? [-1, -1]
          const after = anchors.find(pair => pair[0] > index) ?? [own.length, other.length]
          const targets = other.slice(before[1] + 1, after[1])
          if (!targets.length) return other[Math.max(0, before[1])]
          return proportionalSentenceSpan(own.slice(before[0] + 1, after[0]), targets, index - before[0] - 1)
        }
        const head = map(first), tail = map(last)
        if (head && tail) return { start: head.start, end: tail.end }
      }
      if (own.length === other.length) {
        const start = other[first].start
        const end = other[last].end
        return end > start ? { start, end } : null
      }
      // 跨多句时把首尾两句各自的区间合起来 —— 比例法逐句给区间,首尾取并集。
      const head = proportionalSentenceSpan(own, other, first)
      const tail = proportionalSentenceSpan(own, other, last)
      if (head === null || tail === null) return null
      const start = Math.min(head.start, tail.start)
      const end = Math.max(head.end, tail.end)
      return end > start ? { start, end } : null
    }

    function crossQuoteSpan(mark, ownText, otherText, ownSpan) {
      const coarse = crossSentenceSpan(ownText, otherText, ownSpan)
      const own = sentenceSpans(ownText).filter(span => ownSpan.start < span.end && ownSpan.end > span.start)
      const whole = own.length && ownSpan.start === own[0].start && ownSpan.end === own.at(-1).end
      const limit = Math.max(32, Math.ceil(otherText.length * Math.min(1, 3 * (ownSpan.end - ownSpan.start) / Math.max(1, ownText.length))))
      for (const value of [mark.parallelQuote, mark.gloss, typeof mark.gloss === 'string' ? mark.gloss.trim().replace(/[。.!?！？]+$/, '') : '']) {
        if (typeof value !== 'string' || !value.trim()) continue
        const quote = value.trim()
        for (const candidate of quoteCandidates(quote)) {
          if (!candidate) continue
          if (!whole && candidate.length > limit) continue
          const hits = []
          for (let at = otherText.indexOf(candidate); at >= 0; at = otherText.indexOf(candidate, at + 1)) {
            const end = at + candidate.length
            if (/[A-Za-z0-9]/.test(candidate[0]) && /[A-Za-z0-9]/.test(otherText[at - 1] ?? '')) continue
            if (/[A-Za-z0-9]/.test(candidate.at(-1)) && /[A-Za-z0-9]/.test(otherText[end] ?? '')) continue
            hits.push({ start: at, end })
          }
          if (hits.length === 1) {
            const hit = hits[0]
            if (whole) {
              const target = sentenceSpans(otherText).filter(span => hit.start < span.end && hit.end > span.start)
              if (target.length && /^[\s\p{P}]*$/u.test(otherText.slice(target[0].start, hit.start)) && /^[\s\p{P}]*$/u.test(otherText.slice(hit.end, target.at(-1).end))) return { start: target[0].start, end: target.at(-1).end }
            }
            return hit
          }
        }
      }
      // Sentence alignment is useful for complete sentences, never for individual words.
      if (whole) return coarse
      return null
    }

    // ---- 跨块选区夹回(D167) ----
    /** quote 的最长后缀中仍出现在 text 里的那一段;一段都配不上返回空串。 */
    function quoteTailInText(quote, text) {
      if (typeof quote !== 'string' || typeof text !== 'string' || quote === '' || text === '') return ''
      if (text.indexOf(quote) >= 0) return quote
      for (let keep = quote.length - 1; keep > 0; keep -= 1) {
        const tail = quote.slice(quote.length - keep)
        if (text.indexOf(tail) >= 0) return tail
      }
      return ''
    }

    /** quote 的最长前缀中仍出现在 text 里的那一段;一段都配不上返回空串。 */
    function quoteHeadInText(quote, text) {
      if (typeof quote !== 'string' || typeof text !== 'string' || quote === '' || text === '') return ''
      if (text.indexOf(quote) >= 0) return quote
      for (let keep = quote.length - 1; keep > 0; keep -= 1) {
        const head = quote.slice(0, keep)
        if (text.indexOf(head) >= 0) return head
      }
      return ''
    }

    /**
     * 按当前划线重挂文本级高亮(D167)。模块级纯过程:DOM 只经 `scope` 与 `names` 进出,
     * 测试喂假节点即可驱动;CSS.highlights / Highlight 取全局,替身场景不存在就不会被调。
     *
     * 流程:清旧区间 → 逐块对节点的 textContent 定位原话 → 终验(围出来必须是原话,
     * 字形改写造成的错位宁可不画)→ 按颜色聚合 set 进 CSS.highlights。公式 / 表格 /
     * 代码块与含围栏的文本整块跳过;定位不到的划线自然落在块级色带(兜底层)上。
     * 🔴 横线画上的那块若**只有这一条**划线,同时给节点挂 `data-mark-line="solo"`,
     * 让兜底色带整体退场(D168)——否则"整段泛黄 + 一条线"仍不是用户要的观感。
     *
     * @param {object|null} scope 查询 [data-block-id] 的范围(正文滚动容器或 document)。
     * @param {Map<string, {ranges: Range[]}>} names 高亮名注册表(就地清空与重建)。
     * @param {Map<string, object[]>} grouped {@link markGroups} 的产物。
     * @param {unknown} blocks /reader 的 blocks(用来识别不挂文本级的块类型)。
     * @returns {number} 实际挂上的 Range 数(测试断言用)。
     *
     * 🔴 **调用方无条件喂数据**,守卫全在这个函数里 —— 包括"先把上一轮的退场标记清干净"。
     * 只有这样,中途失去 CSS.highlights 时色带能自己回来(见函数内的说明)。
     */
    const markHighlightOwners = new Map()
    let markHighlightRegistry = null
    function publishMarkHighlights() {
      const registry = typeof CSS !== 'undefined' ? CSS?.highlights : null
      if (!registry || typeof registry.set !== 'function' || typeof Highlight !== 'function') return
      if (markHighlightRegistry !== registry) {
        markHighlightOwners.clear()
        markHighlightRegistry = registry
      }
      for (const color of MARK_COLORS) {
        const name = 'dsh-paper-mark-' + color.value
        const ranges = [...markHighlightOwners.values()].flatMap(owner => owner.get(name)?.ranges ?? [])
        if (ranges.length) registry.set(name, new Highlight(...ranges))
        else registry.delete(name)
      }
    }
    function clearMarkHighlights(names) {
      markHighlightOwners.delete(names)
      publishMarkHighlights()
    }
    function paintMarkHighlights(scope, names, grouped, blocks) {
      if (names === null || typeof names !== 'object') return 0
      if (scope === null || typeof scope !== 'object' || typeof scope.querySelectorAll !== 'function') return 0
      // 🔴 兜底色带的退场标记(D168)在**任何**提前返回之前先清掉,且用属性选择器清:
      // 调用方现在是无条件喂数据的(API 不可用也照喂),中途失去 CSS.highlights 时,上一轮
      // 挂的标记必须跟着走 —— 留着就是色带被撤掉、横线也画不出来,划线彻底隐形。
      for (const stale of scope.querySelectorAll('[data-mark-line]')) {
        if (typeof stale?.removeAttribute === 'function') stale.removeAttribute('data-mark-line')
      }
      const highlights = typeof CSS !== 'undefined' && CSS !== null ? CSS.highlights : null
      if (markHighlightRegistry !== highlights) {
        markHighlightOwners.clear()
        markHighlightRegistry = highlights
      }
      for (const entry of names.values()) { entry.ranges = []; entry.hits = [] }
      if (highlights === null || typeof highlights.set !== 'function') return 0
      markHighlightOwners.set(names, names)
      if (typeof Range !== 'function' || typeof Highlight !== 'function') { publishMarkHighlights(); return 0 }
      // 一遍收齐 id → 节点列表:几十条划线 × 几百个块,不逐条全树扫。
      // 🔴 **一个块 id 可能对应多个节点**:双语档把同一个块渲染成两行(原文行 + 译文行),
      // 两行的 data-block-id 完全相同。只认第一个会撞上运气 —— 划在译文上的线,第一个
      // 节点却是原文行,定位必然失败,于是横线一条都画不出、只剩整段色带(用户实测报的
      // 「点划线按钮后不是在字下面划线」正是这个)。所以收**列表**,逐行试到能定位为止。
      const nodes = new Map()
      for (const candidate of scope.querySelectorAll('[data-block-id]')) {
        const id = typeof candidate?.getAttribute === 'function' ? candidate.getAttribute('data-block-id') : null
        if (typeof id !== 'string' || id === '') continue
        const list = nodes.get(id)
        if (list === undefined) nodes.set(id, [candidate])
        else list.push(candidate)
      }
      // 公式 / 表格 / 代码块不挂文本级:屏上 DOM 是 KaTeX 渲染物 / 单元格 / 围栏行,
      // textContent 与划线时的原话对不齐,Range 会乱画。这些块保持块级色带兜底。
      const rawKinds = new Set()
      // 🔴 另一档:**不做跨列句对齐**的块类型(与 rawKinds 不同 —— 这些块本列照常画,
      // 只是不去映射另一列)。参考文献是作者名列表(那里的句号是缩写点)、表格/代码/公式/
      // 图注是结构化内容,句子切分本就无意义 —— 实测把它们排除后,带数字锚点的句对
      // 从 271 降到 219,而准确率从 95% 升到 100%(5 条被自动判据标红的全是判据假阴性)。
      const noAlignKinds = new Set()
      for (const block of Array.isArray(blocks) ? blocks : []) {
        const kind = block?.type
        if (typeof block?.id !== 'string') continue
        if (kind === 'math' || kind === 'table' || kind === 'code') rawKinds.add(block.id)
        if (kind === 'references' || kind === 'figure' || kind === 'table' || kind === 'code' || kind === 'math') noAlignKinds.add(block.id)
      }
      // 显示文本下标 → (文本节点, 节点内偏移)。只数文本节点、按文档序走 —— 元素的
      // textContent 就是后代文本节点的按序拼接,两者一一对应。同一套 visit 供起止两次用。
      const locate = (startNode, target, isEnd, range) => {
        let left = target
        let placed = false
        const visit = current => {
          if (placed === true) return
          if (current.nodeType === 3) {
            const size = current.textContent.length
            if (left <= size) {
              placed = true
              if (isEnd === false) range.setStart(current, left)
              else range.setEnd(current, left)
              return
            }
            left -= size
            return
          }
          for (const child of current.childNodes) visit(child)
        }
        visit(startNode)
        return placed
      }
      let painted = 0
      for (const [blockId, list] of grouped) {
        if (rawKinds.has(blockId) === true) continue
        const candidates = nodes.get(blockId)
        if (candidates === undefined) continue
        // 同 id 的每一行都试:双语档里划在译文上的线,第一个节点是原文行 —— 对它定位
        // 必然落空,得继续往下试到译文行。
        // 先把每行的屏上文字取出来:既要拿它定位,也要拿它当"另一列"给映射用。
        const rows = []
        for (const node of candidates) {
          const display = typeof node.textContent === 'string' ? node.textContent : ''
          if (display === '' || display.indexOf(QUOTE_FENCE) >= 0 || display.indexOf('~~~') >= 0) continue
          rows.push({ node, display })
        }
        const block = (Array.isArray(blocks) ? blocks : []).find(block => block.id === blockId)
        const originals = [block?.sourceText, block?.zh].filter(text => typeof text === 'string' && text)
        const completed = new Map(rows.map(row => [row.node, 0]))
        for (const mark of list) {
          const color = mark.color
          if (!MARK_COLORS.some(entry => entry.value === color)) continue
          const language = ['source', 'translation'].includes(mark.sourceLanguage) ? mark.sourceLanguage : null
          const languageOf = row => row.node.getAttribute?.('data-language') || (row.display === block?.sourceText ? 'source' : row.display === block?.zh ? 'translation' : null)
          const ownRows = language ? rows.filter(row => languageOf(row) === language) : rows
          const ownOriginals = language ? [language === 'source' ? block?.sourceText : block?.zh].filter(text => typeof text === 'string' && text) : originals
          let anchor = null
          for (const display of [...ownRows.map(row => row.display), ...ownOriginals]) {
            const plan = quoteSpanPlan(mark, display)
            if (plan) { anchor = { display, plan }; break }
          }
          if (!anchor && mark.pdfPage && mark.parallelQuote) anchor = { display: mark.quote, plan: { start: 0, end: mark.quote.length, quote: mark.quote } }
          if (!anchor) continue
          for (const row of rows) {
            const direct = !language || languageOf(row) === language ? quoteSpanPlan(mark, row.display) : null
            const target = direct ?? (noAlignKinds.has(blockId) ? null : crossQuoteSpan(mark, anchor.display, row.display, anchor.plan))
            if (!target) {
              // A missing cross-language match must not turn into an entire paragraph fill.
              if (!noAlignKinds.has(blockId)) completed.set(row.node, completed.get(row.node) + 1)
              continue
            }
            const range = new Range()
            if (!locate(row.node, target.start, false, range) || !locate(row.node, target.end, true, range)) continue
            const got = range.toString()
            // 🔴 终验：**普通文字逐字相等**；含公式时按 {@link formulaSelectionText} 的口径比。
            //
            // KaTeX 把公式摊成「TeX 源码 + 渲染字形」留在 textContent 里（实测
            // `$\mathcal{F}(\mathbf{x})+\mathbf{x}$` 是 34 字源码 + 5 字字形），与 `$…$` 形态的
            // quote 永远不可能逐字相等。用严格相等的话，凡覆盖公式的划线都被这道终验拒掉 ——
            // 实测区间已算对（`[0,228)` 覆盖公式）却 `painted = 0`，整条划线一个字都不画。
            // 折符号也**不行**（实测折完 190 vs 184：`\mathcal`/`\mathbf` 的命令名留在 DOM 里，
            // 而 quote 那侧只有符号）—— 唯一正确的口径是把公式还原成 `$…$` 再比。
            const matches = () => {
              if (!got) return false
              if (!direct) return got.trim() === got
              if (got === direct.quote) return true
              if (!formulaSource().test(direct.quote) && !formulaSource().test(got)) return false
              const contents = range.cloneContents?.()
              if (!contents) return false
              return formulaSelectionText(contents).trim() === direct.quote.trim()
            }
            if (!matches()) continue
            const name = 'dsh-paper-mark-' + color
            let entry = names.get(name)
            if (!entry) { entry = { ranges: [], hits: [] }; names.set(name, entry) }
            entry.ranges.push(range)
            entry.hits ??= []
            entry.hits.push({ range, markId: mark.id })
            // 🔴 **公式整块上色**（用户裁定：公式是原子单位，选区碰到哪一部分都整块亮）。
            //
            // KaTeX 把一个公式渲染成两条臂：`.katex-mathml`（`annotation` 里的 TeX 源码，
            // 被 clip 成 1×1 摆在屏幕外）与 `.katex-html`（真正看得见的字形）。实测
            // ResNet p2-p3 的 `$\mathcal{F}(\mathbf{x})+\mathbf{x}$`：mathml 臂占 34 个字符、
            // html 臂只有 5 个（`F(x)+x`）。划线的区间按 DOM 字符算，**整段都落在 mathml 臂上**，
            // 于是浏览器把颜色涂在那 1×1 的不可见区域 —— 用户看到的就是「公式没高亮」。
            //
            // 补法：凡区间碰到的 `.katex`，另给它的 `.katex-html` 加一条整块 Range。
            // 与 PDF 档 `pdfQuoteInText` 的口径一致，也不动定位逻辑一个字。
            for (const formula of katexArmsIn(row.node, range)) {
              const arm = new Range()
              arm.selectNodeContents(formula)
              entry.ranges.push(arm)
              entry.hits.push({ range: arm, markId: mark.id })
            }
            painted += 1
            completed.set(row.node, completed.get(row.node) + 1)
          }
        }
        // Remove the block fill only when every mark has a visible text range in this row.
        for (const [node, count] of completed) {
          if (count === list.length && count > 0) node.setAttribute?.('data-mark-line', 'solo')
        }
      }
      publishMarkHighlights()
      return painted
    }

    /**
     * 一段 Range 碰到的所有 KaTeX 公式，返回各自**可见臂**（`.katex-html`）的根节点。
     *
     * 🔴 KaTeX 的 `.katex` 里有两条臂：`.katex-mathml`（无障碍树，TeX 源码，被 clip 成
     * 1×1 摆在屏幕外）与 `.katex-html`（可见字形）。划线的区间按 DOM 字符算，落在
     * mathml 臂上时浏览器会把颜色涂在那不可见的 1×1 区域 —— 用户看到「公式没高亮」。
     * 这里把碰到的公式找出来，交给调用方补一条覆盖可见臂的 Range（公式整块上色）。
     *
     * @param {unknown} node 块节点
     * @param {Range} range 已定位好的区间
     * @returns {Element[]} 可见臂节点（不可用的公式跳过）
     */
    function katexArmsIn(node, range) {
      const formulas = typeof node?.querySelectorAll === 'function' ? node.querySelectorAll('.katex') : []
      const arms = []
      for (const formula of formulas) {
        const arm = typeof formula?.querySelector === 'function' ? formula.querySelector('.katex-html') : null
        if (!arm) continue
        // 只要区间**碰到**这个公式就整块亮（用户裁定：公式是原子单位）。
        let touches = true
        try { touches = typeof range?.intersectsNode === 'function' ? range.intersectsNode(formula) : true } catch { touches = true }
        if (touches) arms.push(arm)
      }
      return arms
    }
    // KaTeX 同时包含无障碍树与可视树。克隆后用公式源码替换，避免把两份文字一起引用。
    function formulaSelectionText(node) {
      const clone = node.cloneNode(true)
      for (const math of clone.querySelectorAll('.katex')) {
        const source = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent
        const visible = math.querySelector('.katex-html')?.textContent
        math.replaceWith(source ? `$${source}$` : visible ?? math.textContent)
      }
      return clone.textContent ?? ''
    }

    /**
     * 一段 Range 落在**某一个块**里的那一份：夹回后取原话与它在整块文字里的起点。
     *
     * 🔴 公式段的特殊处理见 {@link formulaSelectionText}：KaTeX 的两条渲染臂都会留在
     * textContent 里，整段拖进公式时按完整公式引用，只拖到内部时同样整条带上。
     *
     * @param {Range|null} source 浏览器选区
     * @param {unknown} node 一个块的 DOM 节点
     * @returns {{quote: string, full: string, start?: number}|null}
     */
    function selectionSegmentInNode(source, node) {
      if (!source || typeof source.cloneRange !== 'function' || typeof node?.cloneNode !== 'function') return null
      try {
        const range = source.cloneRange()
        if (range.collapsed) return { quote: '', full: '' }
        if (typeof range.intersectsNode === 'function' && !range.intersectsNode(node)) return { quote: '', full: '' }
        if (!node.contains(range.startContainer)) range.setStart(node, 0)
        if (!node.contains(range.endContainer)) range.setEnd(node, node.childNodes.length)
        // 公式作为一个整体复制，包括只拖选到公式内部的情况。
        const startMath = range.startContainer.parentElement?.closest('.katex')
        const endMath = range.endContainer.parentElement?.closest('.katex')
        if (startMath && node.contains(startMath)) range.setStartBefore(startMath)
        if (endMath && node.contains(endMath)) range.setEndAfter(endMath)
        const raw = formulaSelectionText(range.cloneContents())
        let start
        try {
          const before = range.cloneRange()
          before.selectNodeContents(node)
          before.setEnd(range.startContainer, range.startOffset)
          start = formulaSelectionText(before.cloneContents()).length + raw.length - raw.trimStart().length
        } catch { /* Older DOM implementations fall back to quote lookup. */ }
        return { quote: raw.trim(), full: formulaSelectionText(node), start }
      } catch { return null }
    }

    /** 旧签名的薄壳：选区 → 第一段 Range → 夹回本块。跨块走 {@link selectionSegmentsIn}。 */
    function selectionTextInBlock(selection, node) {
      if (!selection?.rangeCount) return null
      return selectionSegmentInNode(selection.getRangeAt(0), node)
    }

    /** 选区两侧各取多少个字符当 prefix / suffix。与宿主 reader-store 的消歧口径一致。 */
    const SELECTION_CONTEXT_CHARS = 32

    /** 比较用的归一：空白折叠、去首尾。只用于「这一份是不是选区里的那一份」，不改内容。 */
    const comparableText = value => String(value ?? '').replace(/\s+/g, ' ').trim()

    /**
     * 一次选区**横跨了几个块**，逐块取各自的那一份 —— 按文档顺序，每块最多一条。
     *
     * 🔴 存在的理由（用户裁定）：浏览器选区本来就能拖过多段，而锚点只认一个块。旧做法是把
     * 选区**夹回松手时那一个块**（D167），于是「英文能划的太少」—— 换句话说，一次拖选里
     * 除了一段之外的字全被丢掉。这里改成按块收集，调用方据此落成同 groupId 的一组划线。
     *
     * 双栏与双语档里**同一个 blockId 会有两行**（原文行 + 译文行）。同一块只认一条，判据是
     * 「夹回来的那一段确实是选中的那一段」（与 `selection.toString()` 比对，取最长命中）——
     * 另一栏被夹出来的是整块文字，一般不会是选区里的那一份。都不命中时留最长的那个。
     *
     * @param {Selection|null} selection 浏览器选区
     * @param {{querySelectorAll?: Function}|null} scope 收集范围（正文容器）；缺省不出结果。
     * @returns {Array<{blockId: string, quote: string, prefix: string, suffix: string, pdfPage?: number, blockText: string, at: number}>}
     */
    function selectionSegmentsIn(selection, scope) {
      if (!selection?.rangeCount || typeof scope?.querySelectorAll !== 'function') return []
      const range = selection.getRangeAt(0)
      if (range.collapsed) return []
      const whole = comparableText(typeof selection.toString === 'function' ? selection.toString() : '')
      const chosen = new Map()
      const order = []
      for (const node of scope.querySelectorAll('[data-block-id]')) {
        const blockId = typeof node?.getAttribute === 'function' ? node.getAttribute('data-block-id') : null
        if (typeof blockId !== 'string' || blockId === '') continue
        const part = selectionSegmentInNode(range, node)
        if (part === null || part.quote === '') continue
        const full = typeof part.full === 'string' ? part.full : ''
        const at = Number.isInteger(part.start) ? part.start : full.indexOf(part.quote)
        const pdfPage = Number(node.getAttribute('data-pdf-page'))
        const candidate = {
          blockId,
          quote: part.quote,
          prefix: at < 0 ? '' : full.slice(Math.max(0, at - SELECTION_CONTEXT_CHARS), at),
          suffix: at < 0 ? '' : full.slice(at + part.quote.length, at + part.quote.length + SELECTION_CONTEXT_CHARS),
          blockText: full,
          at,
          score: whole.includes(comparableText(part.quote)) ? part.quote.length : -1,
          ...(pdfPage > 0 ? { pdfPage } : {}),
        }
        const previous = chosen.get(blockId)
        if (previous === undefined) { chosen.set(blockId, candidate); order.push(blockId) }
        else if (candidate.score > previous.score) chosen.set(blockId, candidate)
      }
      return order.map(blockId => chosen.get(blockId))
    }

    /**
     * 草稿的**分段**视图：多段草稿带 `segments`，单段草稿没有（老形状、以及一次性选区）。
     *
     * 单段时把顶层那四个字段原样包成一段 —— 于是「一个块」与「多个块」在下游只有一条路径，
     * 而单段的字节形状与加这套多段支持之前完全一致。
     *
     * @param {object|null} draft 选区草稿（或一条已落盘的划线）
     * @returns {Array<{blockId: string, quote: string, prefix: string, suffix: string, pdfPage?: number, gloss?: string, id?: string}>}
     */
    function selectionSegmentsOf(draft) {
      if (draft === null || typeof draft !== 'object') return []
      const own = Array.isArray(draft.segments) ? draft.segments.filter(segment => segment !== null && typeof segment === 'object' && typeof segment.quote === 'string' && segment.quote !== '') : []
      if (own.length > 0) return own
      return typeof draft.quote === 'string' && draft.quote !== ''
        ? [{ blockId: draft.blockId, quote: draft.quote, prefix: draft.prefix, suffix: draft.suffix,
            ...(draft.pdfPage ? { pdfPage: draft.pdfPage } : {}), ...(draft.gloss !== undefined ? { gloss: draft.gloss } : {}),
            ...(draft.id ? { id: draft.id } : {}) }]
        : []
    }

    /** 多段选区的原话总串：段与段之间一个空格，按文档顺序。用于计数、预览与引用。 */
    function selectionQuoteOf(draft) {
      return selectionSegmentsOf(draft).map(segment => segment.quote).join(' ')
    }
    /**
     * 把按块收集到的分段折成一份**选区草稿**。
     *
     * 顶层四个字段取**第一段**：单段时下游逐字节不变，多段时以 segments 为准。
     * 抽成纯函数是为了让「一次拖选跨两段会落成什么」能被单测直接吃掉 ——
     * 组件里那条路依赖 ref 量出来的容器，React 替身不跑 ref。
     *
     * @param {Array<object>} segments {@link selectionSegmentsIn} 的产物
     * @param {boolean} showsSource 这一行显示的是不是原文
     * @param {string} [color] 划线颜色，默认黄
     * @returns {object|null} 草稿；没有可用分段时 null
     */
    function selectionDraftOf(segments, showsSource, color) {
      const parts = (Array.isArray(segments) ? segments : []).filter(segment => segment !== null
        && typeof segment === 'object' && typeof segment.blockId === 'string' && segment.blockId !== ''
        && typeof segment.quote === 'string' && segment.quote.trim() !== '')
      if (parts.length === 0) return null
      const first = parts[0]
      return {
        blockId: first.blockId,
        quote: first.quote,
        prefix: first.prefix ?? '',
        suffix: first.suffix ?? '',
        segments: parts.map(segment => ({
          blockId: segment.blockId,
          quote: segment.quote,
          prefix: segment.prefix ?? '',
          suffix: segment.suffix ?? '',
          ...(segment.pdfPage ? { pdfPage: segment.pdfPage } : {}),
        })),
        color: color ?? DEFAULT_MARK_COLOR,
        sourceLanguage: showsSource === true ? 'source' : 'translation',
        ...(first.pdfPage ? { pdfPage: first.pdfPage } : {}),
        gloss: '',
      }
    }

    /**
     * 图注这类**纯文本块**里出现的行内公式：只把 `$…$` 那几段交给渲染器，其余照旧字面显示。
     *
     * 🔴 为什么图注不走整段 Markdown（见 readerBlockNode）：图注不成文，整段过 Markdown 会让
     * 下划线变斜体、星号变强调（"Figure 3 * p<0.05" 会被吃掉一半）。但**同时**图注里确实
     * 夹着公式 —— 实测 STITCH 的 Figure 2 图注是
     * `Thematic Scope $( \sigma _ { t } ) .$`，纯文本渲染的结果就是满屏的 `$(\sigma_{t})$`。
     * 所以按**公式边界**切开：公式段原样送进 MarkdownText（KaTeX 会渲染它），文字段照旧
     * 按纯文本显示。既保住了「图注不做强调解析」，也让公式真的排出来。
     *
     * @param {unknown} value 图注原文
     * @returns {Array<{text: string, math: boolean}>} 按顺序切出的片段；没有公式时只有一片
     */
    function captionPieces(value) {
      const text = String(value ?? '')
      const formula = /\$\$[\s\S]+?\$\$|\$(?!\s)[^$\n]+?\$/g
      const pieces = []
      let at = 0
      for (const match of text.matchAll(formula)) {
        if (match.index > at) pieces.push({ text: text.slice(at, match.index), math: false })
        pieces.push({ text: match[0], math: true })
        at = match.index + match[0].length
      }
      if (at < text.length) pieces.push({ text: text.slice(at), math: false })
      return pieces.length === 0 ? [{ text, math: false }] : pieces
    }

    function renderSelectionText(value) {
      const text = String(value ?? '')
      const formula = /\$\$[\s\S]+?\$\$|\$(?!\s)[^$\n]+?\$/g
      if (!formula.test(text)) return text
      formula.lastIndex = 0
      let at = 0
      let markdown = ''
      const literal = part => part.replace(/[\\`*_{}\[\]()#+.!<>|~$-]/g, '\\$&')
      for (const match of text.matchAll(formula)) {
        markdown += literal(text.slice(at, match.index)) + match[0]
        at = match.index + match[0].length
      }
      markdown += literal(text.slice(at))
      return h(MarkdownText, { text: markdown, labels: MARKDOWN_LABELS, variant: MARKDOWN_VARIANT })
    }

    /**
     * 选区即时释义那一行(D160)。纯函数,单测直接喂状态断言文案。
     *
     * 四条口径,每一处都是用户裁定或实测的结论:
     *   · `pending` —— 等闸门许可时说「排队中…」而不是「翻译中…」。整篇翻译正占满并发名额时
     *     这一条确实在等,屏幕上转半分钟不说原因,用户只会以为它挂了(闸门是全局的,D157);
     *   · `no-text` —— 明说这一小段没有可翻译的文字,而不是什么都不显示(什么都不显示会被
     *     当成"插件坏了");
     *   · `failed` —— 在这一行里说明原因并给「重试」,**绝不写 readerError**:它是条上的附属品,
     *     失败不该让整篇正文顶着一条红色告警;
     *   · `ready` —— 普通文字保持字面显示，公式交给正文同款渲染器。
     *
     * @param {{state?: string, zh?: string, message?: string, slow?: boolean}|null} gloss
     * @param {Function} onRetry 重试回调(点「重试」时调)。
     * @returns {object|null} React 节点;这一行不该出现时返回 null。
     */
    function glossRow(gloss, onRetry) {
      if (gloss === null || typeof gloss !== 'object') return null
      // 一条状态：`state` 是单段（老形状、以及只选了一段），`segments` 是逐段（D46）。
      // 单段时走同一份渲染 —— 多段支持不改变单段的字形与文案。
      const rows = Array.isArray(gloss.segments) && gloss.segments.length > 0
        ? gloss.segments
        : [{ blockId: gloss.blockId, state: gloss.state, zh: gloss.zh, message: gloss.message }]
      const cells = []
      rows.forEach((row, index) => {
        if (row === null || typeof row !== 'object') return
        const key = 'gloss-' + index
        // 重试带 blockId：多段时只重发这一段（见 runGlossSegment）。
        const retry = () => onRetry?.(row.blockId)
        if (row.state === 'ready') {
          cells.push(h('div', { key, className: 'paper-mark-gloss', 'data-state': 'ready' },
            renderSelectionText(row.zh)))
          return
        }
        if (row.state === 'pending') {
          cells.push(h('div', { key, className: 'paper-mark-gloss', 'data-state': 'pending', role: 'status' },
            gloss.slow === true ? '排队中…（整篇翻译正占着并发名额）' : '翻译中…'))
          return
        }
        if (row.state === 'no-text') {
          cells.push(h('div', { key, className: 'paper-mark-gloss', 'data-state': 'no-text' }, '这一小段没有可翻译的文字'))
          return
        }
        if (row.state === 'failed') {
          // 🔴 多段里一段失败不牵连其余段（用户裁定）：本段原位说原因并给「重试」，
          // 重试只重发这一段。
          cells.push(h('div', { key, className: 'paper-mark-gloss', 'data-state': 'failed', role: 'status' },
            `没译出来：${String(row.message ?? '')}`,
            h('button', { className: 'paper-btn', type: 'button', onClick: retry }, '重试')))
        }
      })
      if (cells.length === 0) return null
      // 只有一格时把那一格原样返回（单段的形状与加多段之前逐字节一致）。
      return cells.length === 1 ? cells[0] : h('div', { key: 'gloss', className: 'paper-mark-gloss-group' }, cells)
    }

    /**
     * 取某一段自己的释义状态（`segments` 形状与单段形状都认）。
     *
     * 落盘时用它拿「这一段译好了没有」—— 多段各存自己那段（D46）。
     *
     * @param {object|null} gloss 条上的释义状态
     * @param {unknown} blockId 要取哪一段
     * @returns {{state: string, zh?: string, message?: string}|null}
     */
    function glossSegmentOf(gloss, blockId) {
      if (gloss === null || typeof gloss !== 'object') return null
      const rows = Array.isArray(gloss.segments) && gloss.segments.length > 0
        ? gloss.segments
        : [{ blockId: gloss.blockId, state: gloss.state, zh: gloss.zh, message: gloss.message }]
      const hit = rows.find(row => row !== null && typeof row === 'object' && row.blockId === blockId)
      return hit === undefined ? null : hit
    }

    /**
     * 一行渲染行拆成一份可显示文本;原文那份不挂标(没有译文时标已经跟着它走了)。
     *
     * drawFigure 只对图块有意义:单栏双语档里同一块出**两条行**(原文段 + 译文段),
     * 图只画在其中一条上 —— 两条都画,读者会看到同一张图上下各一份(用户截图报过)。
     * 并排布局里两列各画一份是**对的**(它们本来就左右对照),所以由调用方按布局决定。
     */
    function readerLine(row, text, raw, column, drawFigure = true) {
      return {
        key: column === 'zh' ? row.key : `${row.key}:src`,
        id: row.id,
        tag: column === 'zh' ? row.tag : null,
        text: typeof text === 'string' ? text : '',
        raw,
        column,
        drawFigure,
      }
    }

    // ---- 行内 HTML(D150,纯函数) ----
    /**
     * Unicode 上标 / 下标表。**只有数字在表里** —— 映射只服务真标记:脚注编号 `Neo4j¹`、
     * 化学式 `H₂O`、幂 `x²`。
     * 🔴 字母与符号刻意不进表(D165,用户截图报「i 显示不对」):上/下标标签大多是 MinerU 把
     * 单词切碎、把词中连字符圈进去的 OCR 噪声 —— 实测 8 篇论文里有 `w<sup>i</sup>t<sup>h</sup>`、
     * `funct<sup>i</sup>on`、`grap<sup>h</sup><sub>-</sub>b<sub>ase</sub>d` 这类共 174 处字母上标
     * 与 38 处纯符号上下标,逐条看过**没有一处是真标记**。映射它们只是把噪声换成 Unicode
     * 上/下标字形(`ⁱ` U+2071、`₋` U+208B) —— 而正文那套字体多半没有这些码位,浏览器只好
     * 回退到别的字体,屏幕上就是一堆又小又斜的 i 和压低的连字符。
     * 表里没有的字符原样保留(†、‡ 也没有上标形式)。
     */
    const SUPERSCRIPT_CHARS = Object.freeze({
      '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
    })
    const SUBSCRIPT_CHARS = Object.freeze({
      '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
    })
    /**
     * 只脱**行内排版**标签的壳、保留里面的文字。用白名单而不是「把所有尖括号都删掉」：
     * markdown 的自动链接写作尖括号包 URL，把尖括号一律当标签会把链接吃掉。
     */
    const INLINE_TAG_RE = /<\/?\s*(?:sup|sub|i|em|b|strong|u|s|del|ins|mark|small|big|tt|code|abbr|cite|q|span|font)(?:\s+[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))*\s*\/?>/gi
    const mapChars = (value, table) => Array.from(String(value), ch => table[ch] ?? ch).join('')
    /**
     * 把正文里的行内 HTML 换成等价的可读字符(D150)。
     *
     * 🔴 背景:宿主的 MarkdownText 只白名单放行 h1–h6 的原始 HTML(render.tsx 写着
     * "raw HTML stays literal text")，所以论文里的 sup 标记会**原样显示成标签**。
     * 作者与单位那两行是重灾区 —— 实测原文是
     * "Jinghao Luo<sup>2†</sup>, …" 与 "<sup>1</sup>Hong Kong Baptist University"。
     * 上标映射成 Unicode 上标字符(²、¹)，映射不到的(†、‡)原样留下；其余行内标记只脱壳。
     *
     * ⚠️ 只在**渲染前**用。送给翻译、/select-ask 与导出 HTML 的仍是原串 —— 标记是原文的
     * 一部分，抹掉会让块 id 的锚点对不上。
     * ⚠️ 含代码围栏的串整段跳过:围栏里是**逐字**要显示的内容(论文里贴 HTML 样例不罕见)，
     * 改写它就是改内容。宁可显示成标签，也不动它。
     *
     * 🔴 **上标里的字母与符号还给句子**(D165,用户截图报「i 显示不对」):MinerU 把单词里的字母、
     * 词中的连字符判成上/下标,屏幕上于是出现 `wⁱtʰ`、`functⁱon`、`graph₋based` 这类字形(见
     * `SUPERSCRIPT_CHARS` 里那段说明)。做法是**表里只留数字**,字母与符号原样回到句子里。
     * ⚠️ 代价写在这里备查:真指数 `x<sup>n</sup>` 显示成 `xn`,`Ca<sup>2+</sup>` 显示成 `Ca²+`。
     * 实测 8 篇论文 174 处字母上标 + 38 处纯符号上下标全是噪声、0 处真标记,所以不做上下文猜测;
     * 真遇上了要按**邻居**判(词中间 vs 词尾独立),而不是把字母/符号放回表里。
     */
    function displayInlineHtml(text) {
      if (typeof text !== 'string' || text.indexOf('<') === -1) return text
      const fence = String.fromCharCode(96).repeat(3)
      if (text.includes(fence) || text.includes('~~~')) return text
      return text
        .replace(/<\s*sup\s*>([\s\S]*?)<\s*\/\s*sup\s*>/gi,
          (_, body) => mapChars(body.replace(INLINE_TAG_RE, ''), SUPERSCRIPT_CHARS))
        .replace(/<\s*sub\s*>([\s\S]*?)<\s*\/\s*sub\s*>/gi,
          (_, body) => mapChars(body.replace(INLINE_TAG_RE, ''), SUBSCRIPT_CHARS))
        .replace(/<\s*br\s*\/?\s*>/gi, ' ')
        .replace(INLINE_TAG_RE, '')
    }
    // ---- 行间公式(T17a,纯函数) ----
    // 送给 MarkdownText 的是带 $$ 包装的行间公式,使它按块级公式排版。编号**不在**串里:
    // KaTeX 的 \tag{} 会长出一个自己的右侧编号,与书式排版里独立成行的 (n) 位置不同 ——
    // 编号由标渲染层单独画,这里只保证公式本体干净。
    /**
     * @param {unknown} math 块的 math 字段({tex, tag?},tex 已由 blocks.js 剥掉外层 $$ 与 \tag)。
     * @returns {string} 行间公式串;tex 缺失或非字符串时是空串。
     */
    function equationSource(math) {
      const tex = typeof math?.tex === 'string' ? math.tex : ''
      if (tex.trim() === '') return ''
      return `$$\n${tex}\n$$`
    }

    // ---- 表格 → GFM(T17a,纯函数) ----
    // 块里的 html 是 MinerU 的 table_body,即整段 <table>…</table>,不是可读文本;直接喂给
    // MarkdownText 只会得到一坨源码(它只白名单放行 h1–h6 的原始 HTML)。所以自己裁外壳、
    // 逐 tr / td 折成 GFM。首行当表头,th 与 td 同等对待 —— MinerU 的表头实测就写在 td 里。
    // 格内的 $…$ 原样留着,交给 KaTeX。
    //
    // 🔴 折的单位是**逻辑栅格**,不是 DOM 里的格子(与 lib/export.js 的 tableToGfm 同一口径):
    // - 空单元格(<td></td>)必须占住自己的槽位。丢掉它们会让同一行后面的值整体左移 ——
    //   表头 Model|Recall|Precision、数据行 Baseline|空|0.8 折成 Baseline|0.8|空,
    //   Precision 的数值被印在 Recall 名下;
    // - rowspan / colspan 改变的是**逻辑列数**。首行 Model rowspan=2 | Scores colspan=2、
    //   次行 Recall | Precision 是 3 个逻辑列,按首行的 DOM 单元格数(2)裁剪会删掉整列。
    // 被上方 rowspan 盖住的槽位留空串(GFM 没有 rowspan,重复父格文字会伪造本行的值)。
    // 开闭标签都按「<td / <th 后面必须跟空白或 >」认,否则 <thead> 会被当成单元格开头。
    const TABLE_ROW = /<tr(?:\s[^>]*)?>([\s\S]*?)(?=<\/tr\s*>|<tr(?:\s[^>]*)?>|<\/table\s*>|<\/thead\s*>|<\/tbody\s*>|<\/tfoot\s*>|$)/gi
    const TABLE_CELL = /<t([hd])((?:\s[^>]*)?)>([\s\S]*?)(?=<\/t[hd]\s*>|<t[hd](?:\s[^>]*)?>|$)/gi
    /** 合并跨度只认 2..MAX 的整数:缺失、0、1、畸形、离谱大值一律当 1。 */
    const TABLE_SPAN = /\b(rowspan|colspan)\s*=\s*(?:"\s*(\d{1,2})\s*"|'\s*(\d{1,2})\s*'|(\d{1,2}))/gi
    const TABLE_SPAN_MAX = 64
    /** 换行折成 GFM 的 <br>:不折的话一个换行在 GFM 里只是一个空格,行内换行会被吞掉。 */
    const GFM_LINE_BREAK = /\s*\n\s*/g

    /** 单元格的纯文本:剥标签、解实体、转义竖线、折空白。 */
    function tableCellText(cell) {
      return String(cell ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;|&apos;/gi, "'")
        .replace(/&amp;/gi, '&')
        .trim()
        // 竖线**逐根**转义:([^\\])\\| 漏掉行首与连续竖线里的后几根(|x|、a || b),
        // 漏一根就在 GFM 里多切一列。先把已有转义归一,免得转两次。
        .replace(/\\\|/g, '|')
        .replace(/\|/g, '\\|')
        .replace(GFM_LINE_BREAK, '<br>')
    }

    /** 一个单元格的合并跨度。 */
    function tableSpans(attributes) {
      const spans = { rowspan: 1, colspan: 1 }
      for (const match of String(attributes ?? '').matchAll(TABLE_SPAN)) {
        const value = Number.parseInt(match[2] ?? match[3] ?? match[4] ?? '', 10)
        if (Number.isInteger(value) && value > 1 && value <= TABLE_SPAN_MAX) spans[match[1].toLowerCase()] = value
      }
      return spans
    }

    /** 一行的 DOM 单元格(含合并跨度);空单元格照样占位。 */
    function tableRowCells(content) {
      const cells = []
      for (const match of String(content ?? '').matchAll(TABLE_CELL)) {
        cells.push({ text: tableCellText(match[3]), ...tableSpans(match[2]) })
      }
      return cells
    }

    /**
     * 按合并关系铺成逻辑栅格:字符串二维数组,每行等宽。
     *
     * 被上方 rowspan 盖住的槽位留空串 —— GFM 没有 rowspan,把父格文字重复到被盖住的格
     * 会伪造出「本行的值」(数据行第一列凭空长出表头的 Model)。
     */
    function tableGrid(rows) {
      const grid = []
      const covered = new Set()
      let width = 0
      for (let index = 0; index < rows.length; index += 1) {
        const line = []
        let column = 0
        for (const cell of rows[index]) {
          while (covered.has(`${index}:${column}`)) {
            line.push('')
            column += 1
          }
          line.push(cell.text)
          for (let extra = 1; extra < cell.colspan; extra += 1) line.push('')
          for (let row = index + 1; row < Math.min(index + cell.rowspan, rows.length); row += 1) {
            for (let extra = 0; extra < cell.colspan; extra += 1) covered.add(`${row}:${column + extra}`)
          }
          column += cell.colspan
        }
        while (covered.has(`${index}:${column}`)) {
          line.push('')
          column += 1
        }
        width = Math.max(width, line.length)
        grid.push(line)
      }
      for (const line of grid) while (line.length < width) line.push('')
      return grid
    }

    /**
     * MinerU 的 table_body 转 GFM 表格。
     *
     * 非字符串、没有 <tr>、栅格宽度为 0,一律返回空串(不抛错)—— 返回半个表头或一行
     * 分隔线都会让 MarkdownText 把噪声当正文渲染。
     *
     * @param {unknown} html 块的 html 字段。
     * @returns {string} 带表头、分隔行与数据行的 GFM;转不出来时是空串。
     */
    function tableToGfm(html) {
      if (typeof html !== 'string' || html.trim() === '') return ''
      const rows = []
      for (const match of html.matchAll(TABLE_ROW)) {
        const cells = tableRowCells(match[1])
        if (cells.length === 0) continue
        rows.push(cells)
      }
      if (rows.length === 0) return ''
      const grid = tableGrid(rows)
      const width = grid[0].length
      if (width === 0) return ''
      // 只有一行时不硬造一条空数据行:GFM 允许表体只有分隔行,凭空补一行的字比不补更难查。
      const lines = [`| ${grid[0].join(' | ')} |`, `| ${grid[0].map(() => '---').join(' | ')} |`]
      for (const row of grid.slice(1)) lines.push(`| ${row.join(' | ')} |`)
      return lines.join('\n')
    }

    // ---- 内联跳转标记(T17a,纯函数) ----
    // 引用编号挂 data-ref,公式编号挂 data-eq。只认"本篇里真的存在的编号":引用编号来自参考
    // 文献块开头的 [n](条目正文里的年份括号不算),公式编号来自 math 块的 tag。认不出、或编号
    // 不在集合里,一律原样留在纯文本里 —— 不猜、不改写正文。
    // 🔴 一次引用多篇(`[42, 43]`、`[40–41]`)在真实论文里很常见(实测 ResNet 一篇就有
    // `[42, 43]` 3 次、`[40, 41]` 2 次)。旧版正则只认 `[41]` 这一种形态,多标号会整段落回
    // 纯文本 —— 那是缺口,不是刻意省略。现在把**连编号带分隔符**的整段一起捕获,再由
    // {@link refItemsOf} 摊成单个编号。
    //
    // 仍然要求方括号内**以数字开头**:`[.5, .95]` 这类置信区间因此天然不匹配(实测同一篇里
    // 出现 7 次),不需要额外的黑白名单。
    // 🔴 编号位数不能写死 3 位：实测一篇综述有 1411 条参考文献，正文里出现 `[841, 1141]`、
    // `[1211, 1372]` 这类四位数编号（`\d{1,3}` 会把它们整段挡掉，界面上就是"悬停没反应"）。
    // 上限给到 5 位足以覆盖任何真实文献表，同时仍挡掉更长的方括号噪声。
    const REF_NUMBER = /\[(\d{1,5}(?:\s*[,，、–—-]\s*\d{1,5})*)\]/g
    // 公式号不加单词边界:词边界只对拉丁字母成立,中文的"式 (4)"加了就永远匹配不上。
    const EQUATION_NUMBER = /(?:\bEquations?\b|\bEqs?\.|式)\s*\(?\s*(\d{1,3})\)?/g
    /** 引用条目开头的方括号编号;条目正文里的年份括号不会被当成编号。 */
    const REFERENCE_LEAD = /^\[\s*(\d{1,5})\s*\]/
    /** 连字符区间的最大展开跨度;超过它的一律不当作引用区间。 */
    const REF_RANGE_MAX = 200

    /**
     * 把一个引用标记的内部文本摊成单个编号字符串。
     *
     * 逗号/顿号分隔 = 并列,原样列出;连字符/短破折号/长破折号分隔 = 区间,展开。
     * 任何一个成分认不出来(例如 `4a`、小数、空段)**整段作废**返回空数组:
     * 只认得出的那几个编号不算数 —— 显示半截引用比不显示更坏,读者会以为那就是全部。
     *
     * 区间跨度过大也整段作废:那不是引用区间,是解析事故。
     *
     * @param {unknown} inner 方括号内部的文本(不含两侧方括号)。
     * @returns {string[]} 单个编号,按出现顺序;空数组表示"这不是引用标记"。
     */
    function refItemsOf(inner) {
      if (typeof inner !== 'string' || inner === '') return []
      const items = []
      for (const chunk of inner.split(/[,，、]/)) {
        const range = /^\s*(\d{1,5})\s*[–—-]\s*(\d{1,5})\s*$/.exec(chunk)
        if (range !== null) {
          const start = Number(range[1])
          const end = Number(range[2])
          if (end < start || end - start > REF_RANGE_MAX) return []
          for (let value = start; value <= end; value += 1) items.push(String(value))
          continue
        }
        const single = /^\s*(\d{1,5})\s*$/.exec(chunk)
        if (single === null) return []
        items.push(single[1])
      }
      return items
    }

    /**
     * 把段落切成"文字段 + 标记"的有序片段。标记是结构化对象({"type":"ref"|"eq", value}),
     * 不拼 HTML 字符串 —— 拼串就得在渲染层再拆一次,两边对不齐。
     *
     * 两个模式都带 g,lastIndex 在换模式时不会被重置,所以每次 exec 前按 cursor 重新定位;
     * 空匹配(两个正则都不可能产生)原地踏步时按一个字符推进,保证一定会终止。
     *
     * `ref` 片段一次引用多篇时带 {@link items}:正文**原样**保留(`[42, 43]` 不拆成两段),
     * 悬停预览再逐条展开。单编号时不带 `items` —— 与旧行为逐字段相同,既有断言不受影响。
     *
     * 多标号里只要有一个编号不在本篇集合内,整段按纯文本处理(同 {@link refItemsOf} 的口径):
     * 显示半截引用会让读者以为那就是全部。
     *
     * @param {unknown} text 段落文本。
     * @param {unknown} known {refs: Set, eqs: Set},本篇真实存在的编号。
     * @returns {Array<{type: string, value: string, items?: string[]} | {type: 'text', text: string}>}
     */
    function inlineRefs(text, known) {
      if (typeof text !== 'string' || text === '') return []
      const refs = known?.refs instanceof Set ? known.refs : null
      const eqs = known?.eqs instanceof Set ? known.eqs : null
      const parts = []
      let plain = ''
      const flush = () => {
        if (plain !== '') parts.push({ type: 'text', text: plain })
        plain = ''
      }
      let cursor = 0
      while (cursor < text.length) {
        REF_NUMBER.lastIndex = cursor
        EQUATION_NUMBER.lastIndex = cursor
        const ref = refs === null ? null : REF_NUMBER.exec(text)
        const eq = eqs === null ? null : EQUATION_NUMBER.exec(text)
        const hit = ref !== null && (eq === null || ref.index <= eq.index) ? 'ref' : eq === null ? null : 'eq'
        if (hit === null) break
        const match = hit === 'ref' ? ref : eq
        plain += text.slice(cursor, match.index)
        if (hit === 'ref') {
          const items = refItemsOf(match[1])
          if (items.length > 0 && items.every(number => refs.has(number))) {
            flush()
            // 单编号不带 raw/items:与旧的 {type, value} 逐字段相同,既有断言照旧通过。
            // 多标号必须带 raw —— 渲染时按它原样输出(`[42,43]` 不能变成 `[42, 43]`)。
            parts.push(items.length === 1
              ? { type: 'ref', value: items[0] }
              : { type: 'ref', value: items.join(','), items, raw: match[0] })
          } else {
            plain += match[0]
          }
        } else if (eqs.has(match[1])) {
          flush()
          parts.push({ type: 'eq', value: match[1] })
        } else {
          plain += match[0]
        }
        cursor = match.index + Math.max(1, match[0].length)
      }
      plain += text.slice(cursor)
      flush()
      return parts
    }

    /** 这一块贡献的引用编号:只有参考文献块的开头 [n] 算,别的段落里出现的方括号不算编号。 */
    function refNumbersOf(block) {
      const text = typeof block?.sourceText === 'string' ? block.sourceText : ''
      if (text === '' || readerKindOf(block) !== 'references') return ''
      const lead = REFERENCE_LEAD.exec(text)
      return lead === null ? '' : lead[1]
    }

    /**
     * 编号 → 该条参考文献的**原文**(去掉开头的 `[n]` 与两侧空白)。
     *
     * 悬停预览要给人看的是条目文字本身,不是块 id —— 所以与 {@link referenceIndex} 分开:
     * 那个给"跳到哪一段"用,这个给"显示什么"用。两者同一口径地只认参考文献块**开头**的编号。
     *
     * @param {unknown} blocks 阅读器的块列表。
     * @returns {Map<string, {blockId: string, text: string}>}
     */
    function referenceTexts(blocks) {
      const texts = new Map()
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block === null || typeof block !== 'object' || typeof block.id !== 'string') continue
        const number = refNumbersOf(block)
        if (number === '' || texts.has(number)) continue
        const source = typeof block.sourceText === 'string' ? block.sourceText : ''
        texts.set(number, { blockId: block.id, text: source.replace(REFERENCE_LEAD, '').trim() })
      }
      return texts
    }

    /** 全文真实的编号集合。非数组入参按没有编号处理,不抛错。 */
    function numbersOf(values, pick) {
      const numbers = new Set()
      if (!Array.isArray(values)) return numbers
      for (const block of values) {
        const number = pick(block)
        if (number !== '') numbers.add(number)
      }
      return numbers
    }

    /**
     * 本篇真实存在的编号:refs 来自参考文献块,eqs 来自 math 块的 tag。
     *
     * 编号制整篇一条都没识别出来时**才**建作者-年份索引:那套索引要解析每一条参考文献的
     * 姓氏与年份,对编号制论文是纯浪费(实测 4128 个 ref_text 块,建一次不便宜)。
     */
    function readerNumbers(blocks) {
      const refs = numbersOf(blocks, refNumbersOf)
      return {
        refs,
        eqs: numbersOf(blocks, block => (typeof block?.math?.tag === 'string' ? block.math.tag : '')),
        authorYears: refs.size > 0 ? new Map() : authorYearIndex(blocks),
      }
    }
    /**
     * 编号 → 它所在的块 id。参考文献块的开头 `[n]` 与 math 块的 tag 都在这里。
     *
     * 🔴 只收**该编号真的定义在哪个块上**这一条事实，不管正文有没有引用它。
     * 反过来查（正文引用了但全文没有这个编号）在 {@link citedNumbersOf} 里被过滤掉 ——
     * 点了跳不到东西的链接比没有链接更坏。
     */
    function referenceIndex(blocks) {
      const index = new Map()
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block === null || typeof block !== 'object' || typeof block.id !== 'string') continue
        const refs = refNumbersOf(block)
        for (const number of refs === '' ? [] : refs.split(',')) {
          if (!index.has(number)) index.set(number, { blockId: block.id, kind: 'ref' })
        }
        const tag = typeof block.math?.tag === 'string' ? block.math.tag : ''
        if (tag !== '' && !index.has(tag)) index.set(tag, { blockId: block.id, kind: 'eq' })
      }
      return index
    }

    /**
     * 这一块引用了哪些**全文真有**的编号（按出现顺序、去重）。
     *
     * 扫原文与译文两份：用户读的是译文，编号通常原样保留，但模型偶尔会换写法；
     * 只扫一份会让另一半引用显示不出来。
     */
    function citedNumbersOf(block, index) {
      const text = [block?.sourceText, block?.zh].filter(value => typeof value === 'string').join('\n')
      if (text === '' || !(index instanceof Map)) return []
      const seen = new Set()
      const found = []
      const pattern = new RegExp(REF_NUMBER.source, REF_NUMBER.flags.includes('g') ? REF_NUMBER.flags : REF_NUMBER.flags + 'g')
      for (const match of text.matchAll(pattern)) {
        const number = match[1]
        if (seen.has(number) || !index.has(number)) continue
        seen.add(number)
        found.push(number)
      }
      return found
    }

    // ---- 代码块正文补围栏(T18,纯函数) ----
    // 🔴 blocks.js 的 ASSET_KEYS.code.html 取的是 MinerU 的 code_body,**没有任何围栏保证**:
    // 跨 78 篇真实论文实测,251 个 code 块里 42 个(16.7%)是带 HTML 外壳的原文。直接喂给
    // GFM 会把内容里的 ## 渲染成标题、| 渲染成表格、* 渲染成强调 —— 不是理论风险。
    // 这里做三件事:已是围栏的原样返回(不套第二层);带外层 HTML 容器时剥壳并还原实体;
    // 其余自己补围栏,且围栏长过内容里最长的反引号串(CommonMark 规则,否则被提前闭合)。
    /** 行首(最多三个空格)三个及以上反引号或波浪号 = 已经是围栏。 */
    const CODE_FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/
    /** MinerU 的 code_body 外层容器:div / pre / code,可带属性。 */
    const CODE_SHELL_OPEN = /^\s*<(div|pre|code)\b[^>]*>/i
    /** 实体还原。&amp; 必须最后还原,否则 &amp;lt; 会被解成 <。 */
    const CODE_ENTITIES = [
      [/&lt;/gi, '<'],
      [/&gt;/gi, '>'],
      [/&quot;/gi, '"'],
      [/&#0*39;|&apos;/gi, "'"],
      [/&nbsp;/gi, ' '],
      [/&amp;/gi, '&'],
    ]

    /**
     * 代码块正文 → 一定能按代码渲染的 Markdown。
     *
     * 非字符串、空串、剥完壳什么都没有,一律空串(不抛错)—— 空串让 readerPayloadOf 退回
     * 段落口径,总比把一个孤寡围栏当正文渲染出来好。
     *
     * @param {unknown} html 块的 html 字段(MinerU 的 code_body)。
     * @returns {string} 已围栏的原样返回;其余是补齐围栏后的 Markdown;转不出来是空串。
     */
    function codeSource(html) {
      if (typeof html !== 'string') return ''
      if (html.trim() === '') return ''
      // 已是围栏:原样返回。再套一层会让代码块里出现第二个代码块。
      if (CODE_FENCE_LINE.test(html.trim())) return html
      let text = html
      // 外壳最多剥三层(div > pre > code),再多就不是 MinerU 的形状;上限同时保证这个
      // 循环不会被畸形串拖成不息。
      for (let depth = 0; depth < 3; depth += 1) {
        const open = CODE_SHELL_OPEN.exec(text)
        if (open === null) break
        const close = new RegExp('</' + open[1].toLowerCase() + '\\s*>\\s*$', 'i').exec(text)
        if (close === null) break
        text = text.slice(open[0].length, text.length - close[0].length)
      }
      let body = text
      for (const [pattern, replacement] of CODE_ENTITIES) body = body.replace(pattern, replacement)
      body = body.trim()
      if (body === '') return ''
      // 剥完壳发现里面本身就是围栏(MinerU 偶尔把已围栏的 code 再包一层 div)
      if (CODE_FENCE_LINE.test(body)) return body
      let longest = 0
      for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
      const fence = '`'.repeat(Math.max(3, longest + 1))
      return fence + 'txt\n' + body + '\n' + fence
    }

    // ---- 块渲染载荷(T17a) ----
    // 交给 MarkdownText 的字号档位与本地化文案。labels 必须是**引用稳定**的对象:每次新建
    // identity 会丢掉 MarkdownText 自己的流式渲染缓存(它把 labels 当缓存键)。
    const MARKDOWN_VARIANT = 'body'
    const MARKDOWN_LABELS = Object.freeze({ code: Object.freeze({ copyLabel: '复制代码', copiedLabel: '已复制' }), footnotes: '脚注' })
    /** 9 类块类型。表外的一律按 para 走,不新开分支。 */
    const READER_KINDS = Object.freeze(['heading', 'para', 'math', 'table', 'figure', 'code', 'references', 'note'])
    /** 正文开关的两个取值。文案与 READER_MODES 同一套顺序,别只改一处。 */
    /** 原页位图档。它自己一格，与「原文」（英文正文）是两回事 —— 用户裁定（D183）。 */
    const PDF_PANE = 'pdf'
    /** 是不是原页位图档。所有「要不要加载 PDF / 要不要走位图定位」的分支都问它，别写死字面量。 */
    function isPdfPane(value) {
      return value === PDF_PANE
    }
    /**
     * 顶栏视图选择：PDF / 原文 / 译文 / 双语 / 笔记。
     *
     * 🔴 用户裁定（D183）：「原文」原本指的是**原页位图**，那个改叫「PDF」；新的「原文」
     * 是纯英文正文（Markdown 源文段落），与译文逐段对齐。两档都是「原版内容」，但一个是
     * 版面、一个是文本，读法完全不同。
     * 🔴 双语恒定**原文在上、译文在下**，不给顺序开关；并排（split）退役。
     */
    const PANE_VIEWS = Object.freeze([
      Object.freeze({ value: PDF_PANE, label: 'PDF' }),
      Object.freeze({ value: 'src', label: '原文' }),
      Object.freeze({ value: 'zh', label: '译文' }),
      Object.freeze({ value: 'bi', label: '双语' }),
      Object.freeze({ value: 'notes', label: '笔记' }),
    ])
    /** 页面图取不到时的一句原因。404(页数越界)与 503(渲染器暂不可用)在这里不带状态码。 */
    const PAGE_IMAGE_FAILED_NOTE = '这一页的页面图没能加载(可能是页数越界,或页面图渲染暂不可用);正文照常可读。'

    /** 详情页封面的宽度档。比正文的原页小一档：它只是给人认一下"是不是这篇"。 */
    const DETAIL_COVER_WIDTH = 600

    /**
     * 正文排版的默认值（P6，对照 EasyRead 的 design.md §版面）。
     *
     * EasyRead 的版心是 35em / 18px / 行距 1.9；**版心我们做不到** —— 侧栏宽度不由我们定
     * （宿主 300px 起、上限视口 70%）。字号与行距能做，就按它的比例给默认值。
     */
    const DEFAULT_FONT_SIZE = 18
    // 行距默认从 EasyRead 的 1.9 收到 1.7。1.9 在这之前**从没真正生效过**（宿主的 .markdown
    // 用 font: 简写盖掉了它，见样式表里那条注释），修好继承链之后按 1.7 落地 —— 用户反馈
    // 「行距太开」。滑杆随时能调回 1.9，区间 1.5–2.2。
    const DEFAULT_LINE_HEIGHT = 17
    const MIN_FONT_SIZE = 14
    const MAX_FONT_SIZE = 24
    /** 行距的上下界。滑杆与存储都用**十分之一**口径（19 = 1.9），与 --reader-line-height 一致。 */
    const MIN_LINE_HEIGHT = 15
    const MAX_LINE_HEIGHT = 22
    /** 排版偏好的存储键。字号/行距是长期偏好，落 localStorage，不进插件运行数据。 */
    const TYPE_PREF_KEY = 'dsh-paper:reader-type'
    /** 视图档位（PDF / 原文 / 译文 / 双语 / 笔记）的存储键。**全局一份**，不按论文分（D152）。 */
    const PANE_PREF_KEY = 'dsh-paper:reader-pane'
    /**
     * 并排时**另一格**的档位键（D183）。
     *
     * 🔴 为什么要两个键：并排后同一篇在两格里同时显示，两格各选各的档 —— 一个键会让
     * 后渲染的那格把先渲染那格的档顶掉，用户刚选完就跳回去，看着像「点了没反应」。
     * 🔴 仍然是**全局一份、不按论文分**（D152 原意不变）：它答的是「我习惯左英文右译文」，
     * 不是「这一篇怎么看」。 */
    const PANE_PEER_PREF_KEY = 'dsh-paper:reader-pane-peer'
    /** 原页裁边的存储键。同样全局一份：它答的是「我习惯怎么看原页」。 */
    const CROP_PREF_KEY = 'dsh-paper:reader-crop'

    /**
     * 读一个偏好对象（D149 起用于排版，D152 起按 key 复用）。读不出来一律返回 null。
     *
     * 🔴 三层都要兜住，缺一层就会在某个环境里炸：localStorage 可能压根不存在（测试替身、
     * 部分浏览器的隐私模式），存着的东西可能不是 JSON（人手改过、别的版本写过），
     * 写的时候还可能抛 QuotaExceededError。三种情况都只该退回默认值 —— 丢的是偏好，不是正文。
     */
    function readPref(key) {
      try {
        const raw = globalThis.localStorage?.getItem(key)
        if (typeof raw !== 'string' || raw === '') return null
        const value = JSON.parse(raw)
        return value !== null && typeof value === 'object' ? value : null
      } catch {
        return null
      }
    }
    function writePref(key, value) {
      try {
        globalThis.localStorage?.setItem(key, JSON.stringify(value))
      } catch {
        // 写不进去就算了：下次打开退回默认值，不该为此打断阅读。
      }
    }
    /**
     * 字体族清单。**按语言分开两份**（用户裁定：原文是英文，不该被中文字体名接管）。
     *
     * 🔴 为什么要分：界面上那三个按钮改的是**当前档位**那一套排版，而双语/并排档里
     * 原文段与译文段同时在场。共用一份清单时，中文档选的「宋体」会原样落到英文段上 ——
     * 宋体没有拉丁字形，浏览器只能回退，读者的选择于是看起来「没生效」。
     *
     * 🔴 「系统默认」是**栈本身**为空，不是名字叫 'system-ui'：空栈表示不写 font-family，
     * 由浏览器用自己那套默认字体渲染（Chrome 在中文 Windows 上是宋体 / 雅黑）。
     * 写死 system-ui 反而会剥夺用户改浏览器默认字体的能力，那是另一回事。
     *
     * 固定清单，不给自由输入 —— 允许任意字符串等于允许读者把正文变成豆腐块，
     * 而浏览器又不提供"列出系统字体"的接口（字体枚举要用户授权且各浏览器行为不一）。
     *
     * 🔴 **每一档都必须是"换台电脑也还在"的字体**（用户裁定：这些字体要在别的机器上也可用）。
     * 选名依据是官方清单，不是本机 `C:\Windows\Fonts` 里有什么：
     *
     *   · Windows 11 核心字体清单（learn.microsoft.com/typography/fonts/windows_11_font_list）
     *     —— 任何语言版 Windows 都带的那批；
     *   · W3C clreq《Recommended System Font Mappings for Generic Chinese Font Families》
     *     —— 逐款标了 Built-in / OS optional / Downloadable，还给了 macOS 与 Linux 的名字。
     *
     * 于是栈的排法是**跨平台优先级**而非"本机有什么排前面"：每档第一个名字是至少一个主流平台
     * 一定有的，后面依次是另外两个平台的对应款，末尾永远是 CSS 通用族。换一台没有第一款字体
     * 的机器，浏览器顺着往下找，最差落到通用族 —— 仍是完整字形，不会是豆腐块。
     *
     * 🔴 特意**没有**收进来的（它们在本机上确实存在，但不保证别人也有）：
     *   · Noto Sans/Serif SC、HarmonyOS Sans SC —— 微软核心清单里没有，是第三方装上去的；
     *   · 方正系列（FZShuTi / FZYaoTi）、华文系列（STSong / STKaiti / STFangsong / STXingkai /
     *     STLiti / STXihei…）—— Windows 上来自 Office，macOS 上才是系统自带，
     *     所以它们只作为**栈中间的一环**出现，绝不单独成为某一档的唯一希望；
     *   · 隶书 LiSu、幼圆 YouYuan —— 同上，早期 Office 内置，不是 Windows 自带。
     *   这些名字留在栈里是有用的（装了 Office 的机器能命中），但**没有任何一档以它们打头**。
     *
     * ⚠️ 楷体在 Windows 上是 simkai.ttf，英文族名 `KaiTi`；`STKaiti` 是另一款
     * （STKAITI.TTF，华文楷体），两者不是同一款字，所以栈里是两个名字、不能说谁代替谁。
     */
    const SRC_FONT_FAMILIES = Object.freeze([
      Object.freeze({ value: 'system', label: '系统默认', stack: '' }),
      Object.freeze({
        value: 'serif', label: '衬线', group: '衬线体',
        stack: "Georgia,'Times New Roman',Times,'Source Serif Pro',serif",
      }),
      Object.freeze({
        value: 'classic', label: '古典', group: '衬线体',
        stack: "'Iowan Old Style',Charter,Constantia,Cambria,Georgia,serif",
      }),
      Object.freeze({
        value: 'book', label: '书籍', group: '衬线体',
        stack: "'Palatino Linotype',Palatino,'Book Antiqua',Garamond,Georgia,serif",
      }),
      Object.freeze({
        value: 'sans', label: '无衬线', group: '无衬线体',
        stack: "'Segoe UI','Helvetica Neue',Helvetica,Arial,'Liberation Sans',sans-serif",
      }),
      Object.freeze({
        value: 'humanist', label: '人文', group: '无衬线体',
        stack: "Verdana,Tahoma,'Trebuchet MS','Gill Sans MT','Gill Sans',sans-serif",
      }),
      Object.freeze({
        value: 'mono', label: '等宽',
        stack: "'Cascadia Mono',Consolas,Menlo,'DejaVu Sans Mono','Liberation Mono',monospace",
      }),
      Object.freeze({
        value: 'kai', label: '手写',
        stack: "'Segoe Script','Segoe Print','Bradley Hand','Comic Sans MS',cursive",
      }),
    ])
    const ZH_FONT_FAMILIES = Object.freeze([
      Object.freeze({ value: 'system', label: '系统默认', stack: '' }),
      // 🔴 顺序就是「系统优先、自带兜底」（用户裁定，D207）：SimSun / 微软雅黑 排在最前，
      // 机器上有原版就用原版；没有时落到随包自带的 Paper Noto（D207），任何平台都渲染得出。
      // 浏览器从栈左往右找第一个**存在**的字体，不需要任何运行时检测。
      Object.freeze({
        value: 'serif', label: '宋体', group: '印刷体',
        stack: "SimSun,'Songti SC',STSong,'Paper Noto Serif SC','Noto Serif CJK SC','Source Han Serif SC',serif",
      }),
      Object.freeze({
        value: 'sans', label: '黑体', group: '印刷体',
        stack: "'Microsoft YaHei','Heiti SC','PingFang SC','Paper Noto Sans SC','Noto Sans CJK SC','Source Han Sans SC','WenQuanYi Zen Hei',sans-serif",
      }),
      Object.freeze({
        value: 'kai', label: '楷体', group: '印刷体',
        stack: "KaiTi,'Kaiti SC',STKaiti,'LXGW WenKai',serif",
      }),
      Object.freeze({
        value: 'fangsong', label: '仿宋', group: '印刷体',
        stack: "FangSong,STFangsong,'Noto Serif CJK SC',serif",
      }),
      Object.freeze({
        value: 'yuan', label: '圆体', group: '印刷体',
        stack: "'Yuanti SC',YouYuan,'Microsoft YaHei',sans-serif",
      }),
      Object.freeze({
        value: 'xingkai', label: '行楷', group: '书体',
        stack: "STXingkai,'Xingkai SC',KaiTi,cursive",
      }),
      Object.freeze({
        value: 'lishu', label: '隶书', group: '书体',
        stack: "LiSu,'Libian SC',STLiti,serif",
      }),
    ])
    /** 某一侧的字体清单。side 是 'src' / 'zh'。 */
    function fontFamiliesOf(side) {
      return side === 'src' ? SRC_FONT_FAMILIES : ZH_FONT_FAMILIES
    }
    /**
     * 字体菜单的 items（宿主 Menu 的三态条目：普通项 / 分组标题 / 分隔线）。
     *
     * 🔴 分组标题只在**同组两项以上**时插：一项底下顶个标题只是噪声。
     * 中文那侧「印刷体（五项）/ 书体（两项）」的分法是有意义的 —— 前者拿来读，后者拿来摆；
     * 英文那侧衬线组三项、无衬线组两项也够格，等宽与手写各一项，于是不出标题。
     *
     * ⚠️ 组名**必须与所有档位名错开**：两者撞名时菜单上会出现两个一模一样的词，
     * 一个点得动一个点不动（第一版英文组名写成「衬线」，与档位「衬线」撞了个正着）。
     *
     * 标题的 id 加 group: 前缀，纯粹为了不与某个档位的 value 撞车 —— 宿主拿它当 key。
     */
    function fontMenuItemsOf(side) {
      const list = fontFamiliesOf(side)
      const counts = new Map()
      for (const entry of list) {
        if (entry.group === undefined) continue
        counts.set(entry.group, (counts.get(entry.group) ?? 0) + 1)
      }
      const items = []
      let current
      for (const entry of list) {
        const group = entry.group
        if (group !== current && group !== undefined && (counts.get(group) ?? 0) > 1) {
          items.push({ type: 'label', id: 'group:' + group, text: group })
        }
        if (group !== undefined) current = group
        items.push({ id: entry.value, label: entry.label })
      }
      return items
    }
    /**
     * 把存下来的 family 解析成某一侧真正要用的栈。**每侧各用各的清单**：
     * 旧数据里译文存的 'serif' 拿到原文那侧仍然叫 'serif'，但栈换成了拉丁字体。
     * 认不出的值回落该侧的第一项（系统默认）—— 与"缺字段回默认"同一口径。
     */
    function fontStackOf(side, value) {
      const list = fontFamiliesOf(side)
      const entry = list.find(item => item.value === value)
      return (entry === undefined ? list[0] : entry).stack
    }
    /** 字体族取值校验。认不出的回落该侧的默认档 —— 每侧清单不同，校验也要按侧来。 */
    function fontOf(side, value) {
      return fontFamiliesOf(side).some(entry => entry.value === value) ? value : fontFamiliesOf(side)[0].value
    }

    /**
     * 排版偏好（字号 / 行距 / 字体族），**原文与译文各一套**。
     *
     * 🔴 **全局一份、不按论文分**（D152 原意不变）：它答的是"我习惯怎么读"，不是"这一篇怎么看"。
     *
     * 🔴 **旧格式要能读**。拆包之前存的是 `{ size, height }`（只有一套），读者机器上可能就躺着
     * 这么一个对象。读成"译文那套"，原文整组用默认值 —— 升级不丢读者已经调好的字号。
     * 反过来说：把旧字段直接丢弃、整块回落默认，等于悄悄把人家调了半天的字号重置掉。
     *
     * @returns {{src: {size: number, height: number, family: string}, zh: {size: number, height: number, family: string}}}
     */
    function readTypePref() { return readPref(TYPE_PREF_KEY) }
    function typePref() {
      const raw = readTypePref()
      const pick = (side, group, fallback) => {
        const source = group !== null && typeof group === 'object' ? group : null
        // 旧格式没有 src/zh 分组，size/height 直接躺在顶层。
        const legacy = source === null && fallback === 'legacy' ? raw : null
        const sizeOf = value => clampType(value, MIN_FONT_SIZE, MAX_FONT_SIZE, DEFAULT_FONT_SIZE)
        const heightOf = value => clampType(value, MIN_LINE_HEIGHT, MAX_LINE_HEIGHT, DEFAULT_LINE_HEIGHT)
        if (legacy !== null) {
          // 旧数据没有 family 字段。原文那侧回「系统默认」，译文那侧回宋体 ——
          // 两侧清单不同，同一个字面量在两边指向的不是同一套字体。
          return { size: sizeOf(legacy.size), height: heightOf(legacy.height), family: side === 'src' ? 'system' : 'serif' }
        }
        return {
          size: sizeOf(source?.size),
          height: heightOf(source?.height),
          family: fontOf(side, source?.family),
        }
      }
      return {
        src: pick('src', raw?.src, 'default'),
        // 🔴 顶层旧字段只喂给译文那套：它是拆包前唯一存在的那一套。
        zh: pick('zh', raw?.zh, 'legacy'),
      }
    }
    /**
     * 写一套排版偏好。
     *
     * 🔴 **每次都要写全**，不能只写改动的那一组：`writePref` 是整键覆盖，
     * 只写 `{zh}` 会把 `src` 从磁盘上抹掉 —— 读者改完译文再刷新，原文那套就没了。
     *
     * @param {object} next 完整的三组值。
     */
    function writeTypePref(next) { writePref(TYPE_PREF_KEY, next) }
    /**
     * 视图档位的取值校验（D152）。只认下拉里真有的档 —— 手改过的 localStorage 不该让选择框
     * 落在一个不存在的值上（那时正文按 zh 渲染、选择框却显示别的，看着像「设置没生效」）。
     */
    function paneOf(pref, fallback = 'zh') {
      const raw = pref !== null && typeof pref === 'object' ? pref.pane : pref
      return PANE_VIEWS.some(entry => entry.value === raw) ? raw : fallback
    }
    /**
     * 并排时两格的默认对偶：左原文、右译文（用户裁定，D183）。
     *
     * 🔴 **只在这两种之间翻**。PDF 与笔记档不参与对偶：PDF 是位图、笔记是批注面板，
     * 它们与「英文 / 中文正文」不是同一类东西，硬配一对只会得到两格一图一面板。
     * 落在这两档上时并排退回「左原文右译文」—— 那是并排唯一有意义的组合。
     *
     * @param {unknown} value 当前格的档位。
     * @returns {string} 另一格该落的档位。
     */
    function dualPaneOf(value) {
      return value === 'src' ? 'zh' : 'src'
    }
    /**
     * 并排第二格在地址上的标记（D183）。
     *
     * 🔴 **为什么靠地址而不靠格号**：宿主的 paneId 是它自己 mint 出来的（`pane-1`…），
     * 既不保证顺序也不保证跨会话稳定；而这一格要记住的恰恰是「我是副格，用副格那份偏好」。
     * 把角色写进地址，面板自己就能读出来 —— 不需要宿主多给一个接口，也不会因为分栏顺序
     * 变化而把两格的偏好对调。
     * 🔴 地址是 `dsh-resource://paper/<documentId>?dual=1`：paperIdFromAddress 只取 `?` 之前，
     * 所以文档身份不受影响，两格仍指向同一篇。
     */
    const DUAL_PARAM = 'dual'
    /**
     * 一个论文地址是主格还是副格。认不出附加参数时按主格 —— 旧地址、手改过的地址都落这里。
     *
     * @param {unknown} address 面板拿到的 `dsh-resource://paper/…` 地址。
     * @returns {'main'|'peer'}
     */
    function paneRoleOf(address) {
      if (typeof address !== 'string') return 'main'
      const query = address.slice(address.indexOf('?') + 1)
      if (query === '' || address.indexOf('?') < 0) return 'main'
      for (const pair of query.split('&')) {
        const [key, value = ''] = pair.split('=')
        if (key === DUAL_PARAM && value !== '0' && value !== '') return 'peer'
      }
      return 'main'
    }
    /**
     * 主格 / 副格各自的档位偏好键（D183）。
     *
     * 两个键而不是一个：并排后两格同时显示同一篇，共用一个键会让后渲染那格把先渲染那格
     * 的档顶掉（用户刚选完就跳回去）。仍然是**全局一份、不按论文分**（D152 原意不变）。
     */
    function panePrefKeyOf(role) {
      return role === 'peer' ? PANE_PEER_PREF_KEY : PANE_PREF_KEY
    }
    /** 该角色打开论文时默认落在哪一档：主格译文（沿用旧默认），副格原文（并排就为对照）。 */
    function defaultPaneViewOf(role) {
      return role === 'peer' ? 'src' : 'zh'
    }
    /** 收进来的值一律夹回合法区间：手改过的 localStorage 不该让正文变成 200px 或 0px。 */
    function clampType(value, min, max, fallback) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
      return Math.min(max, Math.max(min, Math.round(value)))
    }

    /** 跳回后高亮持续多久。600ms 够看清又不至于碍眼（EasyRead 的 jumpback 也是短闪）。 */
    const FLASH_MS = 600

    /**
     * 阅读位置落盘的去抖窗口（D163）。
     *
     * 滚动时每跨过一段边界都写一次盘是白花的钱（见 scheduleProgress）；停手 400ms 再写，
     * 一次滑动只落一次 —— 又不会因为等太久而丢掉位置。
     */
    const READ_POSITION_SETTLE_MS = 400

    /** 目录抽屉的三个页（EasyRead 有四个，我们没有「最近」）。 */
    const DRAWER_TABS = Object.freeze([
      Object.freeze({ value: 'toc', label: '目录' }),
      Object.freeze({ value: 'terms', label: '术语' }),
      Object.freeze({ value: 'about', label: '说明' }),
    ])

    /** 阅读状态的三个档与中文标签（详情页按它画那组按钮）。 */
    const READ_STATUS_LABELS = Object.freeze([
      Object.freeze({ value: 'unread', label: '未读' }),
      Object.freeze({ value: 'reading', label: '在读' }),
      Object.freeze({ value: 'read', label: '已读' }),
    ])

    /** 打开原 PDF。页面跑在 http://127.0.0.1，window.open('file:///…') 会被浏览器按
     * "Not allowed to load local resource" 静默拦掉，所以交给宿主 /open-pdf 用系统默认
     * 程序打开；失败抛错（带宿主的中文原因与磁盘路径），由调用方给提示，不静默。 */
    function openOriginalPdf(documentId, version, editable) {
      return api('/open-pdf', { method: 'POST', body: JSON.stringify({ documentId, version, editable }) })
    }
    /** 段落类块(para / references / note)—— 内容就是 sourceText 本身。 */
    const READER_PARAGRAPH = Object.freeze(['para', 'references', 'note'])
    /** 图表类块的图片地址前缀(T17b 的资产路由;客户端半只拼串,不自己读文件)。 */
    const ASSET_ROUTE = '/api/dsh-paper/analysis-asset'

    /** UI 用的页面图宽度变体(模型侧取 896,两档在缓存键里分开,互不干扰)。 */
    const PAGE_IMAGE_WIDTH = 1200

    /**
     * 结果目录内图片的地址(资产路由)。认不出(不是非空字符串)时是空串 —— 空串让调用方
     * 按"这块没有图"处理,不拼出一个 documentId 为空的请求出去。
     *
     * @param {string} documentId 本篇的 documentId。
     * @param {unknown} imagePath 块里的 imagePath(结果目录内的相对路径)。
     * @returns {string} 资产路由地址;认不出来是空串。
     */
    /**
     * 结果目录内图片的地址(资产路由)。
     *
     * 只认**结果目录内的相对路径**(MinerU 的 img_path 实测就是 images/xxx.jpg 这种形状):
     * 带协议、盘符、反斜杠、或能越出结果目录的一律当"这块没有图" —— 空串让调用方按缺失
     * 处理,不拼出一个会把磁盘路径喂给浏览器的请求。
     *
     * @param {string} documentId 本篇的 documentId。
     * @param {unknown} imagePath 块里的 imagePath。
     * @returns {string} 资产路由地址;认不出来是空串。
     */
    function assetImageUrl(documentId, imagePath) {
      if (typeof imagePath !== 'string' || imagePath.trim() === '') return ''
      const path = imagePath.trim()
      // 协议(http: / data: / file: …)、盘符(C:\)、反斜杠、越出目录的 .. 都不认。
      if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return ''
      if (path.includes('\\')) return ''
      if (path.startsWith('/')) return ''
      if (path.split('/').some(segment => segment === '..' || segment === '.')) return ''
      return ASSET_ROUTE + '?documentId=' + encodeURIComponent(String(documentId ?? '')) + '&path=' + path.split('/').map(encodeURIComponent).join('/')
    }

    /**
     * 原页位图的地址。width 显式给出,读的人一眼看出取的是哪一档(省了服务端也是 1200)。
     *
     * crop 决定取裁边那一档缓存(服务端按 `<页>@<宽>-crop.webp` 单独存一份)。它必须与
     * /pdf-page 的 crop 参数一致 —— 图裁了而坐标没裁，选字层会整片偏出页面。
     */
    function pageImageUrl(documentId, page, width = PAGE_IMAGE_WIDTH, crop = false, pdfVersion) {
      return API + '/page-image?documentId=' + encodeURIComponent(String(documentId ?? ''))
        + '&page=' + encodeURIComponent(String(page)) + '&width=' + width + (crop ? '&crop=1' : '')
        + (pdfVersion ? '&pdfVersion=' + encodeURIComponent(pdfVersion) : '')
    }

    /**
     * 字形宽度的测量缓存（连续滚动的性能关键之一）。
     *
     * 🔴 **为什么必须缓存**：逐字符对齐要对每个字符调一次 `canvas.measureText`。
     * 真实论文实测：一篇 9 页的论文共 16,491 个字符 —— 每页一万六千次**同步**测量。
     * 单页时代这样建一次还能接受；连续滚动下窗口里同时挂三页，一次重建就是近五万次
     * `measureText`，那是主线程直接卡住半秒的量级（滚轮会一顿一顿）。
     *
     * 🔴 **为什么缓存有效率极高**：同一篇论文里出现的不同字符只有 85 个，字号虽随行高
     * 浮动，但量化到 0.1px 之后只有二十来档 —— 去重上界约 2,000 次，比逐次测量省 88%。
     * 字体固定是 serif（与 CSS 的 `.paper-pdf-word` 一致），所以"同一字号 + 同一字串"
     * 的宽度是确定的，缓存不会失真。
     *
     * 量化到 0.1px 是刻意的：字号算出来是浮点（行高 × 页高 / 1000），不量化则几乎每个
     * 词的 key 都不同，缓存命中率会掉到接近 0。0.1px 的差异在屏幕上不可见，而选区宽度
     * 只由 `letter-spacing` 的**差值**决定，缩放时也不会累积误差。
     */
    const glyphWidthCache = new Map()
    /** 缓存上界：一篇论文 85 个字符 × 三十档字号也到不了 5,000，超了说明用法出问题了。 */
    const GLYPH_CACHE_LIMIT = 5000
    /**
     * 量一个字符串在某个字号下的宽度（带缓存）。
     *
     * @param {CanvasRenderingContext2D|null} context 测量用的 2d 上下文
     * @param {number} size 字号（px）
     * @param {string} text 要量的字串
     * @returns {number|null} 宽度；上下文不可用是 null（调用方据此跳过对齐，不编一个宽度）
     */
    function glyphWidthOf(context, size, text) {
      if (context === null || context === undefined) return null
      const pixels = Number(size)
      if (!Number.isFinite(pixels) || pixels <= 0) return null
      // 量化到 0.1px —— 不量化则每个词的 key 都不同，缓存等于没有（见上面的说明）。
      const quantized = Math.round(pixels * 10) / 10
      const key = quantized + '|' + text
      const hit = glyphWidthCache.get(key)
      if (hit !== undefined) return hit
      context.font = quantized + 'px serif'
      const measured = context.measureText(text).width
      if (!Number.isFinite(measured)) return null
      // 满了就整片清掉而不是逐条淘汰：条目本身很便宜（数字 + 短串），
      // 而一篇论文的字符集是稳定的，清掉之后下一轮的命中率依然高。
      if (glyphWidthCache.size >= GLYPH_CACHE_LIMIT) glyphWidthCache.clear()
      glyphWidthCache.set(key, measured)
      return measured
    }

    /**
     * bbox(0–1000 归一化坐标) → overlay 的百分比样式。
     *
     * 🔴 归一化坐标**与渲染宽度无关**,所以换 width variant 不必重算任何坐标。定案判据是
     * 纵轴最大值 983:若是 PDF 点,A4 页高 842pt,纵轴到不了 983。
     *
     * 认不出(不是 4 元数值元组、或左上右下反了)时返回 null:不编造坐标,调用方据此
     * 只跳页、不高亮。
     *
     * @param {unknown} bbox 块的 bbox 字段。
     * @returns {{left: string, top: string, width: string, height: string}|null}
     */
    function bboxStyle(bbox) {
      if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null
      const [x0, y0, x1, y1] = bbox
      if (x1 < x0 || y1 < y0) return null
      return {
        left: (x0 / 10) + '%',
        top: (y0 / 10) + '%',
        width: ((x1 - x0) / 10) + '%',
        height: ((y1 - y0) / 10) + '%',
      }
    }

    /**
     * 按类型给出渲染载荷。认不出的类型一律按段落走,不抛错。
     *
     * `markdown` 为真表示正文是 Markdown(要过内联标记、交给 MarkdownText);`raw` 为真表示
     * 这一行的文本不是 Markdown(图注),按纯文本渲染。
     *
     * @param {object} block /reader 的块。
     * @param {string} sourceText 已归一成字符串的原文。
     * @param {string} [documentId] 本篇的 id:figure 的图片地址要用它。
     * @returns {{markdown: boolean, raw: boolean, text?: string, markdownText?: string, tag?: string, tex?: string, html?: string, caption?: string, imagePath?: string, src?: string}}
     */
    function readerPayloadOf(block, sourceText, documentId) {
      if (block.type === 'heading') return { markdown: true, raw: false, text: sourceText }
      if (block.type === 'math') {
        const equation = equationSource(block.math)
        // 没有 tex 的公式块按段落走:渲染成一行空公式等于把这块吃掉。
        if (equation === '') return { markdown: true, raw: false, text: sourceText }
        // markdownText 是真正交给 MarkdownText 的公式串:$$ 包装 + tex,编号不在里面。
        return {
          markdown: true,
          raw: false,
          markdownText: equation,
          tex: typeof block.math?.tex === 'string' ? block.math.tex : '',
          tag: typeof block.math?.tag === 'string' ? block.math.tag : '',
          text: equation,
        }
      }
      if (block.type === 'table') {
        const gfm = tableToGfm(block.html)
        return { markdown: true, raw: false, markdownText: gfm, text: gfm, html: typeof block.html === 'string' ? block.html : '' }
      }
      // code 块的 html 是 MinerU 的 code_body,围栏**不保证有**(实测 16.7% 没有):统一过
      // codeSource —— 已围栏的原样返回,带 HTML 外壳的剥壳补围栏;补不出来才退化成段落。
      if (block.type === 'code') {
        const fenced = codeSource(block.html)
        if (fenced !== '') return { markdown: true, raw: false, markdownText: fenced, text: fenced }
        return { markdown: false, raw: false, text: sourceText }
      }
      if (block.type === 'figure') {
        const imagePath = typeof block.imagePath === 'string' ? block.imagePath : ''
        return {
          markdown: false,
          // 图注不成文:下划线会被当成斜体、星号会被当成强调,纯文本画才对。
          raw: true,
          text: sourceText,
          caption: typeof block.caption === 'string' ? block.caption : '',
          imagePath,
          // 图片地址交给资产路由,查询串逐段 encode(相对路径里的空格 / 井号才不会把地址截断)。
          // documentId 由调用方给,不拿块 id 猜。整串放尖括号里:它是嵌进正文的 Markdown
          // 图片目标,免得 URL 里的下划线 / 星号被正文渲染吃掉。
          src: imagePath === '' ? '' : `<${assetImageUrl(documentId, imagePath)}>`,
        }
      }
      return { markdown: true, raw: false, text: sourceText }
    }
    function readerLayout(expanded, width, threshold = 900) {
      if (expanded !== true) return 'single'
      return Number(width) >= threshold ? 'split' : 'single'
    }

    // ---- 阅读位置（D163）：读到哪一段、下次回到哪 ----
    /**
     * 视口上沿之下第一个块 = **正在读的那一段**（浏览器侧唯一的 DOM 读口）。
     *
     * 🔴 **二分，不逐块量**：正文是单列排布，块下沿沿文档顺序单调不减，所以"第一个跨过滚动区
     * 上沿的块"可以二分找出来 —— 400 块 9 次 `getBoundingClientRect`，而不是 400 次。
     * 逐块量过（D163 第一版）：滚动时每个 scroll 事件都量一遍全篇，等于**每帧几百次布局查询**，
     * 用户实测报的卡顿就是它。
     *
     * 返回空串 = 判不出来（空文档、正文被 CSS 收起时整块在视口之外、替身没有 DOM），
     * **不编一个位置**。
     *
     * @param {unknown} container 滚动容器元素
     * @returns {{blockId: string, ratio: number}|null} 判不出来是 null
     */
    function topAnchorOf(container) {
      if (container === null || typeof container !== 'object') return null
      if (typeof container.querySelectorAll !== 'function') return null
      const nodes = container.querySelectorAll('[data-block-id]')
      const count = Number(nodes?.length ?? 0)
      if (!(count > 0)) return null
      const rawTop = typeof container.getBoundingClientRect === 'function'
        ? Number(container.getBoundingClientRect().top)
        : 0
      const top = Number.isFinite(rawTop) ? rawTop : 0
      let low = 0
      let high = count - 1
      let found = -1
      while (low <= high) {
        const mid = (low + high) >> 1
        const node = nodes[mid]
        if (node === null || typeof node?.getBoundingClientRect !== 'function') return null
        const bottom = Number(node.getBoundingClientRect().bottom) - top
        if (!Number.isFinite(bottom)) return null
        // bottom > 0 = 这一块至少有一角还在滚动区里；要的是**最靠前**的那一个。
        if (bottom > 0) { found = mid; high = mid - 1 } else low = mid + 1
      }
      if (found === -1) return null
      const node = nodes[found]
      const id = typeof node?.getAttribute === 'function' ? node.getAttribute('data-block-id') : ''
      if (typeof id !== 'string' || id === '') return null
      const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
      return { blockId: id, ratio: blockOffsetRatioOf(rect, top) }
    }

    /**
     * 一块被滚过去了多少（0–1，纯函数）。
     *
     * rect 是这一块的视口矩形，`edge` 是滚动容器上沿的视口坐标。整块在上沿之下 → 0，
     * 整块在上沿之上 → 1，量不出来 → 0（**不编一个比例**）。
     *
     * @param {{bottom?: number, height?: number}|null} rect 块的视口矩形
     * @param {number} edge 滚动容器上沿的视口坐标
     * @returns {number} 0–1
     */
    function blockOffsetRatioOf(rect, edge) {
      const bottom = Number(rect?.bottom)
      const height = Number(rect?.height)
      const top = Number(edge)
      if (!Number.isFinite(bottom) || !Number.isFinite(height) || !Number.isFinite(top)) return 0
      if (!(height > 0)) return 0
      const scrolled = top - (bottom - height)
      if (!Number.isFinite(scrolled) || scrolled <= 0) return 0
      const ratio = scrolled / height
      return ratio >= 1 ? 1 : ratio
    }

    /**
     * 视口上沿之下第一个块 = **正在读的那一段**（只留块 id 的壳，判据见 topAnchorOf）。
     * @param {unknown} container 滚动容器元素
     * @returns {string} 块 id，空串 = 判不出来
     */
    function topBlockOf(container) {
      const anchor = topAnchorOf(container)
      return anchor === null ? '' : anchor.blockId
    }

    /**
     * 这一块（连同块内比例）该滚到哪：**scrollTop 口径**（纯函数，量不出来返回 null）。
     *
     * 🔴 不用 `scrollIntoView`：它只会把整块对齐到上沿，落点还受 CSS `scroll-margin` 影响；
     * 而这里要的是「块顶 + 块高 × ratio」这种精确落点。用两个视口矩形相减，
     * 与滚动容器自己的 padding、祖先有没有滚动区都无关。
     *
     * @param {unknown} container 滚动容器
     * @param {unknown} node 目标块（或块里的定位元素）
     * @param {unknown} ratio 块内比例 0–1
     * @returns {number|null} 该滚到的 scrollTop；量不出来是 null
     */
    function blockScrollTopOf(container, node, ratio) {
      const box = typeof container?.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null
      const rect = typeof node?.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
      if (box === null || rect === null) return null
      const base = Number(container?.scrollTop)
      const edge = Number(box.top)
      const top = Number(rect.top)
      const height = Number(rect.height)
      if (!Number.isFinite(base) || !Number.isFinite(edge) || !Number.isFinite(top)) return null
      const depth = Number.isFinite(height) && height > 0 ? Math.min(1, Math.max(0, Number(ratio) || 0)) * height : 0
      return base + (top - edge) + depth
    }

    /**
     * 按块 id 找这一块在容器里的节点（找不到是 null）。
     * @param {unknown} container 滚动容器
     * @param {unknown} blockId 块 id
     * @returns {Element|null}
     */
    function blockNodeOf(container, blockId) {
      if (container === null || typeof container !== 'object') return null
      if (typeof container.querySelectorAll !== 'function') return null
      if (typeof blockId !== 'string' || blockId === '') return null
      for (const node of container.querySelectorAll('[data-block-id]')) {
        if (typeof node?.getAttribute === 'function' && node.getAttribute('data-block-id') === blockId) return node
      }
      return null
    }

    /** 联动跟随每帧收敛掉剩余距离的比例（D189）。0.22 ≈ 160ms 走完 95%。 */
    const FOLLOW_ALPHA = 0.22
    /** 跟随落位之后再压住这么久不广播：scroll 事件是异步的，尾巴会晚一两帧才到。 */
    const FOLLOW_SETTLE_MS = 120
    /**
     * 跟随一帧的推进量（纯函数，D189）。
     *
     * 🔴 指数收敛而不是定长补间：锚点会**连续更新**（对面每跨过 1% 就发一次），定长补间每次
     * 都要重排时间轴，看起来一顿一顿；指数收敛天然支持「一边走一边换目标」。
     * 🔴 **永不越过目标**：够近了就直接落到目标上 —— 「定位依然准确」靠的就是这一句，
     * 而不是靠动画跑完再补一次跳。
     *
     * @param {unknown} current 当前位置（px）
     * @param {unknown} target 目标位置（px）
     * @param {unknown} [alpha] 每帧收敛比例，0–1
     * @returns {number} 这一帧该到的位置
     */
    function followStep(current, target, alpha) {
      const from = Number(current)
      const to = Number(target)
      if (!Number.isFinite(from) || !Number.isFinite(to)) return to
      const delta = to - from
      if (Math.abs(delta) <= 0.5) return to
      const rate = Number(alpha) > 0 && Number(alpha) < 1 ? Number(alpha) : FOLLOW_ALPHA
      const next = from + delta * rate
      return Math.abs(to - next) <= 0.5 ? to : next
    }

    /**
     * 阅读游标（纯函数）：量出来的块 id + 正文的渲染行 → `{block, page}`；判不出来返回 null。
     *
     * 🔴 顺序与页码取自**渲染用的那一份行**（readerVisible），不扫 DOM：双语态下一段画成
     * 「原文 + 译文」两行，DOM 那份还要去重，而这一份本来就是渲染的输入。
     *
     * @param {unknown} blockId 量出来的块 id（空串 = 没量到）
     * @param {unknown} rows 正文渲染行（`[{id, page}]`，文档顺序）
     * @returns {{block: string, page: number|null}|null}
     */
    function readingCursorOf(blockId, rows) {
      const list = Array.isArray(rows) ? rows : []
      const id = typeof blockId === 'string' ? blockId : ''
      if (id === '' || list.length === 0) return null
      const row = list.find(item => item?.id === id)
      if (row === undefined) return null
      const page = Number(row.page)
      return { block: id, page: Number.isFinite(page) && page > 0 ? page : null }
    }

    /**
     * 打开一篇时该回到哪里（D163）。
     *
     * 两档，按**存下来的东西**诚实降级：
     *   1. `block` 还在当前块列表里 → 回到那一段，页码与 bbox 一并带上（主栏原页跟着翻、框跟着画）；
     *   2. 只有 ratio（旧格式的进度，它是「第几页 / 共几页」）→ 换算回页码。旧写侧就是
     *      `currentPage / last`，`Math.round(ratio * last)` 正是它的逆运算，所以旧数据也能续读。
     *
     * 🔴 块 id 对不上（重新解析换过一批 id）时**不硬跳**，落到第 2 档按页码回到大概的位置 ——
     * 编一个位置比回到开头更糟。只有连页码都推不出来时才返回 null（回到开头）。
     *
     * @param {unknown} progress 该篇条目里存的 `{ratio, block, at}`（可能为 null）
     * @param {unknown} blocks /reader 下发的块
     * @returns {{blockId: string, page: number|null, bbox: number[]|null}|null}
     */
    function readerResumeOf(progress, blocks) {
      if (progress === null || typeof progress !== 'object') return null
      const list = Array.isArray(blocks) ? blocks : []
      const ratio = Number(progress.ratio)
      const stored = typeof progress.block === 'string' ? progress.block : ''
      if (stored !== '') {
        const row = list.find(block => block?.id === stored)
        if (row !== undefined) {
          return {
            blockId: stored,
            page: typeof row.page === 'number' ? row.page : null,
            bbox: Array.isArray(row.bbox) ? row.bbox.slice() : null,
          }
        }
      }
      if (!Number.isFinite(ratio) || ratio <= 0) return null
      const last = list.reduce((max, block) => (typeof block?.page === 'number' && block.page > max ? block.page : max), 0)
      if (last < 1) return null
      return { blockId: '', page: Math.min(last, Math.max(1, Math.round(ratio * last))), bbox: null }
    }

    /**
     * 落库进度（纯函数）：`{ratio, block}`；判不出来返回 null（**这次不写**）。
     *
     * 🔴 ratio 维持**页码口径**（D118 起这个字段就是这个含义，不改），block 是 D163 新增的阅读游标。
     * 有游标时以**游标所在页**为准（读到哪就是哪，进度才跟着阅读走）；没有游标时退回主栏当前页
     * ——用户只是在翻原页、还没在正文里读。
     * 🔴 一条钝角：不能因为"游标在、当前页也换了"就按当前页写。reading 里的 block 与 ratio 必须
     * 说的是**同一处**，否则存下去的是"比例指第 2 页、段落指第 5 页"这种自相矛盾的记录，
     * 下次打开按段落跳回去、与百分比对不上。
     *
     * @param {{block: string, page: number|null}|null} cursor 正文侧量出的阅读游标
     * @param {unknown} currentPage 正文当前页（没有游标时的兜底）
     * @param {unknown} lastPage 这篇的最后一页
     * @returns {{ratio: number, block: string}|null} null = 这次不写
     */
    function progressOf(cursor, currentPage, lastPage) {
      const last = Number(lastPage)
      if (!Number.isFinite(last) || last <= 0) return null
      const block = typeof cursor?.block === 'string' ? cursor.block : ''
      const cursorPage = Number(cursor?.page)
      const page = Number.isFinite(cursorPage) && cursorPage > 0 ? cursorPage : Number(currentPage)
      if (!Number.isFinite(page) || page <= 0) return null
      return { ratio: Math.min(1, page / last), block }
    }
