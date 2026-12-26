/**
 * Paper_read 工具：按结构读一篇论文，而不是把整份 Markdown 丢给模型。
 *
 * 分工与前两个工具一致 —— 这里只负责 schema、指认与把宿主结果摆成稳定形状；
 * 真正的读盘（块列表 / 译文 / 划线 / 边注 / 原页图）经 `deps.read` 交回宿主侧。
 *
 * 切片（sectionRange / findSection / blockRange / sliceText / clampText）在
 * `slicing.js` —— 那是块模型的能力，宿主与工具都从那里取，工具模块不必持有它。
 */

import { identifyDocument, identityRecordOf } from './tool-identity.js'
import { BIBLIOGRAPHY_SCHEMA, METADATA_SOURCES_SCHEMA } from './paper-metadata.js'
import { toolContract } from './tool-contract.js'
import { validateReadRequest } from './slicing.js'

/** 笔记 / 划线 / 边注一次最多回多少条。 */
export const MAX_ENTRIES = 200

/** 批量章节树：每篇默认多少字符、上限多少。章节树是骨架，不是正文，但 12 篇也不该无上限地塞。 */
export const OUTLINE_DEFAULT_CHARS = 8000
export const OUTLINE_MAX_CHARS = 32000

export const ACTIONS = Object.freeze(['outline', 'section', 'blocks', 'notes', 'translation', 'page', 'meta', 'search', 'audit'])

const ACTION_TEXT = Object.freeze({
  outline: '章节树（带块 id 与页码范围）',
  section: '按章节读正文',
  blocks: '按块 id 或块序号区间读正文',
  notes: '读已有的划线、笔记与边注线程',
  translation: '读译文（逐块中文）',
  page: '把原始页面渲染成图片',
  meta: '看这篇的元数据与解析状态',
  search: '跨篇检索正文（不传 paper；命中带 blockId，可直接接 blocks 与 Paper_annotate）',
  audit: '只读检查空节、重复标题和块 id；不自动修改解析结果',
})

const MARK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    blockId: { type: 'string' },
    quote: { type: 'string' },
    color: { type: 'string' },
    note: { type: 'string' },
    gloss: { type: 'string' },
    anchor: { type: 'string' },
    createdAt: { type: 'string' },
  },
  required: ['blockId'],
}

const THREAD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    blockId: { type: 'string' },
    quote: { type: 'string' },
    question: { type: 'string' },
    answer: { type: 'string' },
    status: { type: 'string' },
    orphan: { type: 'boolean', description: '原段落已不在当前解析结果中；保留此条笔记供核对。' },
    createdAt: { type: 'string' },
  },
  required: ['blockId'],
}

