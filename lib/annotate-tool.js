/**
 * Paper_annotate 工具：把 agent 的回答或笔记写回论文的某一段旁边。
 *
 * 🔴 **这是 D11「agent 回答 → 工具写回页边」的落地件。** P5 做完了提问投递与存储层，
 * 却从来没有注册过这个工具 —— 于是「提问 → 得到回答 → 回答贴回段落旁」这条链是断的，
 * 界面只能让用户手打。本模块补上那一环。
 *
 * 与 pdf-analysis-tool.js 同一分工：**不 import 任何同目录协作者**（discussion / portable /
 * reader-store），全部经 deps 注入。宿主 register() 消费的就是这里返回的对象字面量。
 *
 * 🔴 指认改成 `paper` 而不是 `documentId`：注入上下文里**没有** id（只有 pdf-name 与
 * markdown-path），旧描述写着「从注入的论文上下文里取」其实取不到。现在四种写法都认，
 * 由 deps.findPaper 折成唯一一篇 —— 与 Paper_library / Paper_read 同一口径。
 */

import { toolContract } from './tool-contract.js'

/** 整篇级的锚点。 */
export const HEAD_ANCHOR = 'head'

/** 单条内容的字节上限。超了**拒绝**而不是截断 —— 半截回答比一句「太长了」更坏。 */
export const MAX_ANNOTATION_BYTES = 16 * 1024

/** 一次最多写回几段。再多就该先合并成一条，而不是让面板被同一篇的旁注刷屏。 */
export const MAX_TARGETS = 20

/** 支持的 kind。answer 是 AI 对某段提问的回答，note 是 AI 主动留的旁注。 */
export const ANNOTATION_KINDS = Object.freeze(['answer', 'note'])

const TOOL_DESCRIPTION = [
  '把一条回答或笔记写回论文的某一段旁边，读者会在正文边注里看到它。',
  'paper 接受 64 位 id、PDF 文件名（可省 .pdf）、Markdown 路径或标题片段；',
  'blockId 取自章节树或正文里的 <!-- b:xxx --> 标记，针对整篇的结论用 blockId="head"。',
  '一条用 blockId + text；要给多段各写一条就用 targets。kind 默认 note。',
].join('\n')

const TARGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    blockId: { type: 'string', description: '挂到哪一段；写法同外层 blockId，省略表示整篇（head）。' },
    text: { type: 'string', description: '要写回的内容。' },
    kind: { type: 'string', enum: [...ANNOTATION_KINDS], description: '默认沿用外层的 kind。' },
    question: { type: 'string', description: 'kind=answer 时可选：它回答的是哪个问题。' },
    quote: { type: 'string', description: '可选：这段话针对的原话。' },
  },
  required: ['text'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: '是否写回成功。' },
    notice: { type: 'string', description: '一句话说明这次调用发生了什么。' },
    documentId: { type: 'string', description: '写回的目标论文。' },
    sourceDir: { type: 'string', description: '这篇论文在工作区的文件夹（没有就省略）。' },
    deletedId: { type: 'string' },
    blockId: { type: 'string', description: '写回的段落锚点（多段时是第一段）。' },
    kind: { type: 'string', enum: ['answer', 'note'], description: '写回的类别（多段时是第一段）。' },
    written: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          added: { type: 'boolean' },
          blockId: { type: 'string' },
          kind: { type: 'string', enum: ['answer', 'note'] },
        },
        required: ['blockId', 'kind'],
      },
      description: '实际写回的每一段。',
    },
  },
  required: ['ok', 'notice', 'documentId', 'blockId', 'kind'],
}

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 字节数按 UTF-8 算 —— 上限是给存储与界面看的，不是给字符数看的。 */
function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function messageOf(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = textOf(error)
  return text === '' ? '未知错误' : text
}

/** 缺省归一化：只去首尾空白（不认识的写法原样留着，让下游按「找不到」处理）。 */
function trimId(value) {
  return textOf(value).trim()
}

/** 目录里的 `#序号` 写法：它指**第几节**，不是块 id，要折成那一节的块 id。 */
const SECTION_ORDINAL = /^#(\d+)$/

