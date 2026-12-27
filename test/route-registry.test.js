/**
 * 路由注册表与 handler 的一致性。
 *
 * 这组用例守护的是一个**只能靠机械比对发现**的缺陷类别：`index.js` 里写了
 * `if (request.method === 'GET' && rest === '/x')` 的 handler，但 `routes` 数组里
 * 漏了 `['/x', ['GET']]`。框架只注册表内的路径，表外的路径一律落到 dispatch 的兜底
 * 分支回 404「接口不存在」—— handler 写好了、测试也能过（没人调它），只有真的发一次
 * 请求才发现。实测就在 `/task` 上发生过：`Paper_analysis` 的回执把
 * 「逐页进度用宿主 GET /task?id= 查」发给调用方，而那条 URL 一直是 404。
 *
 * 判据是**源码级的**：从 `lib/index.js` 里抽出所有 `rest === '/x'` 字面量，
 * 与 `routes` 数组里注册的路径逐条比对。两边都改了就一起过；只改一边就红。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')

/** handler 里认得的全部路径：`rest === '/x'` 与 `['/a', '/b'].includes(rest)` 两种写法。 */
function implementedPaths(text) {
  const found = new Set()
  for (const match of text.matchAll(/rest === '([^']+)'/g)) found.add(match[1])
  // 一条 if 同时认好几个路径时是数组形式（`/bibliography-import` 与 `/bibliography-export` 就共用一个 handler），
  // 只认单值形式会把它们误报成「注册了但没有 handler」。
  for (const match of text.matchAll(/\[([^\]]*?)\]\.includes\(rest\)/g)) {
    for (const path of match[1].matchAll(/'([^']+)'/g)) found.add(path[1])
  }
  return found
}

/** `routes` 数组里注册的路径。范围限定在那一段字面量内，避免扫到别处的同形数组。 */
function registeredPaths(text) {
  const start = text.indexOf('const routes = [')
  assert.notEqual(start, -1, 'index.js 里找不到 routes 数组')
  const end = text.indexOf('\n  ]', start)
  assert.notEqual(end, -1, 'routes 数组没有闭合')
  const block = text.slice(start, end)
  const found = new Set()
  // 形如 ['/state', ['GET']] 与 ['/storage-activation', ['GET']] 的注册。
  for (const match of block.matchAll(/\['([^']+)',\s*\['(?:GET|POST|PUT|PATCH|DELETE)'(?:\s*,\s*'(?:GET|POST|PUT|PATCH|DELETE)')*\]\]/g)) found.add(match[1])
  return found
}

test('routes 数组里的每条路径都有 handler', () => {
  const registered = registeredPaths(source)
  const implemented = implementedPaths(source)
  assert.ok(registered.size > 20, `只解析出 ${registered.size} 条注册，解析器可能失效了`)
  const orphaned = [...registered].filter(path => !implemented.has(path)).sort()
  assert.deepEqual(orphaned, [], '这些路径注册了但没有任何 handler：' + orphaned.join(', '))
})

test('每个 handler 都进了 routes 数组', () => {
  const registered = registeredPaths(source)
  const implemented = implementedPaths(source)
  assert.ok(implemented.size > 20, `只解析出 ${implemented.size} 条 handler，解析器可能失效了`)
  // 只有真的注册了，调用方才能打到；handler 在表外等于不存在。
  const unregistered = [...implemented].filter(path => !registered.has(path)).sort()
  assert.deepEqual(unregistered, [], '这些路径有 handler 但没注册（调用方会拿到 404）：' + unregistered.join(', '))
})

test('资源路由（字节响应）单独注册，也要能被看见', () => {
  // /analysis-asset 与 /page-image 走 assetDispatch，不在 routes 数组里 —— 这条用例把
  // 它们钉住，免得将来有人把它们当成"漏注册"顺手加进 routes（那会变成 JSON dispatch）。
  assert.match(source, /\['\/analysis-asset', 'analysis-asset'\]/, '资源路由缺少 /analysis-asset')
  assert.match(source, /\['\/page-image', 'page-image'\]/, '资源路由缺少 /page-image')
})
