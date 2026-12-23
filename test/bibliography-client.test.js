import assert from 'node:assert/strict'
import test from 'node:test'
import { createReactStub, loadClient, stubClientFetch } from './helpers.mjs'

function nodes(tree) {
  if (!tree || typeof tree !== 'object') return []
  return [tree, ...(tree.children ?? []).flatMap(nodes)]
}
const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && text(node) === label)
const field = (tree, label) => nodes(tree).find(node => node.props?.['aria-label'] === label)

test('import dialog previews before commit and invalidates confirmation when the source changes', async t => {
  const React = createReactStub(), { client } = loadClient(React)
  let changed = 0
  const calls = stubClientFetch(t, { '/bibliography-import': body => ({ ok: true, notice: body.dryRun ? '预览' : '已导入',
    importReport: { dryRun: body.dryRun, total: 1, imported: 1, updated: 0, unchanged: 0, rows: [{ index: 1, title: 'Imported', action: 'import', documentId: 'a'.repeat(64) }], failures: [] } }) })
  const render = () => React.render(client.BibliographyDialog, { mode: 'import', collectionId: 'research', onChanged: () => { changed++ }, onClose() {} })
  let tree = render()
  field(tree, '书目内容').props.onChange({ target: { value: '@article{a,title={Imported}}' } })
  tree = render()
  await button(tree, '预览导入').props.onClick()
  tree = render()
  assert.equal(calls[0].body.dryRun, true)
  assert.equal(calls[0].body.collectionId, 'research')
  assert.equal(button(tree, '确认导入').props.disabled, false)
  field(tree, '书目内容').props.onChange({ target: { value: '@article{b,title={Changed}}' } })
  tree = render()
  assert.equal(button(tree, '确认导入'), undefined)
  await button(tree, '预览导入').props.onClick()
  tree = render()
  await button(tree, '确认导入').props.onClick()
  assert.equal(calls.at(-1).body.dryRun, false)
  assert.equal(changed, 1)
})

test('export dialog generates the selected format and exposes the actual download URL', async t => {
  const React = createReactStub(), { client } = loadClient(React)
  const url = '/api/dsh-paper/export?file=' + 'b'.repeat(64) + '.ris'
  const calls = stubClientFetch(t, { '/bibliography-export': () => ({ format: 'ris', text: 'TY  - JOUR\nER  -', url }) })
  const render = () => React.render(client.BibliographyDialog, { mode: 'export', documentIds: ['a'.repeat(64)], onClose() {} })
  let tree = render()
  // 下拉已是宿主 Menu（D212）：先点触发按钮，再从浮层里挑一项，不再是原生 <select> 的 onChange。
  field(tree, '导出格式').props.onClick()
  const item = nodes(render()).find(node => node.props?.role === 'menuitem' && text(node) === 'RIS')
  assert.ok(item, '导出格式下拉要能展开出 RIS')
  item.props.onClick()
  tree = render()
  await button(tree, '生成导出').props.onClick()
  tree = render()
  assert.equal(calls[0].body.format, 'ris')
  assert.equal(nodes(tree).find(node => node.type === 'a').props.href, url)
  assert.match(text(field(tree, '导出预览')), /TY  - JOUR/)
})

test('styles dialog uses narrow-safe field rows while keeping the shared paper-dialog class', async t => {
  const React = createReactStub(), { client } = loadClient(React)
  stubClientFetch(t, { '/citation-styles': () => ({ selected: 'gbt', installed: { key: 'gbt' }, locale: 'zh-CN',
    styles: [{ key: 'gbt', title: 'China National Standard GB/T 7714-2015 (numeric)' }], locales: ['zh-CN'] }) })
  const render = () => React.render(client.BibliographyDialog, { mode: 'styles', onClose() {} })
  render()
  await button(render(), '刷新样式列表').props.onClick()
  for (let i = 0; i < 5 && !field(render(), 'CSL 样式'); i++) await new Promise(resolve => setImmediate(resolve))
  const tree = render()
  const nodesList = nodes(tree)
  const backdrop = nodesList.find(node => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes('paper-dialog-backdrop'))
  assert.ok(backdrop?.props.className.split(/\s+/).includes('paper-biblio-backdrop'))
  const section = nodesList.find(node => node.props?.role === 'dialog')
  assert.equal(section?.props.className, 'paper-dialog', '保留通用 paper-dialog 精确类名，兼容弹窗辅助查询')
  const label = nodesList.find(node => node.props?.className === 'paper-biblio-label' && text(node) === 'CSL 样式')
  assert.ok(label, 'CSL 样式标签包在独立 span 里，不做会被挤压逐字换行的裸 flex 文本')
  assert.ok(field(tree, 'CSL 样式'))
})
