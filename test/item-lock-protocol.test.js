import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
const closeSyncSafe = fd => { try { closeSync(fd) } catch {} }
import { access, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { createBibliographyImporter } from '../lib/bibliography-import.js'
import { createLibraryService } from '../lib/library-service.js'
import { defaultItem, itemPathOf, readItem, writeItem } from '../lib/library.js'
import { updateItemUnderDocLock, updateItemWithDocLock } from '../lib/item-write.js'
import { PaperRepository } from '../lib/storage.js'
import { canSpawnChildProcess, NO_SUBPROCESS, tempRoot, withTimeout } from './helpers.mjs'

const url = rel => pathToFileURL(join(process.cwd(), rel)).href
const exists = async p => { try { await access(p); return true } catch { return false } }
const IDS = ['1', '2', '3', '4', '5', '6'].map(c => c.repeat(64))

function host(config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, config)
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body) }
}

async function seedDoc(repository, runtime, id, pdfName) {
  const dir = join(runtime, 'library', id)
  await mkdir(dir, { recursive: true })
  await repository.update(state => {
    state.documents[id] = {
      id, pdfName, pdfPath: join(dir, pdfName),
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
      hidden: false,
    }
  })
  return itemPathOf(runtime, (await repository.snapshot()).documents[id])
}

test('CR-06 category-rename SKIP_ITEM_WRITE 五态：不建文件/不改字节与 mtime/不盖 added/未来版本不进 failures', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-item-five-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const names = ['P1.pdf', 'P2.pdf', 'P3.pdf', 'P4.pdf', 'P5.pdf']
  const paths = []
  for (let i = 0; i < 5; i++) paths.push(await seedDoc(repository, runtime, IDS[i], names[i]))
  await writeItem(paths[0], { ...defaultItem(), tags: ['FromCat'], added: '' })
  await writeItem(paths[2], { ...defaultItem(), tags: ['other'], added: '' })
  await writeFile(paths[3], JSON.stringify({ ...defaultItem(), tags: [], added: '' }, null, 2) + '\n')
  await writeFile(paths[4], JSON.stringify({ ...defaultItem(), tags: [], schemaVersion: 99 }, null, 2) + '\n')
  const before = await Promise.all(paths.map(async p => (await exists(p)) ? { bytes: await readFile(p, 'utf8'), mtimeMs: (await stat(p)).mtimeMs } : null))
  assert.equal(before[1], null)
  await new Promise(r => setTimeout(r, 30))
  const api = host({ runtimeDir: runtime })
  assert.equal((await api.post('/library', { action: 'category-add', category: 'FromCat' })).status, 200)
  const res = await withTimeout(api.post('/library', { action: 'category-rename', category: 'FromCat', next: 'ToCat' }), 10000, 'category-rename')
  assert.equal(res.status, 200)
  assert.equal(res.body.renamed, 1, JSON.stringify(res.body))
  assert.deepEqual(res.body.failures, [])
  assert.equal((await readItem(paths[0])).tags[0], 'ToCat')
  assert.equal(await exists(paths[1]), false, '② 不得被创建出 .item.json')
  for (const idx of [2, 3, 4]) {
    const now = { bytes: await readFile(paths[idx], 'utf8'), mtimeMs: (await stat(paths[idx])).mtimeMs }
    assert.equal(now.bytes, before[idx].bytes, '第 ' + (idx + 1) + ' 份字节不得改变')
    assert.equal(now.mtimeMs, before[idx].mtimeMs, '第 ' + (idx + 1) + ' 份 mtime 不得改变')
  }
  assert.equal((await readItem(paths[3])).added, '', '④ added 仍为空不被盖章')
  assert.equal(JSON.parse(await readFile(paths[4], 'utf8')).schemaVersion, 99)
})

