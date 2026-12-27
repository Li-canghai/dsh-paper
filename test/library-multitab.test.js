import assert from 'node:assert/strict'
import test from 'node:test'
import { createReactStub, loadClient, mountPaperPanel, stubClientFetch, seedStoredDocument, tempRoot } from './helpers.mjs'
import { API_BASE, apply } from '../lib/index.js'
import { itemPathOf, readItem, writeItem } from '../lib/library.js'
import { PaperRepository } from '../lib/storage.js'
const A = 'a'.repeat(64), B = 'b'.repeat(64)
const address = id => 'dsh-resource://paper/' + id
const find = (node,predicate) => !node || typeof node !== 'object' ? [] : [ ...(predicate(node)?[node]:[]), ...(node.children ?? []).flatMap(child => find(child,predicate)) ]
const settle = () => new Promise(resolve => setTimeout(resolve,0))

test('双击按论文资源地址打开独立页签；同篇使用相同地址；设置可回到单页签',async t=>{
  const React=createReactStub(),{client}=loadClient(React),opened=[],tabs=[]
  let View,face,multiple=true
  stubClientFetch(t,{
    '/library':()=>({library:{collections:[],savedSearches:[],tagColors:[]},items:[A,B].map(id=>({documentId:id,title:id===A?'论文甲':'论文乙',item:{status:'unread',tags:[]}}))}),
    '/settings':()=>({settings:{readerMultipleTabs:multiple}}),
  })
  client.apply({effect(fn){return fn()},sidebarRightTabs:{register(def){tabs.push(def)}},layout:{openRightbar(){}},sidebarRight:{registerCloseHandler(){return ()=>{}},openResource(uri,options){opened.push({uri,options})},openTab(kind,options){opened.push({kind,options})}},slots:{inject(_,fn){return fn()},register(def,component){if(def.name==='conversation.view'){View=component;face=def.inject('session-1')}return ()=>{}}}})
  const render=()=>React.render(View,face)
  render();await client.loadLibraryView()
  const row=()=>find(render(),node=>node.props?.className?.split(' ').includes('paper-lib-row'))[0]
  await row().props.onDoubleClick()
  client.bridgeSet({mode:'library'});await row().props.onDoubleClick()
  assert.equal(opened[0].uri,address(A));assert.equal(opened[1].uri,address(A))
  assert.equal(tabs[0].keepMounted,true)
  assert.equal(tabs[0].title(address(A)),'论文甲')
  assert.equal(find(render(),node=>node.children?.[0]==='打开论文').length,0)
  client.bridgeSet({mode:'library'});multiple=false;await row().props.onDoubleClick()
  assert.deepEqual(opened.at(-1),{kind:'dsh-paper',options:{params:{documentId:A}}})
})

test('恢复页签从持久资源地址加载自己的论文，后台页签不会改写当前原页',async t=>{
  const React=createReactStub(),{client}=loadClient(React)
  const {Panel}=mountPaperPanel(client,React)
  const calls=stubClientFetch(t,{
    '/reader':()=>({document:{pdfName:'恢复的论文'},blocks:[{id:'b1',type:'para',page:4,sourceText:'text',zh:'译文'}],progress:{block:'b1',ratio:0.5}}),
  })
  const effects=[]
  React.useEffect=(fn,deps)=>{if(deps?.[0]===A||deps?.[0]===B)effects.push(fn)}
  const renderRestored=(id,visible,Wrapper=Panel)=>React.render(Wrapper,{sessionId:'s',useSessions:selector=>selector({byId:{}}),useProjection:(_key,select)=>select(undefined),useTabInfo:()=>({sidebar:{expanded:true},tab:{contentId:address(id),visible,navigation:{address:address(id)}}})})
  client.bridgeSet({documentId:B,page:9,mode:'reader'})
  renderRestored(A,false)
  for(const effect of effects.splice(0))effect()
  await settle();await settle()
  assert.ok(calls.some(call=>call.path==='/reader'))
  assert.equal(calls.find(call=>call.path==='/open').body.documentId,A)
  assert.equal(client.bridgeSnapshot().documentId,B)
  assert.equal(client.bridgeSnapshot().page,9,'后台恢复不能覆盖前台页码')
  // A fresh component lifetime represents a restored body; no module bridge or params are needed.
  function FreshPanel(props){return Panel(props)}
  renderRestored(A,true,FreshPanel)
  for(const effect of effects.splice(0))effect()
  await settle();await settle()
  assert.equal(client.bridgeSnapshot().documentId,A)
  assert.equal(client.bridgeSnapshot().page,4)
})