/**
 * 把参数折成要写的若干段。**全部校验先做完**：多段写回是一次落盘，
 * 中途发现某段超长时前面的段已经在内存里改过了，不如一条都不写。
 *
 * @param {object} args 工具参数
 * @param {(value: unknown) => string} [normalizeBlockId] 块 id 归一化（宿主注入 slicing 的那一份）
 * @returns {{items: object[]} | {error: string}} 校验后的写入计划
 */
export function planTargets(args, normalizeBlockId = trimId) {
  const outerKind = textOf(args?.kind).trim() || 'note'
  if (!ANNOTATION_KINDS.includes(outerKind)) return { error: 'kind 只能是 answer 或 note。' }
  const raw = Array.isArray(args?.targets) ? args.targets : []
  if (args?.targets !== undefined && raw.length === 0) return { error: 'targets 必须是非空数组；单条写回请省略 targets。' }
  const items = []
  if (raw.length > 0) {
    if (raw.length > MAX_TARGETS) return { error: '一次最多写 ' + MAX_TARGETS + ' 段；再多请先合并。' }
    for (const [index, entry] of raw.entries()) {
      // 🔴 targets 的子 schema 在宿主的输入侧**从未被执行**（宿主只对输出做递归校验），
      // 所以拼错的键会被静默忽略：写 targets:[{blockID:'p1-p3', text:'…'}] 时 blockId 取不到，
      // 落到 HEAD_ANCHOR —— 回执说成功，内容挂到了整篇上，用户找不到它写在哪。
      // 这里按 TARGET_SCHEMA 的 additionalProperties:false 自己判一遍，并给出准确的可选键名。
      const unknownKeys = Object.keys(entry ?? {}).filter(key => !(key in TARGET_SCHEMA.properties))
      if (unknownKeys.length > 0) {
        return { error: '第 ' + (index + 1) + ' 段不支持 ' + unknownKeys.join(' / ') + '；可用键：' + Object.keys(TARGET_SCHEMA.properties).join(' / ') + '。' }
      }
      const text = textOf(entry?.text)
      const kind = textOf(entry?.kind).trim() || outerKind
      if (!ANNOTATION_KINDS.includes(kind)) return { error: '第 ' + (index + 1) + ' 段的 kind 只能是 answer 或 note。' }
      if (text.trim() === '') return { error: '第 ' + (index + 1) + ' 段的 text 不能为空。' }
      if (byteLength(text) > MAX_ANNOTATION_BYTES) {
        return { error: '第 ' + (index + 1) + ' 段太长了（' + byteLength(text) + ' 字节，上限 ' + MAX_ANNOTATION_BYTES + '）。请拆成几条。' }
      }
      // `quote` 与 `question` 也进 sidecar，同样要限长：它们原来完全不过闸，
      // 实测两个 400 KiB 的字段能原样落盘（单条 payload 819 KB），而 `text` 超 1 字节就被拒。
      // 这两个字段的语义是「被引用的那一句」与「提问」，超出单段上限的多半不是这两件事。
      const tooLong = [
        ['quote', textOf(entry?.quote)],
        ['question', textOf(entry?.question)],
      ].find(([, value]) => byteLength(value) > MAX_ANNOTATION_BYTES)
      if (tooLong !== undefined) {
        return { error: '第 ' + (index + 1) + ' 段的 ' + tooLong[0] + ' 太长了（' + byteLength(tooLong[1]) + ' 字节，上限 ' + MAX_ANNOTATION_BYTES + '）。' }
      }
      items.push({
        blockId: normalizeBlockId(entry?.blockId) || HEAD_ANCHOR,
        text,
        kind,
        question: textOf(entry?.question),
        quote: textOf(entry?.quote),
      })
    }
    return { items }
  }

  const text = textOf(args?.text)
  if (text.trim() === '') return { items: [] }
  if (byteLength(text) > MAX_ANNOTATION_BYTES) {
    return { error: 'text 太长了（' + byteLength(text) + ' 字节，上限 ' + MAX_ANNOTATION_BYTES + '）。请分成几条写回。' }
  }
  // 单条写回这条路径同样要挡（理由见 targets 那支）。
  for (const [field, value] of [['quote', textOf(args?.quote)], ['question', textOf(args?.question)]]) {
    if (byteLength(value) > MAX_ANNOTATION_BYTES) {
      return { error: field + ' 太长了（' + byteLength(value) + ' 字节，上限 ' + MAX_ANNOTATION_BYTES + '）。' }
    }
  }
  return {
    items: [{
      blockId: normalizeBlockId(args?.blockId) || HEAD_ANCHOR,
      text,
      kind: outerKind,
      question: textOf(args?.question),
      quote: textOf(args?.quote),
    }],
  }
}