const PAPER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    paper: { type: 'string' },
    documentId: { type: 'string' },
    title: { type: 'string' },
    authors: { type: 'array', items: { type: 'string' } },
    authorsEtal: { type: 'boolean', description: '已知作者名单不完整。' },
    year: { type: 'string' },
    markdownPath: { type: 'string' },
    sourceDir: { type: 'string', description: '这篇论文在用户工作文件夹中的来源目录，可关联配套资料。' },
    sourcePdfPath: { type: 'string', description: '导入时的工作文件夹 PDF；与 documentId 指向同一份论文内容，文件可能已被用户移动。' },
    bibliography: BIBLIOGRAPHY_SCHEMA,
    metadataSources: METADATA_SOURCES_SCHEMA,
    blocks: { type: 'number' },
    tags: { type: 'array', items: { type: 'string' } },
    starred: { type: 'boolean' },
    outline: { type: 'object', additionalProperties: false, properties: {
      version: { type: 'number' }, budget: { type: 'number' }, truncated: { type: 'boolean' }, updatedAt: { type: 'string' },
    } },
  },
  required: ['paper', 'documentId'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: '这次读取是否成功。' },
    action: { type: 'string', description: '执行的是哪个动作。' },
    notice: { type: 'string', description: '一句话说明拿到了什么；省略或截断会写在这里。' },
    paper: PAPER_SCHEMA,
    text: { type: 'string', description: '正文（章节或块区间），超过上限时截断并在 notice 里说明。' },
    blockIds: { type: 'array', items: { type: 'string' }, description: '这次返回覆盖的块 id。' },
    pageFrom: { type: 'number', description: '起始页码。' },
    pageTo: { type: 'number', description: '结束页码。' },
    marks: { type: 'array', items: MARK_SCHEMA, description: '划线/笔记。' },
    threads: { type: 'array', items: THREAD_SCHEMA, description: '边注提问线程。' },
    translation: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { blockId: { type: 'string' }, zh: { type: 'string' } },
        required: ['blockId'],
      },
      description: '逐块译文。',
    },
    hits: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paper: { type: 'string' },
          documentId: { type: 'string' },
          blockId: { type: 'string' },
          paperRank: { type: 'number', description: '这篇论文在本次结果里的相关度排名（1 最相关）；同一篇的条目共享它。' },
          score: { type: 'number', description: '本次查询的段落相关度分数；默认使用 BM25 与块种类权重，不用于跨查询比较。' },
          matched: { type: 'string', description: '部分命中时给出「命中词数/总词数」，例如 2/3。没有这个字段 = 全部查询词都命中（精确）。' },
          snippet: { type: 'string' },
          section: { type: 'object', additionalProperties: false, properties: { blockId: { type: 'string' }, title: { type: 'string' } } },
        },
        required: ['paper', 'documentId', 'blockId'],
      },
      description: 'search 动作的命中段落，按相关度排序；blockId 可直接用于 blocks 与 Paper_annotate。',
    },
    failures: { type: 'array', items: { type: 'string' }, description: 'search 里没指认到的论文或未参与检索的篇目。' },
    path: { type: 'string', description: 'page 动作落盘的图片路径。' },
    url: { type: 'string', description: '原页图的访问地址。' },
    image: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attachmentId: { type: 'string' },
        mediaType: { type: 'string' },
        bytes: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
      description: '当前模型收图时，原页会作为图片块一并返回（这里是对它的引用）。',
    },
    outlines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paper: { type: 'string' },
          documentId: { type: 'string' },
          text: { type: 'string', description: '章节树文本；这篇没有目录时是空串。' },
          sections: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
            blockId: { type: 'string' }, title: { type: 'string' }, chars: { type: 'number' }, path: { type: 'string' },
          } } },
          truncated: { type: 'boolean' },
          offset: { type: 'number' }, nextOffset: { type: 'number' }, totalChars: { type: 'number' },
        },
        required: ['paper', 'documentId'],
      },
      description: 'outline 批量（papers）时每篇的章节树；单篇仍走 text。',
    },
    truncated: { type: 'boolean', description: '正文是否被上限截断；search 时表示这一页之后还有命中。' },
    total: { type: 'number', description: 'search 动作：这次查询在范围内一共命中多少处（不受分页影响）。' },
    offset: { type: 'number', description: '本页起始偏移；正文与目录按字符计，搜索、笔记和译文按条目计。' },
    nextOffset: { type: 'number', description: '保留相同参数，用此 offset 继续读取。' },
    totalChars: { type: 'number' },
    readPages: { type: 'array', items: { type: 'number' }, description: '可用 action="page" 继续核对的原页，paper 保持不变。' },
    staleTranslationCount: { type: 'number', description: '所选范围内已确认与当前原文不符、未作为当前译文返回的块数。' },
    sections: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      blockId: { type: 'string' }, title: { type: 'string' }, chars: { type: 'number' }, path: { type: 'string' },
    } } },
    issues: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      code: { type: 'string' }, blockId: { type: 'string' }, title: { type: 'string' },
      // `DISPLACED_BLOCKS` 用：数组顺序在本节区间里、阅读顺序上却属于别的节的块 id。
      // 只报 id 不报正文 —— 体检结果要能被直接转成 `blocks` / `Paper_annotate` 的地址。
      blocks: { type: 'array', items: { type: 'string' } },
    } } },
    candidates: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      blockId: { type: 'string' }, title: { type: 'string' }, ordinal: { type: 'number' },
    } } },
    // 空节时给出「正文可能在哪」的证据：块 id + 它现在归属的节标题 + 重合的实词。
    evidence: { type: 'object', additionalProperties: false, properties: {
      blockId: { type: 'string' }, sectionTitle: { type: 'string' }, words: { type: 'array', items: { type: 'string' } },
    } },
    engine: {
      type: 'string',
      description: 'search 动作：这次由谁回答 —— index（倒排索引，快）或 scan（扫描回退，慢但永远是对的）。',
    },
  },
  required: ['ok', 'action', 'notice'],
}

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

