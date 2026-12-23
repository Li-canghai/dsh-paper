import assert from 'node:assert/strict'
import { rmSync, symlinkSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { MAX_SCAN_DEPTH, scanPdfFolder } from '../lib/pdf-scan.js'
import { tempRoot } from './helpers.mjs'

/** A synthetic `readdir` over `{ dir: [{ name, kind }] }`; `failOn` throws EACCES for that dir. */
function fakeReaddir(tree, { failOn = '' } = {}) {
  return async path => {
    if (failOn && path === failOn) {
      const error = new Error(`EACCES: permission denied, scandir '${path}'`)
      error.code = 'EACCES'
      throw error
    }
    const entries = tree[path] ?? []
    return entries.map(({ name, kind }) => ({
      name,
      isFile: () => kind === 'file',
      isDirectory: () => kind === 'dir',
      isSymbolicLink: () => kind === 'link',
    }))
  }
}

/** A real temp tree holding the given relative paths (every PDF gets the same bytes). */
async function treeRoot(t, ...relativePaths) {
  const root = tempRoot(t, 'dsh-paper-scan-')
  for (const relative of relativePaths) {
    const path = join(root, relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '%PDF-1.7 scan bytes')
  }
  return root
}

test('scanPdfFolder collects PDFs in the chosen folder and two levels below it', async t => {
  const root = await treeRoot(t,
    'root.pdf',
    'README.txt',
    join('paper', 'nested.pdf'),
    join('paper', 'notes.md'),
    join('paper', 'deep', 'twice.PDF'),
    join('paper', 'deep', 'deeper', 'fourth.pdf'),
    join('elsewhere', 'sibling.pdf'))
  const { pdfs, unreadable } = await scanPdfFolder(root)
  assert.deepEqual(pdfs, [
    join(root, 'root.pdf'),
    join(root, 'elsewhere', 'sibling.pdf'),
    join(root, 'paper', 'nested.pdf'),
    join(root, 'paper', 'deep', 'twice.PDF'),
  ].sort((left, right) => (left < right ? -1 : 1)))
  assert.deepEqual(unreadable, [])
  assert.equal(pdfs.some(path => path.includes('fourth.pdf')), false, '第三层子目录不扫')
  assert.equal(MAX_SCAN_DEPTH, 2)
  assert.deepEqual((await scanPdfFolder(root, { maxDepth: 0 })).pdfs, [join(root, 'root.pdf')])
})

test('scanPdfFolder returns no PDFs for an empty folder instead of failing', async t => {
  const root = await treeRoot(t)
  const scanned = await scanPdfFolder(root)
  assert.equal(scanned.root, root)
  assert.deepEqual(scanned.pdfs, [])
  assert.deepEqual(scanned.unreadable, [])
})

test('scanPdfFolder keeps scanning when a subfolder cannot be read', async t => {
  const root = tempRoot(t, 'dsh-paper-scan-')
  const blocked = join(root, 'locked')
  const { pdfs, unreadable } = await scanPdfFolder(root, {
    readdirImpl: fakeReaddir({
      [root]: [{ name: 'a.pdf', kind: 'file' }, { name: 'locked', kind: 'dir' }, { name: 'b.pdf', kind: 'link' }],
      [blocked]: [{ name: 'c.pdf', kind: 'file' }],
    }, { failOn: blocked }),
  })
  assert.deepEqual(pdfs, [join(root, 'a.pdf')])
  assert.equal(unreadable.length, 1)
  assert.equal(unreadable[0].path, blocked)
  assert.match(unreadable[0].error, /EACCES/)
})

test('scanPdfFolder reports an unreadable root instead of returning nothing', async t => {
  const root = tempRoot(t, 'dsh-paper-scan-')
  await assert.rejects(scanPdfFolder(join(root, 'missing')), { message: /无法打开文件夹/, status: 404 })
  await assert.rejects(scanPdfFolder(join('relative', 'dir')), { message: /绝对路径/, status: 400 })
  await assert.rejects(scanPdfFolder(''), { message: /请选择要扫描的文件夹/, status: 400 })
  await assert.rejects(scanPdfFolder(undefined), { message: /请选择要扫描的文件夹/, status: 400 })
  const file = join(root, 'paper.pdf')
  await writeFile(file, '%PDF-1.7 not a folder')
  await assert.rejects(scanPdfFolder(file), { message: /不是文件夹/, status: 400 })
  // 根目录能 stat 但读不动:必须报"读不了",不能伪装成"这个文件夹里没有 PDF"。
  await assert.rejects(scanPdfFolder(root, { readdirImpl: fakeReaddir({}, { failOn: root }) }), { message: /无法读取所选文件夹/, status: 403 })
})

// 排序契约要能被证伪：码元序里 `B.pdf` 在 `a.pdf` 前，localeCompare 反过来。
// 没有这条，把 pdfs.sort() 换成 localeCompare 实现所有用例照样绿，而"跨 ICU 一致"就成了空话。
test('scanPdfFolder orders paths by UTF-16 code unit, not by locale collation', async t => {
  const root = await treeRoot(t, 'B.pdf', 'a.pdf', join('sub', 'C.pdf'), join('sub', 'b.pdf'))
  const { pdfs } = await scanPdfFolder(root)
  assert.deepEqual(pdfs, [join(root, 'B.pdf'), join(root, 'a.pdf'), join(root, 'sub', 'C.pdf'), join(root, 'sub', 'b.pdf')])
  assert.notDeepEqual(pdfs, [...pdfs].sort((left, right) => left.localeCompare(right, 'en')))
})

test('scanPdfFolder does not descend into links or $-prefixed system folders', async t => {  const root = tempRoot(t, 'dsh-paper-scan-')
  const { pdfs } = await scanPdfFolder(root, {
    readdirImpl: fakeReaddir({
      [root]: [{ name: 'x.pdf', kind: 'file' }, { name: 'linkdir', kind: 'link' }, { name: '$RECYCLE.BIN', kind: 'dir' }],
      [join(root, 'linkdir')]: [{ name: 'loop.pdf', kind: 'file' }],
      [join(root, '$RECYCLE.BIN')]: [{ name: 'deleted.pdf', kind: 'file' }],
    }),
  })
  assert.deepEqual(pdfs, [join(root, 'x.pdf')])
})

// 网络盘 / 云盘占位符上 dirent 可能是 UNKNOWN：isFile() 与 isDirectory() 同时为 false。
// 只看这两个谓词，整个目录会被判成「没有 PDF」——换台机器才复现，所以用替身把类型置空、
// 让 lstat 补判。缺失条目（lstat 也失败）必须安静跳过，不能把整次扫描打断。
test('scanPdfFolder falls back to lstat when an entry type is unknown', async t => {
  const root = tempRoot(t, 'dsh-paper-scan-')
  await writeFile(join(root, 'unknown.pdf'), '%PDF-1.7 at root')
  await mkdir(join(root, 'unknown-dir'), { recursive: true })
  await writeFile(join(root, 'unknown-dir', 'inside.pdf'), '%PDF-1.7 nested')
  const { pdfs } = await scanPdfFolder(root, {
    readdirImpl: fakeReaddir({
      [root]: [{ name: 'unknown.pdf', kind: 'unknown' }, { name: 'unknown-dir', kind: 'unknown' }, { name: 'gone.pdf', kind: 'unknown' }],
      [join(root, 'unknown-dir')]: [{ name: 'inside.pdf', kind: 'unknown' }],
    }),
  })
  assert.deepEqual(pdfs, [join(root, 'unknown.pdf'), join(root, 'unknown-dir', 'inside.pdf')].sort((left, right) => (left < right ? -1 : 1)))
})

// 上一条用的是替身 dirent，删掉 `isSymbolicLink()` 守卫它照样绿（替身的 isDirectory 本来就是
// false），证不了真实 Windows 语义。这条用真目录联结点：Node 的 lstat dirent 对 junction 报
// isSymbolicLink()=true、isDirectory()=false，扫描必须既不递归进去、也不重复收下同一批 PDF。
test('scanPdfFolder does not follow a real Windows junction into a sibling folder', { skip: process.platform !== 'win32' && '目录联结点是 Windows 特性' }, async t => {
  const root = tempRoot(t, 'dsh-paper-scan-')
  const target = join(root, 'real')
  await mkdir(target, { recursive: true })
  await writeFile(join(root, 'a.pdf'), '%PDF-1.7 at root')
  await writeFile(join(target, 'b.pdf'), '%PDF-1.7 behind the junction')
  symlinkSync(target, join(root, 'via-junction'), 'junction')
  t.after(() => rmSync(join(root, 'via-junction'), { force: true }))
  const { pdfs } = await scanPdfFolder(root)
  assert.deepEqual(pdfs, [join(root, 'a.pdf'), join(target, 'b.pdf')].sort((left, right) => (left < right ? -1 : 1)))
  assert.equal(pdfs.some(path => path.includes('via-junction')), false, '不得经联结点重复收录同一批 PDF')
})