test('CR-06 bibliography-import：已有 added 零重写，缺 item 的新导入只盖一次 added', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-bib-item-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const allDocuments = async () => {
    const hot = Object.values((await repository.snapshot()).documents)
    return [...hot, ...(await repository.archivedDocuments()).filter(row => !hot.some(item => item.id === row.id))]
  }
  const importer = createBibliographyImporter({ repository, allDocuments, libraryService: { handle: async () => null, attachImported: async () => ({ attached: 0 }) } })
  const bib = '@article{key1, title={Title One}, author={Alpha, Beta}, year={2024}}'
  const r1 = await withTimeout(importer.run({ data: bib, format: 'bibtex', dryRun: false }), 8000, 'import1')
  assert.equal(r1.failures.length, 0, JSON.stringify(r1.failures))
  const [rec] = await allDocuments()
  const path = itemPathOf(repository.root, rec)
  assert.notEqual(path, '')
  assert.notEqual((await readItem(path)).added, '')
  const snap1 = { bytes: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs }
  await new Promise(r => setTimeout(r, 35))
  const bib2 = '@article{key1, title={Title One}, author={Alpha, Beta}, year={2024}, journal={Nature}}'
  await withTimeout(importer.run({ data: bib2, format: 'bibtex', dryRun: false }), 8000, 'import2')
  const snap2 = { bytes: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs }
  assert.equal(snap2.bytes, snap1.bytes)
  assert.equal(snap2.mtimeMs, snap1.mtimeMs)
  await unlink(path)
  await withTimeout(importer.run({ data: bib2, format: 'bibtex', dryRun: false }), 8000, 'import3')
  assert.notEqual((await readItem(path)).added, '')
})

test('CR-06 锁断言：无 L2 调内部立即抛；持 L2 调外部立即不可重入拒绝；PURGED/NOT_FOUND 分支', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-item-lock-assert-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const id = IDS[0]
  await seedDoc(repository, join(root, 'runtime'), id, 'Lock.pdf')
  await assert.rejects(updateItemUnderDocLock(repository, id, x => x), /只能在持有该篇 withDocumentWrite 时调用/)
  await withTimeout(repository.withDocumentWrite(id, async () => {
    await assert.rejects(updateItemWithDocLock(repository, id, x => x), /不可重入/)
  }), 2000, 'non-reentrant reject')
  const fakeRepo = { root: repository.root, holdsDocumentWrite: () => true, snapshot: async () => ({ documents: {}, purgeTombstones: { [id]: { at: '2026-01-01' } } }), archivedDocument: async () => null }
  await assert.rejects(updateItemUnderDocLock(fakeRepo, id, x => x), err => err.code === 'PURGED')
  const emptyRepo = { root: repository.root, holdsDocumentWrite: () => true, snapshot: async () => ({ documents: {} }), archivedDocument: async () => null }
  await assert.rejects(updateItemUnderDocLock(emptyRepo, id, x => x), err => err.code === 'NOT_FOUND')
})

test('CR-06 library-service 未注入 updateItemLocked 时条目写显式报错，纯集合操作不受影响', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-libsvc-dep-')
  const service = createLibraryService({ path: join(root, 'library.json'), items: async () => [], itemPath: async () => '' })
  await assert.rejects(service.handle({ action: 'items-batch', operation: 'trash', documentIds: [IDS[0]] }).then(r => { if (r && r.failures?.length) throw new Error(r.failures[0].error); return r }), /缺少 updateItemLocked/)
  const c = await service.handle({ action: 'collection-create', name: 'PureCollection' })
  assert.equal(c.library.collections.some(col => col.name === 'PureCollection'), true)
})

