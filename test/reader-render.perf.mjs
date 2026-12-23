import { performance } from 'node:perf_hooks'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { loadClient, createPrimitivesStub, mountPaperPanel } from './helpers.mjs'

// Manual, threshold-free diagnostics:
// node Plugins/dsh-paper/test/reader-render.perf.mjs [output.json]
// node Plugins/dsh-paper/test/reader-render.perf.mjs --open
// Fixed generated inputs; only the component-function invocation is timed.
// Request setup and fixture construction are excluded; returned trees remain
// reachable through each sample. Memory, real React/Markdown and paint are not measured.
const runtimeRoot = fileURLToPath(new URL('../../../.runtime/', import.meta.url))
mkdirSync(runtimeRoot, { recursive: true })

// Component-function diagnostic only: no React reconciler, Markdown renderer, DOM, network or paint.
function runtime() {
  const contexts = new WeakMap()
  let current
  let elementCount = 0
  const slot = () => current.cursor++
  const same = (left, right) => left?.length === right?.length && left.every((v, i) => Object.is(v, right[i]))
  return {
    createElement(type, props, ...children) { elementCount++; return { type, props: props ?? {}, children: children.flat(Infinity) } },
    useState(initial) {
      const i = slot(); const owner = current
      if (!(i in owner.slots)) owner.slots[i] = typeof initial === 'function' ? initial() : initial
      return [owner.slots[i], value => { owner.slots[i] = typeof value === 'function' ? value(owner.slots[i]) : value }]
    },
    useRef(initial) { const i = slot(); return current.slots[i] ??= { current: initial } },
    useMemo(fn, deps) {
      const i = slot(); const prior = current.slots[i]
      if (!prior || !same(prior.deps, deps)) current.slots[i] = { deps, value: fn() }
      return current.slots[i].value
    },
    useCallback(fn, deps) { return this.useMemo(() => fn, deps) },
    useEffect() { slot() },
    render(component, props) {
      let context = contexts.get(component)
      if (!context) { context = { slots: [], cursor: 0 }; contexts.set(component, context) }
      context.cursor = 0; current = context
      return component(props)
    },
    resetCount() { elementCount = 0 },
    count() { return elementCount },
  }
}
function nodes(tree, predicate) {
  const result = []
  const visit = value => {
    if (!value || typeof value !== 'object') return
    if (predicate(value)) result.push(value)
    for (const child of value.children ?? []) visit(child)
  }
  visit(tree); return result
}
const documentId = 'a'.repeat(64)
if (process.argv[2] === '--open') {
  const shipped = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const mapDeclaration = /const readerById = React\.useMemo\(\(\) => \{[\s\S]*?\}, \[readerBlocks\]\)/
  if (!mapDeclaration.test(shipped) || (shipped.match(/readerById\.get\(line\.id\)/g) ?? []).length !== 2) throw new Error('Reviewed control sites changed; update diagnostic explicitly')
  const control = shipped.replace(mapDeclaration, 'const readerById = null')
    .replaceAll('readerById.get(line.id)', 'readerBlocks.find(item => item.id === line.id)')
  if (control === shipped || control.includes('readerById.get(line.id)')) throw new Error('Control replacement did not match')
  const report = { node: process.version, scope: 'First PaperPanel render after actual /reader completion; excludes factory evaluation, requests, React child rendering and DOM. Control restores two per-row find calls and removes added Map in memory only. First-data memo computations are cold in both.', results: [] }
  for (const count of [340, 3000]) {
    const blocks = Array.from({ length: count }, (_, index) => ({ id: 'b' + index, type: 'para', page: 1 + Math.floor(index / 12), sourceText: ('Synthetic description ' + index + '. ').repeat(12), zh: ('合成说明 ' + index + '。').repeat(12) }))
    const samples = { current: [], control: [] }
    for (let i = 0; i < 9; i++) {
      for (const variant of i % 2 ? ['control', 'current'] : ['current', 'control']) {
        const React = runtime()
        let definition
        const fakeWindow = { __ModuleLoader__: { load: value => { definition = value } } }
        const fakeDocument = { createElement: () => ({ dataset: {}, style: {}, remove() {} }), head: { appendChild() {} } }
        new Function('window', 'document', variant === 'current' ? shipped : control)(fakeWindow, fakeDocument)
        const client = definition.factory(name => name === 'react' ? React : name === '@deepseek-ai/dsh-client-ui-model-selection/client' ? { apply(ctx) { ctx.inject(['slots', 'modelDirectories'], scope => scope.slots.register({}, () => null)) } } : createPrimitivesStub())
        const oldFetch = globalThis.fetch
        globalThis.fetch = async url => ({ ok: true, json: async () => String(url).includes('/reader?') ? { document: { id: documentId }, blocks } : {} })
        const { render } = mountPaperPanel(client, React)
        client.openPaperInPanel(documentId)
        await new Promise(resolve => setTimeout(resolve, 0))
        const start = performance.now(); const tree = render(); samples[variant].push(performance.now() - start)
        if (nodes(tree, node => node.props?.className?.split(' ').includes('paper-reader-block')).length !== count) throw new Error('Incomplete first render')
        globalThis.fetch = oldFetch
      }
    }
    report.results.push({ blocks: count, ...Object.fromEntries(Object.entries(samples).map(([variant, ms]) => [variant, { ms, medianMs: ms.toSorted((a, b) => a - b)[4] }])) })
  }
  writeFileSync(join(runtimeRoot, 'paper-client-open-perf.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}
const result = { node: process.version, platform: process.platform, scope: 'Actual PaperPanel component-function CPU only; MarkdownText children remain unevaluated; effects disabled; memo hook dependencies preserved.', samples: [] }
for (const count of [340, 1200, 3000]) {
  const React = runtime()
  const blocks = Array.from({ length: count }, (_, index) => ({
    id: `b${index}`, type: index % 30 === 0 ? 'heading' : 'para', level: 1, page: 1 + Math.floor(index / 12),
    sourceText: `Synthetic paragraph ${index}: A fixed generated description of memory tracking and evaluation. `.repeat(4),
    zh: `合成段落 ${index}：固定生成的记忆跟踪与评估说明。`.repeat(4),
  }))
  const body = { document: { id: documentId, pdfName: 'synthetic.pdf' }, blocks, marks: [], threads: [], stats: {} }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => ({ ok: true, json: async () => String(url).includes('/reader?') ? body : {} })
  const { client } = loadClient(React, createPrimitivesStub(), { getSelection: () => ({ toString: () => '合成段落', rangeCount: 0 }) })
  const { render } = mountPaperPanel(client, React)
  client.openPaperInPanel(documentId)
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = render()
  const blockNode = nodes(tree, node => node.props?.['data-block-id'] === 'b1')[0]
  if (!blockNode) throw new Error('Reader not opened')
  blockNode.props.onMouseUp({ currentTarget: { getAttribute: () => 'b1', textContent: blocks[1].zh } })
  tree = render()
  const textarea = () => nodes(tree, node => node.type === 'textarea' && node.props.placeholder === '输入文字…')[0]
  if (!textarea()) throw new Error('Selection input not reached')
  const elapsed = []
  for (let sample = 0; sample < 10; sample++) {
    textarea().props.onChange({ target: { value: `note-${sample}` } })
    React.resetCount()
    const start = performance.now(); tree = render(); const ms = performance.now() - start
    if (sample > 0) elapsed.push(ms)
  }
  let comparisons = 0
  const realFind = Array.prototype.find
  Array.prototype.find = function(predicate, receiver) { return realFind.call(this, (value, index, array) => { comparisons++; return predicate.call(receiver, value, index, array) }) }
  React.resetCount()
  try { tree = render() } finally { Array.prototype.find = realFind }
  result.samples.push({ blocks: count, characters: blocks.reduce((sum, b) => sum + b.sourceText.length + b.zh.length, 0), generatedElementsPerRender: React.count(), arrayFindPredicateCallsPerRender: comparisons, ms: elapsed, medianMs: elapsed.toSorted((a, b) => a - b)[Math.floor(elapsed.length / 2)] })
  globalThis.fetch = originalFetch
}
const path = process.argv[2] ? resolve(process.argv[2]) : join(runtimeRoot, 'paper-client-perf-current.json')
writeFileSync(path, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
