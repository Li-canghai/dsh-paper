import assert from 'node:assert/strict'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'

const url = file => pathToFileURL(new URL('../lib/' + file, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href

/** Run the probe in a fresh module graph; the worker is always terminated even on timeout. */
async function probe(timeoutMs = 10000) {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const { registerHooks } = require('node:module')
    const loaded = []
    registerHooks({ resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context)
      loaded.push({ specifier, url: String(result.url || '') })
      return result
    } })
    const snapshot = () => ({ loaded: [...loaded], cache: Object.keys(require.cache) })
    ;(async () => {
      try {
        await import(workerData.index)
        const afterIndex = snapshot()
        const exp = await import(workerData.exportModule)
        const afterExportImport = snapshot()
        exp.exportHtml({ document: { id: 'd', pdfName: 'p.pdf' }, blocks: [{ id: 'p1-p1', type: 'para', page: 1, sourceText: 'plain text' }], marks: [], threads: [], assets: {} })
        const afterPlainExport = snapshot()
        exp.exportHtml({ document: { id: 'd', pdfName: 'p.pdf' }, blocks: [{ id: 'p1-e1', type: 'math', page: 1, sourceText: 'x^2', math: { tex: 'x^2', tag: '' } }], marks: [], threads: [], assets: {} })
        const afterMathExport = snapshot()
        const styles = await import(workerData.styles)
        const afterStylesImport = snapshot()
        styles.describeStyle('<style xmlns="http://purl.org/net/xbiblio/csl"><info><id>http://example.com/test</id><title>Test</title></info><citation><layout/></citation></style>')
        const afterDescribeStyle = snapshot()
        parentPort.postMessage({ ok: true, afterIndex, afterExportImport, afterPlainExport, afterMathExport, afterStylesImport, afterDescribeStyle })
      } catch (error) { parentPort.postMessage({ ok: false, error: error?.stack || String(error) }) }
    })()
  `, { eval: true, workerData: { index: url('index.js'), exportModule: url('export.js'), styles: url('citation-styles.js') } })
  let timer
  try {
    return await Promise.race([
      new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lazy dependency probe timed out')), timeoutMs) }),
    ])
  } finally { clearTimeout(timer); await worker.terminate() }
}

const names = ['katex', '@xmldom/xmldom', 'https-proxy-agent', 'socks']
const touched = (snapshot, name) => snapshot.loaded.some(entry => entry.specifier === name || entry.url.includes('/node_modules/' + name + '/')) || snapshot.cache.some(path => path.replaceAll('\\', '/').includes('/node_modules/' + name + '/'))

test('入口与普通导出不急切加载 KaTeX、xmldom 或代理库；首次使用时才加载', async () => {
  const result = await probe()
  assert.equal(result.ok, true, result.error)
  for (const name of names) assert.equal(touched(result.afterIndex, name), false, 'index eagerly loaded ' + name)
  for (const phase of ['afterExportImport', 'afterPlainExport']) {
    for (const name of names) assert.equal(touched(result[phase], name), false, phase + ' eagerly loaded ' + name)
  }
  for (const name of ['@xmldom/xmldom', 'https-proxy-agent', 'socks']) assert.equal(touched(result.afterStylesImport, name), false, 'afterStylesImport eagerly loaded ' + name)
  assert.equal(touched(result.afterMathExport, 'katex'), true, 'first formula export loads KaTeX')
  assert.equal(touched(result.afterMathExport, '@xmldom/xmldom'), false)
  assert.equal(touched(result.afterMathExport, 'https-proxy-agent'), false)
  assert.equal(touched(result.afterMathExport, 'socks'), false)
  assert.equal(touched(result.afterDescribeStyle, '@xmldom/xmldom'), true, 'first style description loads xmldom')
  assert.equal(touched(result.afterDescribeStyle, 'https-proxy-agent'), false)
  assert.equal(touched(result.afterDescribeStyle, 'socks'), false)
})