test('CR-06 两独立 OS 进程真实入口并发写同一 item：20 个标签更新 20/20 全部保留', { timeout: 120000 }, async t => {
  const { spawnSync } = await import('node:child_process')
  let canSpawn = false
  try { canSpawn = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', timeout: 20000 }).status === 0 } catch {}
  if (!canSpawn) { t.skip(NO_SUBPROCESS); return }
  const root = tempRoot(t, 'dsh-paper-item-2proc-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const id = IDS[0]
  await seedDoc(repository, runtime, id, 'Concurrent.pdf')
  const itemPath = itemPathOf(runtime, (await repository.snapshot()).documents[id])
  await writeItem(itemPath, { ...defaultItem(), tags: [] })
  const stUrl = JSON.stringify(url('lib/storage.js'))
  const iwUrl = JSON.stringify(url('lib/item-write.js'))
  const libUrl = JSON.stringify(url('lib/library.js'))
  const lsUrl = JSON.stringify(url('lib/library-service.js'))
  const thUrl = JSON.stringify(url('lib/tool-host.js'))
  const common = 'import { writeFileSync } from "node:fs"; import { PaperRepository } from ' + stUrl + '; import { updateItemWithDocLock } from ' + iwUrl + ';\n'
  const tailWrite = 'writeFileSync(process.argv[4], JSON.stringify({ ok: fail.length === 0, fail }));'
  const scriptA = common + [
    'import { createToolHost } from ' + thUrl + ';',
    'const [root, id, startAt] = process.argv.slice(1);',
    'const repo = new PaperRepository(root);',
    "const th = createToolHost({ repository: repo, root, libraryFile: root + '/library.json', ctx: { logger: { info(){}, warn(){}, error(){} } }, serializeLibrary: fn => fn(), updateItem: (i, fn) => updateItemWithDocLock(repo, i, fn), libraryDocumentOf: async i => (await repo.snapshot()).documents[i] ?? await repo.archivedDocument(i) });",
    'const fail = [];',
    'for (let k = 0; k < 10; k++) {',
    '  const target = Number(startAt) + k * 250;',
    '  while (Date.now() < target) await new Promise(r => setTimeout(r, 2));',
    "  const r = await th.runLibraryRequest({ action: 'tag', tag: 'A' + k, documentIds: [id] });",
    '  if (!r.ok) fail.push(r.notice);',
    '}',
    tailWrite,
  ].join('\n')
  const scriptB = common + [
    'import { createLibraryService } from ' + lsUrl + ';',
    'import { itemPathOf, libraryPathOf } from ' + libUrl + ';',
    'const [root, id, startAt] = process.argv.slice(1);',
    'const repo = new PaperRepository(root);',
    "const ls = createLibraryService({ path: libraryPathOf(root), items: async () => [], itemPath: async () => itemPathOf(root, (await repo.snapshot()).documents[id]), withWrite: fn => repo.withNamedWrite('library', fn), updateItemLocked: (i, fn) => updateItemWithDocLock(repo, i, fn) });",
    'const fail = [];',
    'for (let k = 0; k < 10; k++) {',
    '  const target = Number(startAt) + k * 250;',
    '  while (Date.now() < target) await new Promise(r => setTimeout(r, 2));',
    "  const r = await ls.handle({ action: 'tags-add', tag: 'B' + k, documentIds: [id] });",
    '  if (r.failures && r.failures.length) fail.push(JSON.stringify(r.failures));',
    '}',
    tailWrite,
  ].join('\n')
  const startAt = Date.now() + 1200
  const children = []
  t.after(() => { for (const c of children) { try { c.kill('SIGKILL') } catch {} } })
  const outAPath = join(root, 'child-a.json'), outBPath = join(root, 'child-b.json')
  const runChild = (script, outPath) => new Promise((resolve, reject) => {
    const errFd = openSync(outPath + '.err', 'w')
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, runtime, id, String(startAt), outPath], { stdio: ['ignore', 'ignore', errFd] })
    children.push(child)
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} reject(new Error('child timed out')) }, 10000)
    child.on('error', e => { clearTimeout(timer); reject(e) })
    child.on('close', code => { clearTimeout(timer); code === 0 ? (closeSyncSafe(errFd), resolve(readFile(outPath, 'utf8'))) : readFile(outPath + '.err', 'utf8').then(errTxt => reject(new Error('child exit ' + code + ': ' + errTxt.slice(-800)))) })
  })
  const [txtA, txtB] = await withTimeout(Promise.all([runChild(scriptA, outAPath), runChild(scriptB, outBPath)]), 45000, 'two child processes')
  assert.deepEqual(JSON.parse(txtA), { ok: true, fail: [] }, txtA)
  assert.deepEqual(JSON.parse(txtB), { ok: true, fail: [] }, txtB)
  const final = await readItem(itemPath)
  for (let k = 0; k < 10; k++) {
    assert.equal(final.tags.includes('A' + k), true, '缺少标签 A' + k + ': ' + JSON.stringify(final.tags))
    assert.equal(final.tags.includes('B' + k), true, '缺少标签 B' + k)
  }
})
