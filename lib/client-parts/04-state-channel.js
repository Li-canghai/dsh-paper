    /**
     * 会话状态（`/state`）的**共享轮询器**。
     *
     * 🔴 为什么要它：侧栏与文献库各自挂过一条 2 秒 `setInterval`，打的是同一个
     * `/state?sessionId=…`。两份数据、两次请求、两次 setState —— 而响应体（本会话的论文与
     * 任务）在几百篇的库上是一二百 KB，于是每 2 秒把同一份 JSON 解析两遍、把同一棵树渲染两遍。
     *
     * 这里把三件事收进一处：
     *  1. **合流**：同一个 sessionId 只留一个定时器；并发调用共用同一次请求（in-flight 合并）。
     *  2. **按文本去重**：响应体与上一次**逐字节相同**时返回 null，调用方据此跳过 `JSON.parse`
     *     与 setState。这是省掉重渲染的关键：不需要服务端维护版本号，响应里任何一个字段变了，
     *     文本就一定不同；反过来文本相同就不可能漏掉任何变化。
     *  3. **节流与暂停**：没有在跑的任务时降频；页面不可见时整个停掉，切回来先补一发。
     *
     * ⚠️ 定时器只在**有订阅者**时存在（`subscribe` 的返回值负责收掉），所以侧栏关掉之后
     * 这里不会再打请求。`poll(id, { force: true })` 是给「用户动作之后立刻取一份」用的：
     * 那条路径不吃去重（动作可能只改了服务端的派生量），与改造前逐次请求的行为一致。
     *
     * @param {object} [options]
     * @param {number} [options.activeMs] 有任务在跑时的间隔。
     * @param {number} [options.idleMs] 空闲时的间隔。
     * @param {boolean} [options.queueOnly] 只取任务卡片与统计，不读取会话论文。
     * @param {(sessionId: string) => Promise<string>} [options.request] 取响应**原文**。
     * @param {Function} [options.setTimer] 定时器注入（测试用）。
     * @param {Function} [options.clearTimer] 清定时器注入（测试用）。
     * @returns {{subscribe: Function, poll: Function, pause: Function, resume: Function, stop: Function}}
     */
    function createStateChannel(options = {}) {
      const activeMs = options.activeMs ?? 2000
      const idleMs = options.idleMs ?? 10000
      const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms))
      const clearTimer = options.clearTimer ?? (handle => clearInterval(handle))
      const request = options.request ?? (async sessionId => {
        const response = await fetch(API + '/state?sessionId=' + encodeURIComponent(sessionId) + (options.queueOnly ? '&queueOnly=1' : ''), { headers: { 'Content-Type': 'application/json' } })
        // 生产路径永远有 `text()`；测试替身是只实现了 `json()` 的 Response 形状（包括那些
        // 故意把 `json` 挂在门上的用例），这里按能力退回序列化，别让替身的不完整变成运行时错误。
        const text = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json())
        if (!response.ok) {
          let body = {}
          try { body = text === '' ? {} : JSON.parse(text) } catch { body = {} }
          const error = new Error(body.error || ('HTTP ' + response.status))
          error.body = body
          throw error
        }
        return text
      })
      const entries = new Map()
      let paused = false

      const entryOf = sessionId => {
        let entry = entries.get(sessionId)
        if (entry === undefined) {
          entry = { listeners: new Set(), orphaned: false, timer: null, intervalMs: 0, inFlight: null, text: '', value: null }
          entries.set(sessionId, entry)
        }
        return entry
      }

      /**
       * 只回收“订阅者归零后离开”的 entry。裸 poll 没有退订语义，orphaned 恒为 false，
       * 必须保留它的 text/value 供非 force 轮询继续去重。身份比较防止旧请求误删重订阅的新 entry。
       */
      const dropIfOrphan = (sessionId, entry) => {
        if (entries.get(sessionId) === entry && entry.orphaned === true && entry.listeners.size === 0 && entry.inFlight === null) {
          entries.delete(sessionId)
        }
      }

      /** 有任务在跑就别用空闲档：进度条要跟着动，空闲时又没必要每 2 秒敲一次。 */
      const busyOf = value => {
        const counts = [value?.progress, value?.queue, value?.translationQueue]
        return counts.some(row => (row?.running ?? 0) + (row?.pending ?? 0) > 0)
      }

      const armTimer = (sessionId, entry) => {
        const intervalMs = busyOf(entry.value) ? activeMs : idleMs
        if (entry.timer !== null && entry.intervalMs === intervalMs && !paused) return
        if (entry.timer !== null) clearTimer(entry.timer)
        entry.timer = null
        entry.intervalMs = intervalMs
        if (paused || entry.listeners.size === 0) return
        entry.timer = setTimer(() => { void poll(sessionId).catch(() => {}) }, intervalMs)
      }

      const notify = (entry, key, value) => {
        for (const listener of [...entry.listeners]) {
          try { listener?.[key]?.(value) } catch {}
        }
      }

      async function poll(sessionId, { force = false } = {}) {
        const entry = entryOf(sessionId)
        // 并发合流：定时器与用户动作撞在同一拍上时只有一次请求，两边拿到同一个结果。
        if (entry.inFlight !== null) return entry.inFlight
        const promise = (async () => {
          try {
            const text = await request(sessionId)
            if (!force && text === entry.text) return null
            const value = JSON.parse(text)
            entry.text = text
            entry.value = value
            notify(entry, 'onState', value)
            return value
          } catch (error) {
            notify(entry, 'onError', error)
            throw error
          } finally {
            entry.inFlight = null
            dropIfOrphan(sessionId, entry)
            armTimer(sessionId, entry)
          }
        })()
        entry.inFlight = promise
        return promise
      }

      function subscribe(sessionId, listener) {
        const entry = entryOf(sessionId)
        entry.orphaned = false
        entry.listeners.add(listener)
        // 已经有一份就立刻给：后挂上来的订阅者不必等到下一拍才看到内容。
        if (entry.value !== null) {
          try { listener?.onState?.(entry.value) } catch {}
        }
        armTimer(sessionId, entry)
        return () => {
          entry.listeners.delete(listener)
          if (entry.listeners.size === 0) {
            if (entry.timer !== null) {
              clearTimer(entry.timer)
              entry.timer = null
            }
            entry.orphaned = true
            dropIfOrphan(sessionId, entry)
          }
        }
      }

      function pause() {
        paused = true
        for (const entry of entries.values()) {
          if (entry.timer !== null) clearTimer(entry.timer)
          entry.timer = null
        }
      }

      function resume() {
        if (!paused) return
        paused = false
        for (const [sessionId, entry] of entries) {
          armTimer(sessionId, entry)
          if (entry.listeners.size > 0) void poll(sessionId).catch(() => {})
        }
      }

      function stop() {
        pause()
        entries.clear()
      }

      // 后台标签页不轮询：浏览器本来就会把定时器降到分钟级，这里直接停掉更干净；
      // 切回来的第一件事是补一发，不必等满一个间隔。
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') pause()
          else resume()
        })
      }

      return { subscribe, poll, pause, resume, stop }
    }
