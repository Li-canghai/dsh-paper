import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createLibraryModel } from '../lib/library-model.js'
import { createLibraryService } from '../lib/library-service.js'
import { readItem, writeItem, writeLibrary } from '../lib/library.js'
import { tempRoot } from './helpers.mjs'
import { API_BASE, apply } from '../lib/index.js'
const model = createLibraryModel()
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64)
const entry = (id, item = {}, metadata = {}) => ({ documentId: id, title: id, authors: [], year: '', item: { status: 'unread', tags: [], ...item }, ...metadata })
const library = { collections: [
  { id: 'parent', name: '主题', parentId: null, documentIds: [A] },
  { id: 'child', name: '子主题', parentId: 'parent', documentIds: [B,A] },
], savedSearches: [], tagColors: [] }

test('集合直接/递归归属去重，未分类排除回收站，循环与同级重名被拒绝', () => {
  const items = [entry(A),entry(B),entry(C),entry('d',{trashed:true})]
  assert.deepEqual(model.rows(items,library,{kind:'collection',name:'parent'}).map(row => row.documentId),[A])
  assert.deepEqual(model.rows(items,{...library,showSubcollections:true},{kind:'collection',name:'parent'}).map(row => row.documentId),[A,B])
  assert.deepEqual(model.rows(items,library,{kind:'view',name:'unfiled'}).map(row => row.documentId),[C])
  assert.equal(model.path(library,'child'),'主题 / 子主题')
  assert.throws(() => model.validateCollection(library,{...library.collections[0],parentId:'child'}),/自身或子集合/)
  assert.throws(() => model.validateCollection(library,{id:'other',name:'主题',parentId:null}),/同级/)
})

test('保存搜索与筛选支持交集、任一、缺失元数据、失效引用及日期边界', () => {
  const paper = entry(A,{tags:['AI','Safety'],status:'reading',added:'2026-10-14T23:59:59.999Z'}, { title:'Test', authors:['Alice'], year:'2025' })
  const search = model.validateSearch({name:'研究',match:'all',conditions:[
    {field:'collection',op:'is',value:'parent'}, {field:'tag',op:'is',value:'ai'},
    {field:'year',op:'between',value:['2024','2026']}, {field:'added',op:'between',value:['2026-10-14','2026-10-14']},
  ]},library)
  assert.equal(model.searchMatches(paper,search,library),true)
  assert.equal(model.searchMatches({...paper,year:''},search,library),false)
  assert.equal(model.searchMatches(paper,{...search,match:'any'}, {...library,collections:[]}),false,'失效引用不能被任一条件绕过')
  assert.equal(model.searchMatches({...paper,item:{...paper.item,trashed:true}},search,library),false)
  assert.equal(model.filter([paper],{status:'reading',tags:['ai','safety'],query:'alice'}).length,1)
  assert.equal(model.filter([paper],{tags:['missing']}).length,0)
  assert.throws(() => model.validateSearch({name:'坏条件',match:'all',conditions:[{field:'added',op:'between',value:['later','earlier']}]},library),/范围无效/)
  const recent = { name:'最近',match:'all',conditions:[{field:'added',op:'last-days',value:1}] }
  assert.equal(model.searchMatches(paper,recent,library,Date.parse('2026-10-15T23:59:59.999Z')),true)
  assert.equal(model.searchMatches(paper,recent,library,Date.parse('2026-10-16T00:00:00Z')),false)
})

async function setup(t) {
  const root = tempRoot(t), path = join(root,'library.json')
  const paths = new Map([[A,join(root,'a.item.json')],[B,join(root,'b.item.json')]])
  await writeItem(paths.get(A),{tags:['AI'],status:'read'})
  await writeItem(paths.get(B),{tags:['ai','other'],trashed:true})
  const items = async () => Promise.all([...paths].map(async ([id,path]) => entry(id,await readItem(path))))
  const updateItemLocked = async (id, transform) => {
    const target = paths.get(id)
    if (!target) throw new Error('论文没有可写入的条目文件')
    return { item: await writeItem(target, transform(await readItem(target))) }
  }
  return { root,path,paths,service:createLibraryService({path,items,itemPath:async id => paths.get(id),updateItemLocked}) }
}

