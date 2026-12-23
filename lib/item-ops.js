/**
 * 一篇论文的条目（item.json）怎么随一个动作改变。
 *
 * 🔴 这个模块存在的唯一理由：**同一次改动只能有一种实现**。
 * `/item` 路由（界面上点星标/标签/回收站）与 `Paper_library` 工具走的是同一件事，
 * 过去两处各写一遍 read-modify-write，连标签去重都写了两种（路由靠 normalizeTags、
 * 工具侧另写了一遍 `.some()`）。这种"看起来等价"的重复迟早会分叉。
 *
 * 纯函数：收当前条目与动作，返回下一条目；非法输入**抛错**，由调用方各自折算成
 * HTTP 4xx 或工具的一句话。不读盘、不写盘、不看时间以外的外部状态。
 */

import { MAX_TAGS_PER_ITEM, READ_STATUSES, setProgress, setTrashed } from './library.js'

/** 本模块认识的动作。`opened` / `progress` 只有界面会发，但同样收在这里 —— 路由不必为它们留分支。 */
export const ITEM_ACTIONS = Object.freeze([
  'star', 'pin', 'status', 'tag', 'untag', 'trash', 'restore', 'opened', 'progress',
])

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 当前条目的标签数组。条目文件可能被手改过，形状不作保证。 */
function tagsOf(item) {
  return Array.isArray(item?.tags) ? item.tags.filter(tag => typeof tag === 'string') : []
}

/**
 * 算出动作之后的条目。
 *
 * 标签只负责"加上/去掉这一条"：去重（大小写不敏感、保留首次写法）、超长丢弃、
 * 每篇上限 20 都在 `library.js` 的 `normalizeTags` 里，落盘时统一收口 ——
 * 在这个函数里再判一次就是第二套策略。
 *
 * @param {object} current 当前条目（`readItem` 的产物）
 * @param {object} request { action, starred?, pinned?, status?, tag?, advanceStatus?, ratio?, block? }
 * @param {string} [now] `opened` 要写的时间戳；默认取当前时刻
 * @returns {object} 下一条目（不保证已被 normalize，落盘时由 writeItem 收口）
 * @throws {Error} 动作不认识，或该动作的参数不合法
 */
export function applyItemAction(current, request, now = new Date().toISOString()) {
  const action = textOf(request?.action)
  const item = current !== null && typeof current === 'object' ? current : {}

  if (action === 'star') return { ...item, starred: request.starred !== false }
  // 置顶与星标是**两个独立维度**（用户裁定）：星标是"重要"，置顶是"排在最前"。
  if (action === 'pin') return { ...item, pinned: request.pinned !== false }

  if (action === 'status') {
    if (!READ_STATUSES.includes(request.status)) throw new Error('阅读状态无效')
    return { ...item, status: request.status }
  }

  if (action === 'tag') {
    const tag = textOf(request.tag).trim()
    if (tag === '') throw new Error('标签不能为空')
    const current = tagsOf(item)
    // 🔴 上限必须在这里就报错，不能留给落盘时的 normalizeTags 去砍。
    // normalizeTags 是「收口」（丢空、丢超长、去重、截到上限），它的截断对调用方是**静默**的：
    // 实测第 21 个标签 applyItemAction 返回 21 条、writeItem 落盘 20 条、新标签不在里面，
    // 而 '/item' 与 'Paper_library' 两条路径都无条件回报成功 —— 用户看到「已添加」，刷新后没了。
    // 与 library-service.js 的 tags-add 同一条口径：超限是用户的输入问题，要报出来。
    // ⚠️ 这里**不做去重**：去重是 normalizeTags 的职责，本函数的契约是「只负责加上这一条」
    // （既有用例明确钉着 `tag:'NLP'` 对 `['nlp']` 要得到 `['nlp','NLP']`）。所以只在
    // 「这一条确实会新增、而集合已经满了」时报错；已经在集合里的标签再点一次是幂等的，
    // 不能因为满了就报错 —— normalizeTags 会把它去重掉，落盘根本不会超。
    const duplicate = current.some(value => value.toLowerCase() === tag.toLowerCase())
    if (!duplicate && current.length >= MAX_TAGS_PER_ITEM) throw new Error(`每篇最多 ${MAX_TAGS_PER_ITEM} 个标签`)
    return { ...item, tags: [...current, tag] }
  }

  if (action === 'untag') {
    const drop = textOf(request.tag).trim().toLowerCase()
    if (drop === '') throw new Error('标签不能为空')
    return { ...item, tags: tagsOf(item).filter(tag => tag.toLowerCase() !== drop) }
  }

  if (action === 'trash') return setTrashed(item, true, now)
  if (action === 'restore') return setTrashed(item, false, now)

  // 打开一篇时记一次时间，并把「未读」推成「在读」（只推不改退：打开一次复习不该把已读退回去）。
  if (action === 'opened') {
    return {
      ...item,
      lastOpened: now,
      ...(request.advanceStatus === true && item.status === 'unread' ? { status: 'reading' } : {}),
    }
  }

  // 阅读进度：ratio 不是有限数时 setProgress 抛错，由调用方收成 400 / 失败。
  if (action === 'progress') return setProgress(item, { ratio: request.ratio, block: request.block }, now)

  throw new Error('文献库操作无效')
}
