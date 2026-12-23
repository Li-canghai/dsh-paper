/**
 * 串行尾链：把「读-改-写」排成一队，同时保证**一次失败不会拖死后面每一次**。
 *
 * 🔴 易错点（审查 F30 实测）：把尾链本身接到那次操作上（`tail = tail.then(operation)`）时，
 * 一次失败就把 tail 变成 rejected promise —— 后续 `.then` 的成功回调一律跳过，
 * 用量记账从此一直少记、直到实例重建，而且**没有任何错误信号**。所以这里分成两条链：
 *   - 返回值 = 单次操作的结果（会 reject，交给了不了解这次失败的调用方）；
 *   - 尾链 = 吞掉失败的那一版（只用来排队，永远不是 rejected）。
 *
 * 三个调用点（library / marks / usage）本来就是同一个需求，各写一遍迟早有一处漏掉 catch。
 *
 * @returns {(operation: () => Promise<unknown>) => Promise<unknown>}
 */
export function createSerialTail() {
  let tail = Promise.resolve()
  return operation => {
    const result = tail.then(operation)
    tail = result.catch(() => {})
    return result
  }
}
