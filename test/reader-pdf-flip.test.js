/**
 * PDF 翻页（下一页 / 上一页按钮）的两个不变量。
 *
 * 🔴 只能源码级断言：这两条都活在 Reader 的 effect 与事件处理里，而客户端测试替身
 * （createReactStub）**不跑 effect**，也拿不到真实布局与平滑滚动 —— 运行时用例里
 * 把任意一条改回去都全绿。真实故障是 2026-12-04 用户实测的「连点两次下一页有概率翻不动、
 * 或者一次跳到很远的页之后按钮彻底失效」，根因见 docs/PITFALLS.md。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = () => readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('翻页落位在窗口换代之后：changePdfPage 只登记，不自己滚', () => {
  const src = source()
  // 全仓只该有这一个调用点，而且它必须落在落位 effect 里。
  const calls = [...src.matchAll(/scrollToPage\(/g)].map(match => match.index)
  assert.equal(calls.length, 1, '多出来的调用点等于又在某个旧布局里量了一次绝对偏移')
  const depsAt = src.indexOf('[pdfWindow, pdfTotal, paneView, readerId]')
  assert.notEqual(depsAt, -1, '找不到落位 effect 的依赖数组')
  const effectAt = src.lastIndexOf('React.useEffect(', depsAt)
  assert.ok(effectAt !== -1 && calls[0] > effectAt && calls[0] < depsAt,
    '滚动必须发生在落位 effect 里 —— 页栈只挂当前页 ±1，换代会卸载上方一页，' +
    '换代之前量出的绝对 scrollTop 落进新布局整整差一页')
  // 闸门必须**先于**换页落下：窗口换代会因 scroll anchoring 产生一次位移，
  // 那一次也不能被当成"用户在翻页"。
  const fnAt = src.indexOf('const changePdfPage = page => {')
  assert.notEqual(fnAt, -1, '找不到 changePdfPage')
  const landAt = src.indexOf('pdfFlipRef.current = { land: target', fnAt)
  const pageAt = src.indexOf('setReaderPage(target)', fnAt)
  assert.ok(landAt !== -1 && pageAt !== -1 && landAt < pageAt, '闸门要落在 setReaderPage 之前')
})

test('翻页期间滚动事件不作为页码来源：land 期直接返回，hold 期到期才交还', () => {
  const src = source()
  assert.match(src, /const flip = pdfFlipRef\.current\n\s+if \(flip\.land !== 0\) return\n/,
    '还没落位时任何滚动事件都不许回写页码 —— 平滑滚动途中视口上沿仍在上一页，' +
    '拿它回写就把刚设好的页码拉回去，窗口回退、上方那页又被挂回来')
  assert.match(src,
    /if \(flip\.hold !== 0\) \{\n\s+if \(at === flip\.hold \|\| Date\.now\(\) > flip\.until\) flip\.hold = 0\n\s+return\n/,
    '平滑滚动期间同样不回写；到站或兜底时间到才交还，否则一次被打断的动画会永久压住页码')
  // 用户输入必须能提前交还：动画被打断时永远到不了目标页。
  assert.match(src, /container\.addEventListener\('wheel', release, \{ passive: true \}\)/,
    '用户一动滚轮就要把回写权交还')
})
