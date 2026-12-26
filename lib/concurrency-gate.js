/**
 * 全局并发闸门：整个宿主共享一份，用来限制**同时在飞的模型请求数**。
 *
 * 🔴 为什么不能只用队列的并发数（D157）：队列的 taskId 是 documentId，那个并发数是
 * **跨文档**的 —— 一篇论文只占一个队列位，而一篇内部还有自己的批次并发（translate.js 的
 * mapLimit，同一个数）。两者相乘（4 × N 篇 = 4N）才是真正打给模型提供方的并发，
 * 这与设置页上「并发 4」的含义（"同时几个请求"）不符，也正是本地推理服务被压垮、
 * 回复被截断成畸形 JSON 的原因。
 *
 * 语义：**FIFO 许可**。acquire 拿到一个许可，run 结束（含抛错）归还。
 * 上限调小不会打断已持有的许可 —— 它们自然收尾，新等待者按新上限放行。
 */

/** 正整数校验：非法值直接抛错，不静默回落（与 translate-queue.js 同口径）。 */
function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(label + ' 必须是正整数，收到 ' + JSON.stringify(value))
  }
  return value
}

/**
 * 建一个全局并发闸门。
 * @param {number} [limit=1] 同时在飞的许可数上限（正整数）
 * @returns {{limit: number, pending: number, active: number, setLimit: Function, acquire: Function, run: Function}}
 */
export function createConcurrencyGate(limit = 1) {
  let max = assertPositiveInteger(limit, 'limit')
  let active = 0
  /** FIFO 等待队列：每项是 resolve(release) */
  const waiters = []

  function release() {
    active -= 1
    pump()
  }

  function pump() {
    while (waiters.length > 0 && active < max) {
      const resolve = waiters.shift()
      active += 1
      // 🔴 每个等待者拿到**自己那一份**幂等归还函数：直接把 release 交出去，重复调用会
      // 连扣几次 active，闸门很快放宽到 limit 之上（等于没有限流）。
      let held = true
      resolve(() => {
        if (!held) return
        held = false
        release()
      })
    }
  }

  /** 取一个许可；返回归还函数（幂等，重复调用不再扣减）。 */
  function acquire(signal) {
    signal?.throwIfAborted()
    if (active < max) {
      active += 1
      let held = true
      return Promise.resolve(() => {
        if (!held) return
        held = false
        release()
      })
    }
    // 排队：pump 会用「这份许可的归还函数」来 resolve 它。
    return new Promise((resolve, reject) => {
      if (!signal) return waiters.push(resolve)
      const admit = release => {
        signal.removeEventListener('abort', cancel)
        resolve(release)
      }
      const cancel = () => {
        const index = waiters.indexOf(admit)
        if (index >= 0) waiters.splice(index, 1)
        reject(signal.reason)
      }
      waiters.push(admit)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  /** 在许可下跑一个异步任务；任务抛错也照样归还许可。 */
  async function run(task, signal) {
    const done = await acquire(signal)
    try {
      signal?.throwIfAborted()
      return await task()
    } finally {
      done()
    }
  }

  return {
    get limit() { return max },
    get active() { return active },
    get pending() { return waiters.length },
    setLimit(value) {
      max = assertPositiveInteger(value, 'limit')
      pump()
    },
    acquire,
    run,
  }
}
