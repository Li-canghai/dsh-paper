import assert from 'node:assert/strict'
import test from 'node:test'
import { createPrimitivesStub, createReactStub, loadClient, mountPaperPanel } from './helpers.mjs'

const MODEL_SELECTION = '@deepseek-ai/dsh-client-ui-model-selection/client'

/** The published DSH ModelSelect calls both framework hooks as it renders. */
function modelSelectionFixture(render) {
  return {
    apply(ctx) {
      ctx.inject(['slots', 'modelDirectories'], ({ slots }) => {
        slots.inject('conversation.input.model', () => slots.register({ name: 'conversation.input.model' }, render))
      })
    },
  }
}

function findElement(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = findElement(child, predicate)
    if (found !== undefined) return found
  }
}

test('设置页把宿主提供的响应式和 portal hooks 传给 ModelSelect', async () => {
  const React = createReactStub()
  const Portal = () => null
  const owner = { useMobile: () => true, useDocumentPortal: () => Portal }
  const noEntry = React.createElement('small', {}, '原生回退')
  function HostModelSelect(props) {
    assert.equal(props.useMobile, owner.useMobile)
    assert.equal(props.useDocumentPortal, owner.useDocumentPortal)
    assert.equal(props.useMobile(), true)
    assert.equal(props.useDocumentPortal(), Portal)
    assert.equal(props.useProjection('agentTeam', team => team?.enabled === true), false)
    assert.equal(props.renderSlot('conversation.input.model.label', {}, { fallback: noEntry }), noEntry)
    assert.equal(props.renderSlot('conversation.input.model.suffix', {}), null)
    return React.createElement('button', {}, '原生模型选择器')
  }
  const { client } = loadClient(React, createPrimitivesStub(), {}, { [MODEL_SELECTION]: modelSelectionFixture(HostModelSelect) })
  const { cards } = mountPaperPanel(client, React)
  const shell = cards.find(card => card.registration.name === 'settings.section').component
  const render = node => React.render(node.type, node.props)
  const preview = React.render(shell, owner)
  const tab = findElement(preview, node => node.props?.['data-tab'] === 'translate')
  assert.ok(tab)
  tab.props.onClick()
  const translate = findElement(React.render(shell, owner), node => node.props?.key === 'translate' && node.props?.section === 'translate')
  assert.ok(translate)
  const effects = []
  React.useEffect = callback => { effects.push(callback) }
  const ready = {
    ...translate,
    props: {
      ...translate.props,
      api: { load: async () => ({}), models: async () => ({ providers: [], failures: [], default: null }) },
    },
  }
  render(ready)
  assert.ok(effects.length >= 1, 'rendering the settings card must register its load effects')
  for (const effect of effects) effect()
  await Promise.resolve()
  const picker = findElement(render(ready), node => node.type === client.ModelPicker)
  assert.ok(picker)
  const wrapper = render(render(picker))
  const select = findElement(wrapper, node => node.type === HostModelSelect)
  assert.ok(select)
  assert.equal(render(select).children[0], '原生模型选择器')
})

test('文献库导航图标使用与设置页相同的分区 id，按宿主尺寸渲染', () => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  const section = cards.find(card => card.registration.name === 'settings.section')
  const icon = cards.find(card => card.registration.name === 'settings.section.icon')
  assert.ok(icon)
  assert.equal(icon.registration.id, section.registration.id)
  const tree = React.render(icon.component, { size: 18, active: true })
  assert.equal(tree.type, 'svg')
  assert.equal(tree.props.width, 18)
  assert.equal(tree.props.height, 18)
  assert.equal(tree.props['aria-hidden'], true)
})