test('新库多页签按资源恢复，单页签复用；隐藏页签不读取正文或再次触发翻译', async t => {
  const React = createReactStub(), { client } = loadClient(React), opened = []
  let face, Panel, multiple = true
  const calls = stubClientFetch(t, { '/settings': () => ({ settings: { readerMultipleTabs: multiple } }),
    '/next-window': (_, query) => ({ documentId: A, version: 5, blocks: (query.get('block') ? [query.get('block')] : ['b1', 'b2'])
      .map(id => ({ id, sourceText: 'Tree', zh: '树' })), headings: [], total: 2, offset: query.has('block') ? 1 : 0, marks: [], threads: [] }) })
  client.apply({ effect(fn) { return fn() }, sidebarRightTabs: { register() {} }, layout: { openRightbar() {} },
    sidebarRight: { registerCloseHandler() {}, openResource(uri, options) { opened.push({ uri, options }) },
      openTab(kind, options) { opened.push({ kind, options }) } },
    slots: { inject(_, fn) { return fn() }, register(def, component) {
      if (def.name === 'conversation.view') face = def.inject('s')
      if (def.key === 'dsh-paper' && def.name === 'sidebar.right.pane.tab') Panel = component
      return () => {}
    } } })
  const next = { storageNext: '1', block: 'b1' }
  await face.openTranslations(A, next)
  assert.equal(opened[0].uri, address(A) + '?storageNext=1')
  multiple = false
  await face.openTranslations(B, next)
  assert.deepEqual(opened[1], { kind: 'dsh-paper', options: { params: { documentId: B, ...next } } })
  await face.openTranslations(A, next, () => false)
  assert.equal(opened.length, 2)
  const render = (visible, navigation, sessionId = 's') => React.render(Panel, { sessionId,
    useSessions: () => assert.fail('legacy session subscription'), useProjection: () => assert.fail('legacy projection'),
    useTabInfo: () => ({ tab: { visible, navigation } }) })
  const single = render(true, opened[1].options)
  assert.equal(single.props.target.documentId, B)
  const effects = []
  let layout
  React.useLayoutEffect = fn => { layout = fn }
  React.useEffect = (fn, deps) => { if (deps?.[0] === A || deps?.[1]?.documentId === A) effects.push(fn) }
  const resource = { address: opened[0].uri }
  assert.equal(render(false, resource), null)
  assert.deepEqual(effects, [])
  const view = render(true, resource)
  assert.equal(view.props.translationTab, true)
  assert.equal(view.props.target.documentId, A)
  React.render(view.type, view.props)
  const cleanup = effects.splice(0).map(fn => fn())
  await settle()
  assert.deepEqual(calls.filter(call => call.path !== '/settings').map(call => call.path), ['/next-window'])
  const reader = React.render(view.type, view.props)
  const region = find(reader, n => n.props?.role === 'region')[0]
  const node = { scrollTop: 100, scrollHeight: 400, clientHeight: 200, getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [{ dataset: { nextBlock: 'b2' }, getBoundingClientRect: () => ({ top: -10, bottom: 10 }) }] }
  region.props.ref.current = node
  node.focus = () => assert.fail('右栏不能抢走焦点')
  layout()
  node.scrollTop = 100
  region.props.onScroll({ currentTarget: node })
  assert.equal(render(false, resource), null)
  for (const dispose of cleanup) dispose?.()
  React.unmount(view.type)
  effects.length = 0
  const resumed = render(true, resource)
  React.render(resumed.type, resumed.props)
  for (const fn of effects.splice(0)) fn()
  await settle()
  assert.equal(new URLSearchParams(calls.at(-1).query).get('block'), 'b2')
  assert.deepEqual(calls.filter(call => call.path !== '/settings').map(call => call.path), ['/next-window', '/next-window'])
  assert.equal(render(true, resource, 'other').props.target.cursor.block, undefined)
  assert.equal(render(true, { ...resource, params: { block: 'hit' } }).props.target.block, 'hit')
})

test('新宿主实例保留多页签设置和各论文独立阅读进度',async t=>{
  const root=tempRoot(t)
  const first=await seedStoredDocument(root,{pdfName:'a.pdf',pdfBytes:'%PDF-1.7 a',contentList:[{type:'text',text:'A',page_idx:0}]})
  const repo=new PaperRepository(root+'/runtime')
  const raw=(await repo.snapshot()).documents[first.documentId]
  const path=itemPathOf(root+'/runtime',raw)
  await writeItem(path,{status:'reading',progress:{ratio:0.6,block:'b1',at:'2026-10-14T00:00:00Z'},tags:['saved']})
  async function host(){
    const routes=new Map()
    apply({logger:{info(){},warn(){},error(){}},get(){},on(){return ()=>{}},inject(names,cb){if(names.includes('connection'))cb({connection:{fetch:{register(route){routes.set(route.path,route)}}}})}},{runtimeDir:root+'/runtime'})
    return (route,body)=>routes.get(API_BASE+route).fetch(new Request('http://127.0.0.1'+API_BASE+route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}))
  }
  const before=await host()
  assert.equal((await before('/settings',{readerMultipleTabs:true})).status,200)
  const after=await host()
  assert.equal((await (await after('/settings')).json()).settings.readerMultipleTabs,true)
  assert.equal((await readItem(path)).progress.block,'b1')
  assert.deepEqual((await readItem(path)).tags,['saved'])
  assert.equal((await after('/settings',{readerMultipleTabs:'yes'})).status,400)
})
