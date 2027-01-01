/**
 * ctx.jobs 的门面 —— 工具层与宿主后台任务服务之间唯一的一层。
 *
 * 契约:
 *   createJobFacade({ jobs, logger }) -> { available, start }
 *   jobs  : 宿主服务 ctx.get('jobs');可能没有这个服务,也可能是别的东西
 *   start(spec) -> { jobId: string } | { jobId: null, reason: string }
 *   spec  : JobSpec 去掉 kind 的那部分 —— { label, owner, run(job), outputLimitBytes? }
 *
 * 「失败」只有一个形状:jobId 为 null 且 reason 是一句给模型看的中文。
 * 调用方只判断 jobId 是否为空,不需要 try/catch 包住 start —— 这是刻意的,
 * 因为部署组合可能没装 jobs 或没有可用的作业控制器,不该让工具层去分辨错误类型。
 */
const JOB_KIND = 'pdf'

export function createJobFacade({ jobs, logger } = {}) {
  // 只认 start 这一个能力:宿主换了实现、多挂几个方法都不影响判定。
  const available = Boolean(jobs) && typeof jobs.start === 'function'

  if (!available) logger?.warn?.('宿主没有装后台任务服务,job 门面不可用')

  /** 失败一律走这里,保证失败形状只有一种。 */
  function fail(reason) {
    return { jobId: null, reason }
  }

  /**
   * 🔴 这里刻意**不调** attachController。
   * 自己挂控制器会让 start() 在没有 tool-jobs 的宿主上也"成功",
   * 于是模型拿到一个 jobId,却没有任何 job_output 能查它 —— 比一开始就报不可用更坏,
   * 因为失败从「一句能读的 reason」变成了「一个查不到的状态」。
   * 控制器由工具层在确实注册好 job 查询工具之后再挂。
   */
  function start(spec = {}) {
    if (!available) return fail('宿主没有装后台任务服务,无法创建后台任务')
    try {
      // JobsLocal assigns its own unique JobId; the stable kind describes the job, not an identity namespace.
      const jobId = jobs.start({ ...spec, kind: JOB_KIND })
      if (typeof jobId !== 'string' || jobId.length === 0) return fail('宿主后台任务服务没有返回 jobId,任务没有登记成功')
      return { jobId }
    } catch (error) {
      // 绝不把宿主的错误抛出去:工具层要做的是把失败讲给模型听,而不是让整轮调用崩掉。
      return fail(`创建后台任务失败:${error?.message ?? error}`)
    }
  }

  return { available, start }
}
