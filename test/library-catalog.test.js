import assert from 'node:assert/strict'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { join } from 'node:path'
import { createLibraryCatalog } from '../lib/library-catalog.js'
import { tempRoot } from './helpers.mjs'

function id(number) { return number.toString(16).padStart(64,'0') }
async function fixture(t) {
  const root=tempRoot(t,'dsh-paper-catalog-')
  const docs=Array.from({length:10000},(_,number)=>({id:id(number),pdfName:'Paper '+String(number).padStart(5,'0')}))
  let builds=0
  const catalog=createLibraryCatalog({root,documents:async()=>docs,
    library:async()=>({collections:[]}),
    entry:{
      library:async()=>({collections:[]}),
      metadata:raw=>({itemPath:'',readDocument:{markdownPath:''},identity:{pdfName:raw.pdfName}}),
      read:async raw=>{builds++;return {documentId:raw.id,pdfName:raw.pdfName,title:raw.pdfName,authors:[],year:'2024',markdownPath:'',readable:true,available:true,sourceDir:'root',bibliography:{},item:{added:'2025-01-01',status:'unread',tags:numberTags(raw.id)}}},
    },
    contexts:{}
  })
  function numberTags(value) { return ['tag-'+value.slice(0,2)] }
  return {catalog,root,builds:()=>builds,docs}
}

test('Catalog pages 10000 entries without rematerialization and recognizes source identity changes', async t => {
  const {catalog,root,builds,docs}=await fixture(t)
  const first=await catalog.view({limit:20,offset:0,order:'title'})
  assert.equal(first.items.length,20,'普通单页不应读全部论文')
  assert.equal(first.total,10000)
  assert.equal(first.paged,true)
  assert.equal(builds(),10000)
  const {DatabaseSync}=await import('node:sqlite')
  // 投影落的是**单层** JSON：双重编码会让签名永远匹配不上，每次分页全库重建。
  const probe=new DatabaseSync(join(root,'index','catalog.sqlite'))
  const stored=probe.prepare('SELECT identity,signature FROM papers LIMIT 1').get()
  probe.close()
  assert.deepEqual(JSON.parse(stored.signature),{item:'missing',markdown:'missing'},'签名必须是单层 JSON，不能是 JSON 字符串再被 stringify 一次')
  assert.deepEqual(JSON.parse(stored.identity),{pdfName:'Paper 00000'})
  const second=await catalog.view({limit:20,offset:200,order:'title'})
  assert.equal(builds(),10000,'连续分页不得重复构建全部摘要')
  assert.equal(second.items.length,20)
  assert.equal(second.total,10000)
  const changed=docs.shift()
  await catalog.invalidate()
  const removed=await catalog.view({limit:20,offset:0,order:'title'})
  assert.equal(removed.total,9999)
  assert.equal(removed.items.length,20)
  assert.notEqual(removed.items[0].documentId,changed.id)
  const seededTag=await catalog.view({query:'tag',limit:50})
  assert.ok(seededTag.items.every(entry=>entry.item.tags.some(tag=>!tag.includes('unknown'))))
  await catalog.stop()
})
/**
 * 盘上那份投影读不出来时，必须是**自愈**而不是 500。
 *
 * 🔴 这不是防御性编程：投影是纯派生缓存（真源是 library.json 与逐篇 .item.json），
 * 而它新增在 /library 的必经路上 —— 抛错等于整个文库打不开，用户只能自己去
 * runtime/dsh-paper/index/ 删文件。零字节文件在写入中断、磁盘满、首次创建时被杀
 * 这三种情况下都会留下，都是真实可达的。
 *
 * 三种形态各自走过这条路：空壳（version 0）、截断（SQLite malformed）、未来版本。
 */
/**
 * 年份排序走的是 SQL 的 ORDER BY（分页只取 50 条，客户端手里没有全量），所以规则必须落在列上：
 * 降序靠 NULL 在 DESC 下垫底，升序靠 `year IS NULL` 那个表达式把缺年份压到最后。
 */