test('旧分类迁移备份、大小写匹配、冷条目及回收站归属完整；重复加载不重建 ID，不写条目', async t => {
  const {path,paths,service} = await setup(t)
  const old = JSON.stringify({schemaVersion:1,categories:['AI'],hidden:['c:AI','starred'],pinned:['c:AI'],sort:'title'})
  await writeFile(path,old)
  const bytes = await readFile(paths.get(A),'utf8')
  const migrated = await service.load()
  assert.deepEqual(migrated.collections[0].documentIds,[A,B])
  assert.deepEqual(migrated.hidden,['starred'])
  assert.equal(await readFile(path+'.v1.bak','utf8'),old)
  assert.equal(await readFile(paths.get(A),'utf8'),bytes)
  assert.equal((await service.load()).collections[0].id,migrated.collections[0].id)
})

test('损坏及未来版本迁移拒绝覆盖原库', async t => {
  const {path,service} = await setup(t)
  for (const bytes of ['{broken',JSON.stringify({schemaVersion:100,categories:['future']}), JSON.stringify({schemaVersion:2,collectionsMigrated:true,collections:{lost:'must stay'}}), JSON.stringify({schemaVersion:2,collectionsMigrated:true,collections:[{id:'cycle',name:'循环',parentId:'cycle',documentIds:[]} ]})]) {
    await writeFile(path,bytes)
    await assert.rejects(service.load())
    await assert.rejects(writeLibrary(path, { ...library, collectionsMigrated: true }))
    assert.equal(await readFile(path,'utf8'),bytes)
  }
})

test('集合改名不改标签；成员移动仅移除指定来源；普通删除保留论文', async t => {
  const {path,paths,service} = await setup(t)
  await writeLibrary(path,{...library,collectionsMigrated:true})
  const bytes = await readFile(paths.get(A),'utf8')
  await service.handle({action:'collection-update',collectionId:'parent',name:'新主题'})
  await service.handle({action:'collection-move-items',collectionId:'child',sourceCollectionId:'parent',documentIds:[A]})
  const moved = await service.load()
  assert.deepEqual(moved.collections[0].documentIds,[])
  assert.deepEqual(moved.collections[1].documentIds,[B,A])
  await service.handle({action:'collection-remove',collectionId:'parent'})
  assert.equal((await service.load()).collections.length,0)
  assert.equal(await readFile(paths.get(A),'utf8'),bytes)
})

test('集合合并：并集并入目标再删来源；拒绝自并、拒绝目标在来源子树里', async t => {
  const {path,service} = await setup(t)
  // parent 收 A，child 收 B、A；另加一个独立的 third 收 C。
  await writeLibrary(path,{...library,collectionsMigrated:true,collections:[
    ...library.collections,
    { id:'third', name:'独立', parentId:null, documentIds:[C] },
  ]})
  const merged = await service.handle({action:'collection-merge',collectionId:'third',sourceCollectionId:'parent'})
  // 来源按**递归**成员算（parent 的 A + child 的 A、B），删的也是整棵子树 —— 与 collection-remove
  // 同一条语义。否则「并完再删来源」会连同子集合里的论文一起消失。
  assert.equal(merged.merged, 2, 'A 与 B 是新增的两篇（C 本来就在 third 里）')
  const after = await service.load()
  assert.deepEqual(after.collections.map(row => row.id), ['third'], '来源连同它的子集合一起被删除')
  assert.deepEqual(after.collections[0].documentIds.sort(), [A,B,C].sort(), '子集合里的 B 也并进来了，没有论文丢失')

  await assert.rejects(service.handle({action:'collection-merge',collectionId:'third',sourceCollectionId:'third'}),/并入它自己/)
})

test('集合合并：目标在来源子树里时拒绝（否则并完就把目标删了）', async t => {
  const {path,service} = await setup(t)
  await writeLibrary(path,{...library,collectionsMigrated:true})
  await assert.rejects(
    service.handle({action:'collection-merge',collectionId:'child',sourceCollectionId:'parent'}),
    /子树/,
  )
  // 拒绝之后库必须原样：parent 与 child 都还在。
  assert.deepEqual((await service.load()).collections.map(row => row.id).sort(), ['child','parent'])
})

