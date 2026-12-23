import { isAbsolute, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Keep recoverable failures in the same result shape through DSH's tool executor. */
export function toolContract(tool) {
  tool.parameters.additionalProperties = false
  const parameters = new Set(Object.keys(tool.parameters.properties))
  const failure = (args, code, notice) => {
    const result = { ok: false, code, notice }
    if (tool.name === 'Paper_analysis') return { ...result, mode: 'result', papers: [] }
    if (tool.name === 'Paper_annotate') return { ...result, documentId: '', blockId: 'head', kind: 'note' }
    return { ...result, action: typeof args?.action === 'string' ? args.action : '' }
  }
  tool.output.schema = structuredClone(tool.output.schema)
  tool.output.schema.properties.code = { type: 'string', description: '机器可读的失败原因。' }
  tool.output.render = (_args, value) => {
    const { image, ...data } = value
    const blocks = [{ type: 'text', text: JSON.stringify(data) }]
    if (image !== undefined) blocks.push({ type: 'image', attachment: image })
    return blocks
  }
  const execute = tool.execute
  tool.execute = async function (args, exec) {
    try {
      const unknown = Object.keys(args ?? {}).filter(key => !parameters.has(key))
      if (unknown.length > 0) return failure(args, 'INVALID_ARGUMENTS', '不支持参数 ' + unknown.join(' / ') + '。请使用工具声明的参数。')
      const result = await execute.call(this, args, exec)
      return result?.ok === false ? { ...result, code: result.code ?? 'INVALID_REQUEST' } : result
    } catch (error) {
      const notice = String(error?.message ?? error).slice(0, 500)
      return failure(args, 'OPERATION_FAILED', notice)
    }
  }
  return tool
}

export function paperOutput(root) {
  const base = resolve(root)
  const fold = value => value.replaceAll('\\', '/').toLowerCase()
  const internalRoot = fold(base)
  const within = value => {
    if (typeof value !== 'string' || !isAbsolute(value)) return false
    const path = relative(base, resolve(value))
    return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
  }
  const message = value => typeof value === 'string' && fold(value).includes(internalRoot)
    ? '论文数据操作失败，请按论文 id 查询状态后重试。' : value
  const pathFields = new Set(['pdfPath', 'markdownPath', 'outlinePath', 'contentPath', 'manifestPath', 'path', 'sourceDir', 'sourcePdfPath'])
  const messages = new Set(['notice', 'error', 'failures', 'jobUnavailableReason', 'reason', 'detail', 'result'])
  const project = (value, key) => {
    if (Array.isArray(value)) return value.map(item => project(item, key))
    if (!value || typeof value !== 'object') return messages.has(key) ? message(value) : value
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => !pathFields.has(key) || !within(item))
      .map(([key, item]) => [key, project(item, key)]))
  }
  return { within, message, project }
}

/** Publish paper addresses and user-owned paths; internal storage locations remain host-only. */
export function publicPaperTool(tool, root) {
  const { within, project } = paperOutput(root)
  const execute = tool.execute
  tool.execute = async function (args, exec) {
    const raw = await execute.call(this, args, exec)
    const value = project(raw)
    if (tool.name === 'Paper_read' && args?.action === 'page' && within(raw.path)) {
      const id = value.paper?.documentId
      value.url = '/api/dsh-paper/page-image?documentId=' + encodeURIComponent(id) + '&page=' + (Number.isFinite(args.page) ? Math.floor(args.page) : 1)
      value.notice = value.image ? '原页图片已返回。' : '原页已生成，可通过链接查看；当前模型不接收图片。'
    }
    // The registry replaces an aborted return value; deferred context survives native and PTC cancellation.
    if (tool.name === 'Paper_analysis' && exec?.signal?.aborted) {
      const pending = value.papers?.some(paper => paper.status === 'queued' || paper.status === 'running')
      const notice = pending
        ? 'Paper_analysis 的调用等待已中断；解析已提交后台队列，不能据此判定解析失败或重新提交。请按以下回执查询实际状态。'
        : 'Paper_analysis 的调用等待已中断；实际处理回执如下，请据此判断完成或失败。'
      exec.deferContext({ id: randomUUID(), role: 'user', source: { kind: 'dsh-paper' },
        content: [{ type: 'text', text: notice + '\n' + JSON.stringify(value) }] })
    }
    return value
  }
  const paper = tool.output.schema.properties.papers?.items
  if (paper?.required) paper.required = paper.required.filter(key => key !== 'pdfPath')
  return tool
}