test('年份排序：year 列按出版年份排，缺年份两个方向都在最后', async t => {
  const root = tempRoot(t, 'dsh-paper-catalog-year-')
  const docs = [{ id: id(1), pdfName: 'A' }, { id: id(2), pdfName: 'B' }, { id: id(3), pdfName: 'C' }, { id: id(4), pdfName: 'D' }]
  // 文件主名连着年份，断言时只看次序对不对；年份走书目字段原文那种形态（含「2017-06」与空串）。
  const yearOfDoc = { [id(1)]: '2012', [id(2)]: '2020', [id(3)]: '', [id(4)]: '1999-05' }
  const catalog = createLibraryCatalog({ root, documents: async () => docs,
    entry: {
      library: async () => ({ collections: [] }),
      metadata: raw => ({ itemPath: '', readDocument: { markdownPath: '' }, identity: { pdfName: raw.pdfName } }),
      read: async raw => ({ documentId: raw.id, pdfName: raw.pdfName, title: raw.pdfName, authors: [],
        year: yearOfDoc[raw.id], markdownPath: '', readable: true, available: true, sourceDir: 'root', bibliography: {},
        item: { added: '2025-01-01', status: 'unread', tags: [], pinned: raw.id === id(1) } }),
    } })
  const orderOf = async order => (await catalog.view({ limit: 10, offset: 0, order })).items.map(row => row.pdfName).join('')
  // A（2012）是置顶的那篇：置顶恒定最前，与排序方式无关；C 没有年份，两个方向都垫底。
  assert.equal(await orderOf('year-desc'), 'ABDC', '新 → 旧')
  assert.equal(await orderOf('year-asc'), 'ADBC', '旧 → 新；缺年份仍然最后')
  assert.equal(await orderOf('added'), 'ABCD', '别的排序不受影响')
  await catalog.stop()
})

test('损坏或版本不符的投影会自愈重建，而不是让文库整页失败', async t => {
  const root = tempRoot(t, 'dsh-paper-catalog-heal-')
  const docs = [{ id: id(1), pdfName: 'Paper One' }]
  const makeCatalog = () => createLibraryCatalog({ root, documents: async () => docs,
    libraryPath: join(root, 'library.json'),
    entry: {
      library: async () => ({ collections: [] }),
      metadata: raw => ({ itemPath: '', readDocument: { markdownPath: '' }, identity: { pdfName: raw.pdfName } }),
      read: async raw => ({ documentId: raw.id, pdfName: raw.pdfName, title: raw.pdfName, authors: [], year: '2024',
        markdownPath: '', readable: true, available: true, sourceDir: 'root', bibliography: {},
        item: { added: '2025-01-01', status: 'unread', tags: [], starred: false } }),
    } })
  const path = join(root, 'index', 'catalog.sqlite')
  const { DatabaseSync } = await import('node:sqlite')
  const { writeFile: write, readFile: read } = await import('node:fs/promises')
  const cases = [
    ['空壳：零字节文件（写入中断 / 磁盘满的典型残留）', async () => { await mkdir(join(root, 'index'), { recursive: true }); await write(path, '') }],
    ['截断：只有前几 KB 的坏文件', async () => {
      const db = new DatabaseSync(path)
      db.exec('CREATE TABLE IF NOT EXISTS papers (document_id TEXT PRIMARY KEY, signature TEXT, identity TEXT, value TEXT, status TEXT, trashed INTEGER, starred INTEGER, pinned INTEGER, added INTEGER, opened INTEGER, pdf_name TEXT, search_text TEXT)')
      db.close()
      const whole = await read(path)
      await write(path, whole.subarray(0, 512))
    }],
    ['未来版本：user_version 比当前大', async () => {
      const db = new DatabaseSync(path)
      // 当前 schema 是 2（加了 year 列）。写死成 3 才能真的测到「比当前大」。
      db.exec('PRAGMA user_version=3')
      db.close()
    }],
  ]
  for (const [name, corrupt] of cases) {
    // 先建一份正常的，再按各自的形态弄坏它 —— 空壳那份不需要先建。
    const seeded = makeCatalog()
    await seeded.view({ limit: 5 })
    await seeded.stop()
    await corrupt()
    const catalog = makeCatalog()
    const view = await catalog.view({ limit: 5 })
    assert.ok(view.total > 0, name + '：投影损坏必须自愈重建，而不是抛错让 /library 整页失败')
    await catalog.stop()
  }
})