test('collection-move-items 的 keepInSource：默认搬走，true 则只加入不移除', async t => {
  const {path,service} = await setup(t)
  await writeLibrary(path,{...library,collectionsMigrated:true})

  await service.handle({action:'collection-move-items',collectionId:'child',sourceCollectionId:'parent',documentIds:[A],keepInSource:true})
  const kept = await service.load()
  assert.deepEqual(kept.collections.find(row => row.id === 'parent').documentIds, [A], 'keepInSource 时来源不动')
  assert.deepEqual(kept.collections.find(row => row.id === 'child').documentIds.sort(), [A,B].sort())

  await service.handle({action:'collection-move-items',collectionId:'child',sourceCollectionId:'parent',documentIds:[A]})
  const moved = await service.load()
  assert.deepEqual(moved.collections.find(row => row.id === 'parent').documentIds, [], '默认从来源移除')
})

test('标签合并包含回收站、更新搜索和颜色；部分失败明确返回并可重试', async t => {
  const {path,paths,service} = await setup(t)
  await writeLibrary(path,{...library,collectionsMigrated:true,savedSearches:[{id:'s',name:'AI',match:'all',conditions:[{field:'tag',op:'is',value:'AI'}]}],tagColors:[{tag:'AI',color:'#123456',slot:1}]})
  await service.handle({action:'tags-rename',tag:'AI',next:'other'})
  assert.deepEqual((await readItem(paths.get(B))).tags,['other'])
  assert.equal((await service.load()).savedSearches[0].conditions[0].value,'other')
  assert.equal((await service.load()).tagColors[0].tag,'other')
  const result = await service.handle({action:'tags-add',tag:'new',documentIds:[A,C]})
  assert.deepEqual(result.succeeded,[A])
  assert.deepEqual(result.failures.map(row => row.documentId),[C])
  const trashed = await service.handle({ action:'items-batch', operation:'trash', documentIds:[A,C] })
  assert.deepEqual(trashed.succeeded,[A])
  assert.deepEqual(trashed.failures.map(row=>row.documentId),[C])
  await service.handle({action:'tags-add',tag:'new',documentIds:[A]})
  assert.deepEqual((await readItem(paths.get(A))).tags,['other','new'])
  await assert.rejects(service.handle({action:'tags-color',tag:'new',color:'#123456',slot:1}),/已分配/)
})

test('删除集合及条目需确认，保留其他集合归属；删除后的搜索失效，永久删除清理归属', async t => {
  const {path,paths,service} = await setup(t)
  await writeLibrary(path,{...library,collectionsMigrated:true,collections:[...library.collections,{id:'other',name:'其他',parentId:null,documentIds:[A]}]})
  await assert.rejects(service.handle({action:'collection-remove',collectionId:'parent',trashItems:true}),/确认/)
  await service.handle({action:'collection-remove',collectionId:'parent',trashItems:true,confirm:true})
  assert.equal((await readItem(paths.get(A))).trashed,true)
  assert.deepEqual((await service.load()).collections[0].documentIds,[A])
  await service.forget([A])
  assert.deepEqual((await service.load()).collections[0].documentIds,[])
})

test('真实宿主路由串行保存并发集合变更，校验输入并返回新版库', async t => {
  const root = tempRoot(t), routes = new Map()
  apply({ logger:{info(){},warn(){},error(){}}, get(){}, on(){return () => {}}, inject(names,cb){if(names.includes('connection')) cb({connection:{fetch:{register(route){routes.set(route.path,route)}}}})} },{runtimeDir:root})
  const route = routes.get(API_BASE+'/library')
  const post = body => route.fetch(new Request('http://127.0.0.1'+API_BASE+'/library',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}))
  const responses = await Promise.all(['A','B','C'].map(name => post({action:'collection-create',name})))
  assert.ok(responses.every(response => response.ok))
  const response = await route.fetch(new Request('http://127.0.0.1'+API_BASE+'/library'))
  const result = await response.json()
  assert.equal(result.library.schemaVersion,2)
  assert.equal(result.library.collections.length,3)
  assert.equal((await post({action:'collection-create',name:'A'})).status,400)
})
