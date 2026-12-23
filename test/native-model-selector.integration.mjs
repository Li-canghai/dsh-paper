// Real released ModelSelect bundle + React DOM, through the paper settings adapter.
// Design-system components are local doubles; the Session catalog service is not instantiated.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { loadClient } from './helpers.mjs'

const local = createRequire(import.meta.url)
const fixture = key => process.env[key] === undefined ? local : createRequire(pathToFileURL(resolve(process.env[key], 'package.json')))
const host = fixture('DSH_PAPER_HOST_FIXTURE')
const ui = fixture('DSH_PAPER_UI_FIXTURE')
const React = ui('react')
const { JSDOM } = ui('jsdom')
const h = React.createElement
const icon = () => h('span', { 'aria-hidden': true })
const primitives = {
  IconCheckOutlineRegular: icon, IconChevronDownOutlineRegular: icon, IconChevronRightOutlineRegular: icon,
  IconCloseFillRegular: icon, IconDataOutlineRegular: icon, IconWarningOutlineRegular: icon,
  StateDot: icon, Tag: ({ children }) => h('span', null, children),
  MenuSurface: ({ children, ...props }) => h('div', props, children),
  MenuGroup: ({ children }) => h('div', null, children),
  Input: props => h('input', props),
  Toast: ({ children }) => h('span', null, children),
  observeStickyMenuGroups: () => () => {},
  MarkdownText: ({ text }) => h('div', null, text),
}
const modelModule = '@deepseek-ai/dsh-client-ui-model-selection'
const modules = {
  '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
  '@deepseek-ai/dsh-client-store': { createSnapshotStore() { throw new Error('Unexpected session catalog construction in profile settings') } },
  '@deepseek-ai/cordis': host('@deepseek-ai/cordis'),
  react: React,
  'react/jsx-runtime': ui('react/jsx-runtime'),
}
const publishedVersion = host(modelModule + '/package.json').version

test('published host ' + publishedVersion + ': native settings ModelSelect renders and selects a model', async t => {
  const dom = new JSDOM('<div id="root"></div>')
  // JSDOM has no layout/scroll engine; the host invokes this after focus moves.
  dom.window.Element.prototype.scrollIntoView = () => {}
  const saved = new Map()
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  let root
  t.after(async () => {
    if (root) await React.act(async () => { root.unmount(); await Promise.resolve() })
    dom.window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  })
  let definition
  new Function('window', readFileSync(host.resolve(modelModule + '/client'), 'utf8'))({
    __ModuleLoader__: { load: value => { definition = value } },
  })
  const native = definition.factory(name => {
    assert.ok(name in modules, 'unexpected host client module ' + name)
    return modules[name]
  })
  const { client } = loadClient(React, primitives, {}, { [modelModule + '/client']: native })
  const { createRoot } = ui('react-dom/client')
  root = createRoot(document.getElementById('root'))
  const picks = []
  const Portal = ({ children }) => children
  const providers = [{ id: 'fixture', name: 'Fixture', models: [
    { id: 'first', name: 'First model' },
    { id: 'second', name: 'Second model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
  ] }]
  const props = {
    providers, failures: [], current: { provider: 'fixture', model: 'first' }, busy: false, status: 'ready', error: '',
    onPick: async selection => { picks.push(selection) }, onReload: async () => {},
    useMobile: () => false, useDocumentPortal: () => Portal,
  }
  await React.act(async () => { root.render(h(client.ModelPicker, props)); await Promise.resolve() })
  const button = document.querySelector('button[aria-haspopup="menu"]')
  assert.ok(button, 'native selector should render its trigger')
  assert.match(button.textContent, /First model/)
  await React.act(async () => { button.click(); await Promise.resolve() })
  const rootMenu = document.querySelector('[data-model-menu]')
  assert.ok(rootMenu, 'native selector should open its menu')
  await React.act(async () => { rootMenu.querySelector('button[role="menuitem"]').click(); await Promise.resolve() })
  const choice = document.querySelector('[data-model-id="second"]')?.closest('button')
  assert.ok(choice, 'native selector should expose the second model')
  await React.act(async () => { choice.click(); await Promise.resolve() })
  assert.deepEqual(picks, [{ provider: 'fixture', model: 'second' }])
  assert.match(button.textContent, /Second model/)
  await React.act(async () => { button.click(); await Promise.resolve() })
  const effortMenu = document.querySelector('[data-model-menu]')
  assert.ok(effortMenu)
  const effortCell = [...effortMenu.querySelectorAll('button[role="menuitem"]')].at(-1)
  assert.ok(effortCell)
  await React.act(async () => { effortCell.click(); await Promise.resolve() })
  const high = [...document.querySelectorAll('[data-model-menu] button')].find(node => node.textContent.trim() === 'High')
  assert.ok(high, 'native selector should expose the declared high effort')
  await React.act(async () => { high.click(); await Promise.resolve() })
  assert.deepEqual(picks, [
    { provider: 'fixture', model: 'second' },
    { provider: 'fixture', model: 'second', reasoningEffort: 'high' },
  ])
  assert.match(button.textContent, /High/)
})
