import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClient } from './helpers.mjs'

function scanReport() {
  const { client } = loadClient({
    createElement: () => null,
    useState: () => {},
    useCallback: () => () => {},
    useEffect: () => {},
  })
  assert.equal(typeof client.scanReport, 'function', '侧栏扫描文案必须是可单测的纯函数')
  return client.scanReport
}

test('scanReport spells out a batch scan in file units', () => {
  const report = scanReport()
  assert.deepEqual(
    report({ found: 12, queued: 9, reused: 3, blocked: 0, failed: 0, failures: [], unreadable: 0 }),
    { notice: '扫描到 12 个 PDF，9 个已排队解析，3 个复用已有解析结果', error: '' },
  )
  assert.equal(report({ found: 4, queued: 2, reused: 1, blocked: 1, failed: 0, failures: [], unreadable: 0 }).notice,
    '扫描到 4 个 PDF，2 个已排队解析，1 个复用已有解析结果，1 个待手动重试')
  assert.equal(report({ found: 1, queued: 1, reused: 0, blocked: 0, failed: 0, failures: [], unreadable: 2 }).notice,
    '扫描到 1 个 PDF，1 个已排队解析，2 个子目录读不了（详见宿主日志）')
  assert.equal(report({ found: 0, queued: 0, reused: 0, blocked: 0, failed: 0, failures: [], unreadable: 0 }).notice,
    '所选文件夹及其下两层子目录里没有 PDF')
})

test('scanReport turns the failure list into a readable error block', () => {
  const report = scanReport()
  const failure = name => ({ path: `C:\\papers\\${name}`, error: '文件内容不是有效 PDF' })
  const partial = report({ found: 3, queued: 1, reused: 1, blocked: 0, failed: 2, failures: [failure('a.pdf'), failure('b.pdf')], unreadable: 0 })
  assert.equal(partial.notice, '扫描到 3 个 PDF，1 个已排队解析，1 个复用已有解析结果，2 个没能添加')
  assert.equal(partial.error, '以下 PDF 没能加入队列：\na.pdf：文件内容不是有效 PDF\nb.pdf：文件内容不是有效 PDF')
  // 整目录可能上百篇:只列前 5 条,其余给个数量,错误块不能撑爆侧栏。
  const many = report({ found: 10, queued: 3, reused: 0, blocked: 0, failed: 7, failures: Array.from({ length: 7 }, (_unused, index) => failure(`f${index}.pdf`)), unreadable: 0 })
  const lines = many.error.split('\n')
  assert.equal(lines.length, 7)
  assert.equal(lines[1], 'f0.pdf：文件内容不是有效 PDF')
  assert.equal(lines.at(-1), '…另有 2 个')
  // 宿主明细最多回 10 条:"另有" 必须按 failed 总数算,否则会把 30 个失败说成 5 个。
  const capped = report({ found: 40, queued: 10, reused: 0, blocked: 0, failed: 30, failures: Array.from({ length: 10 }, (_unused, index) => failure(`c${index}.pdf`)), unreadable: 0 })
  assert.equal(capped.notice, '扫描到 40 个 PDF，10 个已排队解析，30 个没能添加')
  assert.equal(capped.error.split('\n').at(-1), '…另有 25 个')
})

// unattached 与四个桶正交：任务已入队、远端可能已按量计费，绝不能混进"没能添加"。
test('scanReport separates queued-but-invisible papers from papers that were never added', () => {
  const report = scanReport()
  const result = report({
    found: 3, queued: 3, reused: 0, blocked: 0, failed: 0, failures: [], unreadable: 0, unattached: 2,
    unattachedDetail: [{ path: 'C:\\papers\\x.pdf', error: '状态正被另一个宿主占用' }, { path: 'C:\\papers\\y.pdf', error: '状态正被另一个宿主占用' }],
  })
  assert.equal(result.notice, '扫描到 3 个 PDF，3 个已排队解析，2 个已入队但没显示出来')
  assert.match(result.error, /^扫描结果需要留意：/, '没有失败项时不能挂"没能加入队列"的标题')
  assert.match(result.error, /2 个已排队但没能显示到侧栏（x\.pdf、y\.pdf）/)
  assert.match(result.error, /再点一次「选择文件夹」/)
  assert.match(result.error, /不会重复解析/)
  // 明细只回 3 条，多于 3 条时用"等"收尾。
  const many = report({ found: 9, queued: 9, failed: 0, failures: [], unattached: 9, unattachedDetail: Array.from({ length: 3 }, (_unused, index) => ({ path: `C:\\p\\m${index}.pdf`, error: 'e' })) })
  assert.match(many.error, /m0\.pdf、m1\.pdf、m2\.pdf 等/)
})