/**
 * 构造 Paper_annotate。
 *
 * @param {object} deps
 * @param {(paper: string) => Promise<{documentId: string, document: object} | {error: string}>} deps.findPaper 把模型给的写法折成唯一一篇
 * @param {(document: object) => string} [deps.pathOf] 文件模式：边注路径（空串 = 不可写）。
 * @param {(document: object) => object} [deps.targetOf] 事务模式：校验锚点时的快照，提交时检查版本。
 * @param {(target: string|object) => Promise<object|null>} deps.readPayload 读边注
 * @param {(target: string|object, payload: object) => Promise<void>} deps.writePayload 写边注
 * @param {(payload: object, input: object) => {payload: object, added: boolean, thread: object}} deps.appendThread
 * @param {(payload: object, input: object) => {payload: object, found: boolean, thread: object|null}} deps.answerThread
 * @param {(documentId: string, operation: (fresh?: object) => Promise<object>) => Promise<object>} [deps.serialize]
 *   在这篇论文的**文档写锁**里跑一次读改写。fresh 是锁内重新取的文档记录（拿不到时是 undefined）。
 *   🔴 必须是跨进程的写锁，不能是进程内队列：边注与 Markdown 同目录同主名，改名会换路径，
 *   第二个宿主或同进程的改名都会让锁外算出的 path 指向旧文件（见 pathOfFresh）。
 */