function messageOf(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = textOf(error)
  return text === '' ? '未知错误' : text
}

/** 批量章节树的每篇字符上限：非法值回默认，超过上限就压到上限。 */
function clampOutlineChars(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return OUTLINE_DEFAULT_CHARS
  return Math.min(Math.floor(value), OUTLINE_MAX_CHARS)
}

function definedFields(source) {
  const result = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

function entryPage(rows, args) {
  const offset = args?.offset ?? 0
  const limit = args?.limit ?? MAX_ENTRIES
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('offset 必须是非负整数，limit 必须是正整数。')
  const items = rows.slice(offset, offset + Math.min(limit, MAX_ENTRIES))
  const next = offset + items.length
  return { items, total: rows.length, offset, ...(next < rows.length ? { nextOffset: next, truncated: true } : {}) }
}


export function createReadTool(deps = {}) {
  async function papers(references) {
    if (typeof deps.papersFor === 'function') return deps.papersFor(references)
    if (typeof deps.papers !== 'function') return []
    const list = await deps.papers()
    return Array.isArray(list) ? list : []
  }

  async function resolve(reference) {
    const list = await papers([reference])
    const hit = identifyDocument(list.map(identityRecordOf).filter(record => record !== null), reference)
    return { list, hit }
  }

  /**
   * search 的范围指认：点名的论文指认成 id；collection 交给宿主按名字解析（这里没有库）；
   * 两边都没有就是全库。
   */
  async function searchScope(args) {
    const references = [
      ...(Array.isArray(args?.papers) ? args.papers : []),
      textOf(args?.paper),
    ].filter(value => typeof value === 'string' && value.trim() !== '')
    if (references.length === 0) return { documentIds: [], failures: [] }
    const records = (await papers(references)).map(identityRecordOf).filter(record => record !== null)
    const documentIds = []
    const failures = []
    for (const value of references) {
      const hit = identifyDocument(records, value)
      if (hit.document === undefined) failures.push(hit.error)
      else documentIds.push(hit.document.id)
    }
    return { documentIds: [...new Set(documentIds)], failures }
  }

  const fail = (action, notice, code) => definedFields({ ok: false, action, notice, code })

  return toolContract({
    name: 'Paper_read',
    description: [
      '按结构读一篇论文：章节树、某一节的正文、块区间、已有划线笔记与边注、译文、原始页面图。',
      'action=outline 可传 papers 一次要几篇的骨架（写「这一类整体理解」时省掉逐篇往返）。',
      'paper 接受 64 位 id、PDF 文件名（可省 .pdf）、Markdown 路径或标题片段。',
      'action=search 例外：不传 paper，跨篇检索正文（范围取 paper/papers、collection，或省略即全库），命中带 blockId。',
      '检索结果按相关度排（不是文档顺序），跨篇时前几条分散在不同的论文上；"词组" 用引号括起来。',
      '只读，不改任何东西；正文超过 32 KB 会截断并说明。读完可以用 Paper_annotate 把结论写回对应段落。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTIONS],
          description: ACTIONS.map(name => name + '（' + ACTION_TEXT[name] + '）').join('；'),
        },
        paper: { type: 'string', description: '读哪一篇：id、PDF 文件名、Markdown 路径或标题片段。' },
        section: { type: 'string', description: 'section / translation 用：章节标题、#序号，或该节的块 id（可直接抄 [b:id]）。同名章节请用 candidates 中的 blockId；省略则取整篇。' },
        from: { type: 'number', description: 'blocks 用：起始块序号（1 起，含）。' },
        to: { type: 'number', description: 'blocks 用：结束块序号（含）。' },
        blockId: { type: 'string', description: 'blocks 用：稳定块 id，支持裸 id、b: 前缀、[b:id] 或完整 <!-- b:id --> 标记，均可带反引号；默认读一个块。' },
        span: { type: 'number', description: 'blocks + blockId 用：连续读取的块数。' },
        fromBlock: { type: 'string', description: 'blocks 用：起始块 id（含）。' },
        toBlock: { type: 'string', description: 'blocks 用：结束块 id（含）。' },
        scope: { type: 'string', enum: ['self', 'with-children'], description: 'section / translation：默认 with-children；self 只读当前标题直接所属的正文。' },
        order: { type: 'string', enum: ['score', 'paper'], description: 'search：默认 score 按段落分数排；paper 按论文相关度分组，每篇内部按分数排。' },
        page: { type: 'number', description: 'page 用：页码（1 起）。' },
        width: { type: 'number', description: 'page 用：渲染宽度（像素，默认 1200，上限 4096）。' },
        status: { type: 'string', enum: ['unread', 'reading', 'read'], description: 'search 用：只在某个阅读状态的论文里搜 —— 「还没读的论文里哪些提到 X」用它答，决定下一篇读什么。' },
        trashed: { type: 'boolean', description: 'search 用：true = 只在回收站里搜。给了 status 或 tags 时默认排除回收站。' },
        query: { type: 'string', description: 'search 用：关键词；自动处理标点、英文问句常词与常见词形（如 forget / forgetting、temporal / temporality）。默认同一段里全部命中；零命中时只返回覆盖多数关键词的部分命中。"..." 内是必须出现的连续片段，也可用于代码或公式（如 "std::vector<int>"），保留未配对的尖括号与运算符。成对的排版标记会折叠；要按字面搜成对 HTML/XML，在双引号内用反引号包住片段（如 "`<b>retrieval</b>`"）。含数字的连字符或点号术语（如 GPT-4、0.05）按连续写法匹配，数字或版本标识不能在降级时省略。中文按子串；不自动推断同义词或跨语言含义，零命中后可换关键词或读 outline / section。' },
        collection: { type: 'string', description: 'search 用：只在某个集合里搜（短名或「父 / 子」全路径，含子集合）。' },
        tags: { type: 'array', items: { type: 'string' }, description: 'search 用：只在这些标签的论文里搜（多个标签是「同时都有」）；list 的 tag 是单选，这里是多选。' },
        papers: { type: 'array', items: { type: 'string' }, description: '多篇：search 用它限定检索范围；outline 用它一次要几篇的章节树（写法同 paper）。' },
        limit: { type: 'number', description: 'search：每页默认 20，上限 50；notes / translation：默认与上限均为 200。' },
        offset: { type: 'number', description: '从 0 起：section / blocks / outline 按字符偏移（多篇 outline 只读首页，须用单篇 paper 续读）；search / notes / translation 按条目偏移。截断后保留原参数、用返回的 nextOffset 继续。' },
        snippetChars: { type: 'number', description: 'search 用：每段片段多少字符，默认 90，上限 2000。要整段就调大。' },
        maxChars: { type: 'number', description: 'outline 批量时每篇章节树最多多少字符，默认 ' + OUTLINE_DEFAULT_CHARS + '，上限 ' + OUTLINE_MAX_CHARS + '。' },
        chars: { type: 'boolean', description: 'outline 默认返回 sections 章节列表；true 额外附每节字符数（含子节）。' },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      // 图片块与文本块并排：模型收图时能直接看页面，不收图时这里只出文本，
      // 由 path 给出落盘位置（两种情形同一份返回值，不靠调用方挑分支）。
      render: (_args, value) => value.image === undefined
        ? [{ type: 'text', text: value.notice }]
        : [{ type: 'text', text: value.notice }, { type: 'image', attachment: value.image }],
    },

    async execute(args, exec) {
      const action = textOf(args?.action).trim()
      if (!ACTIONS.includes(action)) return fail(action, '不认识的 action。可用的是：' + ACTIONS.join('、') + '。')
      const invalid = validateReadRequest({ ...args, action })
      if (invalid) return fail(action, invalid.notice, invalid.code)

      // search 是唯一不指认"一篇"的动作：它问的是「哪些篇里有这段话」，所以先于 paper 校验。
      if (action === 'search') {
        const query = textOf(args?.query).trim()
        if (query === '') return fail(action, 'search 需要 query：要搜的词；多个词之间是「同一段里都出现」。')
        if (typeof deps.search !== 'function') return fail(action, '这个宿主没有提供跨篇检索能力。')
        const scope = await searchScope(args)
        if (scope.documentIds.length === 0 && scope.failures.length > 0) return fail(action, scope.failures[0])
        let result
        try {
          result = await deps.search({
            query,
            documentIds: scope.documentIds,
            collection: textOf(args?.collection),
            // 阅读状态与标签与「范围」正交：范围决定候选池，这两个再筛一层。
            status: textOf(args?.status),
            tags: Array.isArray(args?.tags) ? args.tags : undefined,
            trashed: typeof args?.trashed === 'boolean' ? args.trashed : undefined,
            limit: args?.limit,
            offset: args?.offset,
            snippetChars: args?.snippetChars,
            order: args?.order,
          })
        } catch (error) {
          return fail(action, '检索失败：' + messageOf(error))
        }
        const rows = (Array.isArray(result?.hits) ? result.hits : []).map(hit => definedFields({
          paper: textOf(hit?.paper),
          documentId: textOf(hit?.documentId),
          blockId: textOf(hit?.blockId),
          paperRank: Number.isFinite(hit?.paperRank) ? hit.paperRank : undefined,
          score: Number.isFinite(hit?.score) ? hit.score : undefined,
          matched: textOf(hit?.matched) || undefined,
          snippet: textOf(hit?.snippet) || undefined,
          section: hit?.section,
        })).filter(row => row.paper !== '' && row.documentId !== '' && row.blockId !== '')
        const failures = [
          ...scope.failures,
          ...(Array.isArray(result?.failures) ? result.failures.map(String) : []),
        ]
        return definedFields({
          ok: result?.ok !== false,
          action,
          notice: textOf(result?.notice) || (rows.length === 0 ? '没有命中。' : '命中 ' + rows.length + ' 段。'),
          hits: rows.length > 0 ? rows : undefined,
          failures: failures.length > 0 ? failures : undefined,
          total: Number.isFinite(result?.matched) ? result.matched : undefined,
          offset: Number.isFinite(result?.offset) ? result.offset : undefined,
          nextOffset: Number.isFinite(result?.nextOffset) ? result.nextOffset : undefined,
          engine: textOf(result?.engine) || undefined,
          code: result?.code,
          truncated: result?.truncated === true ? true : undefined,
        })
      }

      // outline 支持一次要几篇：写「这一类整体理解」要扫一整个集合的骨架，
      // 逐篇调用等于把 N 次往返摊在模型身上。批量分支先于单篇校验。
      if (action === 'outline') {
        const references = [
          ...(Array.isArray(args?.papers) ? args.papers : []),
          textOf(args?.paper),
        ].filter(value => typeof value === 'string' && value.trim() !== '')
        if (references.length === 0) return fail(action, '需要 paper 或 papers：id、PDF 文件名、Markdown 路径或标题片段都行。')
        const continuation = args?.offset ?? 0
        const singleReference = textOf(args?.paper).trim() !== '' && (!Array.isArray(args?.papers) || args.papers.length === 0)
        if (continuation !== 0 && !singleReference) return fail(action, '批量目录只读首页，每篇游标彼此独立；请用单篇 paper 与该篇的 nextOffset 续读，不要把一篇的游标用于整个批次。', 'INVALID_OFFSET')
        if (typeof deps.read !== 'function') return fail(action, '这个宿主没有提供阅读能力。')
        const list = await papers(references)
        // 同一份 identityRecordOf：这里是**第四**处手拼记录，漏掉它的后果是
        // 「meta 认文件夹名、outline 不认」—— 同一个工具里两条动作互相矛盾。
        const records = list.map(identityRecordOf).filter(record => record !== null)
        const wanted = []
        const failures = []
        for (const value of references) {
          const hit = identifyDocument(records, value)
          if (hit.document === undefined) failures.push(hit.error)
          else if (!wanted.includes(hit.document.id)) wanted.push(hit.document.id)
        }
        if (failures.length > 0) return { ...fail(action, failures[0] ?? '没有找到要读的论文。', 'PAPER_NOT_FOUND'), failures }
        if (wanted.length === 0) return fail(action, '没有找到要读的论文。', 'PAPER_NOT_FOUND')

        const maxChars = clampOutlineChars(args?.maxChars)
        const offset = args?.offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) return fail(action, 'offset 必须是从 0 起的整数。', 'INVALID_OFFSET')
        const rows = []
        let failureCode
        for (const documentId of wanted) {
          const record = list.find(entry => (entry.id ?? entry.documentId) === documentId)
          const name = textOf(record?.pdfName) || documentId
          let outcome
          try {
            outcome = await deps.read({ action: 'outline', documentId, chars: args?.chars === true, sessionId: exec?.agent?.session?.id })
          } catch (error) {
            // 一篇读不出来不该让整批失败：与 search 同一条口径。
            failures.push(name + '：' + messageOf(error))
            continue
          }
          if (outcome?.ok === false) { failureCode = outcome.code; failures.push(name + '：' + (textOf(outcome.notice) || '读不出章节树')); continue }
          const full = textOf(outcome?.text)
          // 按字符截断（不是字节）：章节树是给人/模型看的骨架，字符边界才是它自己的单位。
          if (offset > full.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(full[offset] ?? '') && /[\uD800-\uDBFF]/.test(full[offset - 1]))) {
            failureCode = 'INVALID_OFFSET'
            failures.push(name + '：offset 无效，请使用上次的 nextOffset。')
            continue
          }
          let stop = offset
          let count = 0
          for (const char of full.slice(offset)) {
            if (count++ >= maxChars) break
            stop += char.length
          }
          const text = full.slice(offset, stop)
          const end = offset + text.length
          rows.push(definedFields({
            paper: name,
            documentId,
            text,
            offset, totalChars: full.length,
            truncated: end < full.length || outcome?.truncated === true ? true : undefined,
            nextOffset: end < full.length ? end : undefined,
            ...(Array.isArray(outcome?.sections) ? { sections: outcome.sections.filter(section => {
              const at = full.indexOf('[b:' + section.blockId + ' ..')
              return at >= offset && at < end
            }) } : {}),
          }))
        }

        // 单篇仍然走原来的 text 与原来的回执：只问一篇时不该让调用方去翻数组，
        // 也不该让「这篇还没有章节树」这条既有提示变样。
        if (rows.length === 1 && failures.length === 0) {
          const only = rows[0]
          const single = list.find(entry => (entry.id ?? entry.documentId) === only.documentId)
          return definedFields({
            ok: true,
            action,
            paper: definedFields({
              paper: textOf(single?.pdfName) || only.documentId,
              documentId: only.documentId,
              title: textOf(single?.title) || undefined,
              authors: Array.isArray(single?.authors) && single.authors.length > 0 ? single.authors.map(String) : undefined,
              year: textOf(single?.year) || undefined,
              markdownPath: textOf(single?.markdownPath) || undefined,
              sourceDir: textOf(single?.sourceDir) || undefined,
              sourcePdfPath: textOf(single?.sourcePdfPath) || undefined,
            }),
            notice: only.nextOffset !== undefined ? '章节树本页如下；使用 offset=' + only.nextOffset + ' 继续。' : (only.text ?? '') === ''
              ? '这篇还没有章节树（可能在解析中或没有 content.json）。'
              : '章节树如下；块 id 可直接用于 section 与 Paper_annotate。',
            text: only.text,
            truncated: only.truncated,
            offset: only.offset, totalChars: only.totalChars, nextOffset: only.nextOffset,
            sections: only.sections,
          })
        }
        if (rows.length === 0) return definedFields({ ok: false, action, code: failureCode, notice: failures[0] ?? '没有读到任何章节树。', failures })
        const empty = rows.filter(row => (row.text ?? '') === '').length
        return definedFields({
          ok: failures.length === 0,
          action,
          notice: rows.length + ' 篇的章节树'
            + (empty > 0 ? '（' + empty + ' 篇没有目录）' : '')
            + (failures.length > 0 ? '，' + failures.length + ' 篇失败' : '') + '。',
          outlines: rows,
          failures: failures.length > 0 ? failures : undefined,
        })
      }

      const reference = textOf(args?.paper).trim()
      if (reference === '') return fail(action, '需要 paper：id、PDF 文件名、Markdown 路径或标题片段都行。')

      // 指认只管交给 identifyDocument：它已经把 id / 篇名 / 主名 / 路径 / 标题全部试过，
      // 这里再按路径兜一层是同一件事的第二种写法（且永远走不到）。
      const { list, hit } = await resolve(reference)
      if (hit.document === undefined) return fail(action, hit.error, hit.code)
      const documentId = hit.document.id
      const record = list.find(entry => (entry.id ?? entry.documentId) === documentId)
      const paper = definedFields({
        paper: textOf(record?.pdfName) || documentId,
        documentId,
        title: textOf(record?.title) || undefined,
        authors: Array.isArray(record?.authors) && record.authors.length > 0 ? record.authors.map(String) : undefined,
        year: textOf(record?.year) || undefined,
        markdownPath: textOf(record?.markdownPath) || undefined,
        // 用户工作区里那篇论文的文件夹：配套的 Source/ 与 Thought.md 都按它定位。
        sourceDir: textOf(record?.sourceDir) || undefined,
        sourcePdfPath: textOf(record?.sourcePdfPath) || undefined,
      })

      if (action === 'meta') {
        const result = typeof deps.read === 'function' ? await deps.read({ action, documentId }) : {}
        if (result?.ok === false) return fail(action, result.notice, result.code)
        return definedFields({ ok: true, action, notice: '论文信息如下。', paper: { ...paper, ...result?.metadata } })
      }

      if (typeof deps.read !== 'function') return fail(action, '这个宿主没有提供阅读能力。')
      let outcome
      try {
        outcome = await deps.read({
          action,
          documentId,
          sessionId: exec?.agent?.session?.id,
          // 原页图要不要以图片块返回，取决于**这次调用**的模型路由，所以 agent 得透下去。
          agent: exec?.agent,
          section: args?.section === undefined ? undefined : textOf(args.section),
          offset: args?.offset,
          scope: args?.scope,
          blockId: args?.blockId,
          span: args?.span,
          fromBlock: args?.fromBlock,
          toBlock: args?.toBlock,
          from: args?.from,
          to: args?.to,
          page: args?.page,
          width: args?.width,
        })
      } catch (error) {
        return fail(action, '读取失败：' + messageOf(error))
      }
      if (outcome === null || typeof outcome !== 'object') return fail(action, '读取没有返回结果。')
      if (outcome.ok === false) return definedFields({ ok: false, action, code: outcome.code, notice: textOf(outcome.notice) || '读取失败。',
        candidates: outcome.candidates, readPages: outcome.readPages, pageFrom: outcome.pageFrom, pageTo: outcome.pageTo,
        // 空节的「正文可能在上一节」证据：机器可读地给出块 id 与那一节的标题，
        // 调用方不必去解析 notice 里的中文句子。
        evidence: outcome.evidence,
      })

      const base = { ok: true, action, paper: outcome.paper ?? paper }

      if (action === 'audit') {
        const page = entryPage(outcome.issues ?? [], args)
        return definedFields({ ...base, notice: textOf(outcome.notice) || '只读体检完成；重复标题可能是合法结构，请按块 id 区分。', issues: page.items,
          total: page.total, offset: page.offset, nextOffset: page.nextOffset, truncated: page.truncated })
      }

      if (action === 'section' || action === 'blocks') {
        const text = textOf(outcome.text)
        return definedFields({
          ...base,
          notice: text === ''
            ? (textOf(outcome.notice) || '这一段没有正文。')
            : (textOf(outcome.notice) || '正文如下。') + (outcome.truncated === true ? '这一段较长，已截断；保留原参数，使用 offset=' + outcome.nextOffset + ' 继续读取。' : ''),
          text,
          blockIds: Array.isArray(outcome.blockIds) ? outcome.blockIds : undefined,
          pageFrom: Number.isFinite(outcome.pageFrom) ? outcome.pageFrom : undefined,
          pageTo: Number.isFinite(outcome.pageTo) ? outcome.pageTo : undefined,
          truncated: outcome.truncated === true ? true : undefined,
          offset: outcome.offset,
          nextOffset: outcome.nextOffset,
          totalChars: outcome.totalChars,
          readPages: outcome.readPages,
        })
      }

      if (action === 'notes') {
        const all = [
          ...(Array.isArray(outcome.marks) ? outcome.marks : []).map(mark => ({ mark })),
          ...(Array.isArray(outcome.threads) ? outcome.threads : []).map(thread => ({ thread })),
        ]
        const page = entryPage(all, args)
        const marks = page.items.filter(row => row.mark).map(row => row.mark).map(mark => definedFields({
          blockId: textOf(mark?.blockId),
          quote: textOf(mark?.quote) || undefined,
          color: textOf(mark?.color) || undefined,
          note: textOf(mark?.note) || undefined,
          gloss: textOf(mark?.gloss) || undefined,
          anchor: textOf(mark?.anchor) || undefined,
          createdAt: textOf(mark?.createdAt) || undefined,
        }))
        const threads = page.items.filter(row => row.thread).map(row => row.thread).map(thread => definedFields({
          id: textOf(thread?.id) || undefined,
          blockId: textOf(thread?.blockId),
          quote: textOf(thread?.quote) || undefined,
          question: textOf(thread?.question) || undefined,
          answer: textOf(thread?.answer) || undefined,
          status: textOf(thread?.status) || undefined,
          orphan: thread?.orphan === true ? true : undefined,
          createdAt: textOf(thread?.createdAt) || undefined,
        }))
        return definedFields({
          ...base,
          notice: page.total === 0 ? '这篇还没有划线、笔记或边注。'
            : page.items.length === 0 ? 'offset 已越过全部 ' + page.total + ' 条笔记；用 offset=0 从头读。'
              : '划线 ' + marks.length + ' 条、边注 ' + threads.length + ' 条。' + (page.nextOffset === undefined ? '' : '用 offset=' + page.nextOffset + ' 继续。'),
          marks: marks.length > 0 ? marks : undefined,
          threads: threads.length > 0 ? threads : undefined,
          total: page.total, offset: page.offset, nextOffset: page.nextOffset, truncated: page.truncated,
        })
      }

      if (action === 'translation') {
        const all = (Array.isArray(outcome.translation) ? outcome.translation : [])
          .filter(row => textOf(row?.zh) !== '')
          .map(row => ({ blockId: textOf(row.blockId), zh: textOf(row.zh) }))
        const page = entryPage(all, args)
        const rows = page.items
        return definedFields({
          ...base,
          notice: (outcome.notice ? textOf(outcome.notice) + ' ' : '') + (page.total === 0
            ? (outcome.staleTranslationCount > 0 ? '当前范围没有可用译文。' : '这一段还没有译文（可能没翻译，或翻译进行中）。')
            : rows.length === 0 ? 'offset 已越过全部 ' + page.total + ' 块译文；用 offset=0 从头读。'
              : '译文 ' + rows.length + ' 块。' + (page.nextOffset === undefined ? '' : '用 offset=' + page.nextOffset + ' 继续。')),
          translation: rows.length > 0 ? rows : undefined,
          staleTranslationCount: outcome.staleTranslationCount,
          total: page.total, offset: page.offset, nextOffset: page.nextOffset, truncated: page.truncated,
        })
      }

      // page
      const path = textOf(outcome.path)
      const source = outcome.image ?? {}
      const image = textOf(source.attachmentId) === '' ? undefined : {
        attachmentId: textOf(source.attachmentId),
        mediaType: textOf(source.mediaType),
        bytes: Number.isFinite(source.bytes) ? source.bytes : 0,
        width: Number.isFinite(source.width) ? source.width : 0,
        height: Number.isFinite(source.height) ? source.height : 0,
      }
      return definedFields({
        ...base,
        ok: path !== '' || image !== undefined,
        notice: image !== undefined
          ? '原页图片就在上面。'
          : path === ''
            ? (textOf(outcome.notice) || '这篇文章渲染不出页面图。')
            : '原页已渲染到 ' + path + '；当前模型不收图片，可按路径自行查看。',
        path: path === '' ? undefined : path,
        image,
      })
    },
  })
}