export function createAnnotateTool(deps = {}) {
  const targetOf = deps.targetOf ?? (document => textOf(deps.pathOf(document)))
  /**
   * 锁内该写的边注路径。
   *
   * 🔴 deps.pathOf 用的是**锁外**那份记录：边注与 Markdown 同目录同主名，改名直接换主名，
   * 于是锁外算出的路径会指向旧文件 —— 笔记写进去了，但阅读器按新主名读，面板上一条都没有。
   * 序列化器在锁内重新给出记录时用它现算；拿不到记录（工具单测的替身、没有仓库的部署）
   * 就退回锁外那份，那种场景下本来也不存在改名竞争。
   */
  function pathOfFresh(documentId, document, fresh) {
    const current = fresh === undefined || fresh === null ? document : fresh
    return targetOf(current)
  }

  return toolContract({
    name: 'Paper_annotate',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'delete'], description: '默认 add；delete 用 threadId 撤销一条边注。' },
        threadId: { type: 'string', description: 'delete 用：written[].id 或 Paper_read notes 的边注 id。' },
        paper: { type: 'string', description: '写回哪一篇：64 位 id、PDF 文件名（可省 .pdf）、Markdown 路径或标题片段。' },
        blockId: { type: 'string', description: '挂到哪一段：裸块 id、b: 前缀、[b:id] 或完整 <!-- b:id --> 标记，均可带反引号；"head" 表示整篇。' },
        kind: { type: 'string', enum: [...ANNOTATION_KINDS], description: 'answer = 回答提问；note = 主动留的旁注（默认）。' },
        text: { type: 'string', description: '要写回的内容。' },
        question: { type: 'string', description: 'kind=answer 时可选：它回答的是哪个问题。带上能让读者把回答对回问题。' },
        quote: { type: 'string', description: '可选：这段话针对的原话（读者选中的那串）。' },
        targets: { type: 'array', items: TARGET_SCHEMA, description: '一次写多段时用它，逐段给 blockId + text；给了就忽略外层 blockId/text。' },
      },
      required: ['paper'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.notice }],
    },

    async execute(args) {
      const reference = textOf(args?.paper).trim()
      if (reference === '') return { ok: false, notice: '需要 paper：id、PDF 文件名、Markdown 路径或标题片段。', documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }

      if (args?.action !== undefined && !['add', 'delete'].includes(args.action)) return { ok: false, code: 'INVALID_ACTION', notice: 'action 必须是 add / delete。', documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }
      if (args?.action === 'delete') {
        const threadId = textOf(args.threadId).trim()
        if (threadId === '') return { ok: false, code: 'THREAD_REQUIRED', notice: 'delete 需要 threadId。', documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }
        const hit = await deps.findPaper(reference)
        if (!hit?.document) return { ok: false, code: hit?.code ?? 'PAPER_NOT_FOUND', notice: hit?.error ?? '找不到论文。', documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }
        const documentId = textOf(hit?.documentId)
        const path = targetOf(hit.document)
        if (!path) return { ok: false, code: 'NO_CONTENT', notice: '这篇论文没有可写的边注位置。', documentId, blockId: HEAD_ANCHOR, kind: 'note' }
        const remove = async fresh => {
          // 锁内重新取记录再算路径：改名会换主名，沿用锁外算出的 path 会把删除写到旧文件上。
          const target = pathOfFresh(documentId, hit.document, fresh)
          if (target === '') return { ok: false, code: 'NO_CONTENT', notice: '这篇论文没有可写的边注位置。', documentId, blockId: HEAD_ANCHOR, kind: 'note' }
          const result = deps.deleteThread(await deps.readPayload(target), threadId)
          if (result.found) await deps.writePayload(target, result.payload)
          return { ok: true, notice: result.found ? '已删除这条边注。' : '这条边注已不存在。', documentId, blockId: HEAD_ANCHOR, kind: 'note', deletedId: threadId }
        }
        return typeof deps.serialize === 'function' ? deps.serialize(documentId, remove) : remove(undefined)
      }

      const plan = planTargets(args, deps.normalizeBlockId)
      if (plan.error !== undefined) {
        return { ok: false, notice: plan.error, documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }
      }
      if (plan.items.length === 0) {
        return { ok: false, notice: '没有要写回的内容：给 text（一条）或 targets（多条）。', documentId: '', blockId: HEAD_ANCHOR, kind: 'note' }
      }

      let hit
      try {
        hit = await deps.findPaper(reference)
      } catch (error) {
        return { ok: false, notice: '定位论文失败：' + messageOf(error), documentId: '', blockId: plan.items[0].blockId, kind: plan.items[0].kind }
      }
      if (hit?.error !== undefined) {
        return { ok: false, code: hit.code, notice: hit.error, documentId: '', blockId: plan.items[0].blockId, kind: plan.items[0].kind }
      }
      const documentId = textOf(hit?.documentId)
      const document = hit?.document
      if (document === undefined || document === null) {
        return { ok: false, notice: '找不到这篇论文。', documentId, blockId: plan.items[0].blockId, kind: plan.items[0].kind }
      }

      const path = targetOf(document)
      // 没有 Markdown 的论文没有可写回的位置。这是**用户的输入问题**（选了一篇不该选的），
      // 不是程序故障 —— 回一句能执行的话，别让它变成一次工具崩溃。
      if (!path) {
        return { ok: false, notice: '这篇论文没有可读的正文，无处写回。', documentId, blockId: plan.items[0].blockId, kind: plan.items[0].kind }
      }

      // 目录里抄来的 `#序号` 指的是**第几节**，不是块 id：先折成那一节的块 id。
      // 不折的话它会一路走到存在性校验，报「这篇没有叫「#8」的段落」—— 而目录里
      // 明明就印着 `#8`，读者照着抄反而用不了（`section` 认这个写法）。
      const ordinalOf = item => SECTION_ORDINAL.exec(item.blockId)
      if (plan.items.some(item => ordinalOf(item) !== null) && typeof deps.headingIdsOf === 'function') {
        let headings = null
        try { headings = await deps.headingIdsOf(document) } catch { headings = null }
        if (Array.isArray(headings)) {
          for (const item of plan.items) {
            const hit = ordinalOf(item)
            if (hit === null) continue
            const index = Number(hit[1])
            if (!Number.isInteger(index) || index < 1 || index > headings.length) {
              return {
                ok: false,
                notice: '总共只有 ' + headings.length + ' 节，没有第 ' + hit[1] + ' 节。用 Paper_read outline 看一眼章节树。',
                documentId,
                blockId: item.blockId,
                kind: item.kind,
              }
            }
            item.blockId = headings[index - 1]
          }
        }
      }

      // 🔴 块 id 不存在时**直接拒绝**：以前照样落盘，笔记挂在没有标记的 id 上，
      // 正文与边注面板都永远看不到它 —— 静默丢一条笔记比报错坏得多。
      // 无法核实段落时保留原文件；整篇旁注仍可使用 head。
      if (typeof deps.blockIdsOf === 'function') {
        const wanted = plan.items.filter(item => item.blockId !== HEAD_ANCHOR).map(item => item.blockId)
        if (wanted.length > 0) {
          let known = null
          try { known = await deps.blockIdsOf(document) } catch { known = null }
          if (!Array.isArray(known)) return {
            ok: false, code: 'BLOCKS_UNAVAILABLE', documentId, blockId: wanted[0], kind: plan.items[0].kind,
            notice: '当前无法核实段落 id，未写入边注。请稍后用 Paper_read 获取有效块 id；整篇旁注可使用 blockId="head"。',
          }
          if (Array.isArray(known)) {
            const missing = wanted.filter(id => !known.includes(id))
            if (missing.length > 0) {
              return {
                ok: false,
                notice: '这篇没有叫「' + missing[0] + '」的段落' + (missing.length > 1 ? '（另有 ' + (missing.length - 1) + ' 个同样不存在）' : '')
                  + '。用 Paper_read outline / blocks 取有效块 id；针对整篇的结论用 blockId="head"。',
                documentId,
                blockId: missing[0],
                kind: plan.items[0].kind,
              }
            }
          }
        }
      }

      const write = async fresh => {
      try {
        // 锁内重算路径：改名换主名之后，锁外算出的 path 指向旧文件（见 pathOfFresh）。
        const target = pathOfFresh(documentId, document, fresh)
        if (target === '') return { ok: false, code: 'NO_CONTENT', notice: '这篇论文没有可读的正文，无处写回。', documentId, blockId: plan.items[0].blockId, kind: plan.items[0].kind }
        let payload = await deps.readPayload(target)
        const written = []
        for (const item of plan.items) {
          // kind=answer 且带 question 时走 appendThread 的幂等键（同一段同一问不重复建条），
          // 否则建一条独立的旁注。两条路的产物形状一致（都由 appendThread 收口）。
          const appended = deps.appendThread(payload, {
            blockId: item.blockId,
            quote: item.quote,
            question: item.kind === 'answer' ? (item.question === '' ? item.text : item.question) : item.text,
          })
          payload = appended.payload
          // 回答在同一个动作里补上 —— 分两次写会让读者看到一条「待回答」的空条。
          if (item.kind === 'answer') {
            payload = deps.answerThread(payload, { id: appended.thread.id, answer: item.text }).payload
          }
          written.push({ id: appended.thread.id, added: appended.added, blockId: item.blockId, kind: item.kind })
        }
        // 🔴 先落盘再返回成功：写回是这次调用的**全部意义**，磁盘没写上就不能说 ok。
        await deps.writePayload(target, payload)
        const first = written[0]
        const where = written.length === 1 ? '第 ' + first.blockId + ' 段旁边' : written.length + ' 段旁边'
        const sourceDir = textOf(document?.sourceDir)
        return {
          ok: true,
          notice: (first.kind === 'answer' ? '已把回答写回' : '已把笔记写回') + where + '。',
          documentId,
          blockId: first.blockId,
          kind: first.kind,
          written,
          // 写完之后通常紧接着要更新工作区里的 Thought.md，所以顺手把文件夹带回去。
          ...(sourceDir === '' ? {} : { sourceDir }),
        }
      } catch (error) {
        return { ok: false, notice: '写回失败：' + messageOf(error), documentId, blockId: plan.items[0].blockId, kind: plan.items[0].kind }
      }
      }
      return typeof deps.serialize === 'function' ? deps.serialize(documentId, write) : write(undefined)
    },
  })
}
