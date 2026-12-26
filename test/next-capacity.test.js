import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore } from '../lib/next-store.js'
import { manage } from '../scripts/storage-next.mjs'
import { orchardPdf } from '../scripts/next-orchard.mjs'
import { features, verifyOrchard } from '../scripts/verify-orchard.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'next-cost-'))
}

test('one and three page fixtures are deterministic, with exact cross references and no input paths', () => {
  for (const mixed of [false, true]) {
    const bytes = orchardPdf(mixed)
    assert.deepEqual(bytes, orchardPdf(mixed))
    const text = bytes.toString('ascii')
    const offset = Number(text.match(/startxref\n(\d+)/)[1])
    const [head, count, , ...entries] = text.slice(offset).split('\n')
    assert.equal(head, 'xref')
    assert.equal(text.match(/\/Type \/Page /g).length, mixed ? 3 : 1)
    const n = Number(count.split(' ')[1])
    for (let i = 1; i < n; i++) assert(text.slice(Number(entries[i - 1].slice(0, 10))).startsWith(i + ' 0 obj'))
    assert.equal(text.includes('STSong-Light'), mixed)
  }
})

test('oracle detects wrong row labels and a detached numeral without treating them as content loss', async () => {
  const table = { type: 'table', page_idx: 1 }
  const rows = ['Plot Morning Evening', 'Cedar 14 19', 'Maple 27 31', 'Willow 36 42']
  table.table_body = rows.map(r => '<tr><td>' + r.split(' ').join('</td><td>') + '</td></tr>').join('')
  assert(features([table]).table)
  table.table_body = table.table_body.replace('Maple', 'Willow')
  assert(!features([table]).table)
  assert(features([{ type: 'page_number', page_idx: 0, text: '1' }]).detachedOneAsPage)
  await assert.rejects(verifyOrchard('../next-live-XXXXXX'), /synthetic batch/)
})

test('offline capacity reconciles file lengths without opening SQLite, including sidecars and unknown files', async () => {
  const root = fresh(), store = openStore(root)
  try {
    store.add({ pdfName: 'Sample.pdf', pdf: orchardPdf() })
    store.snapshot()
    store.sync()
  } finally { store.close() }
  const sdk = join(root, 'sdk-output', 'parse-demo')
  fs.mkdirSync(sdk, { recursive: true })
  for (const name of ['full.md', 'content_list.json', 'result.zip', 'unrecognized']) {
    fs.writeFileSync(join(sdk, name), '123', { flag: 'wx' })
  }
  fs.writeFileSync(join(root, 'other'), '12345', { flag: 'wx' })
  fs.writeFileSync(join(root, 'search.sqlite-wal'), 'xy', { flag: 'wx' })
  const snapshot = () => fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const info = fs.lstatSync(join(root, name))
    return [name, info.isFile() ? info.size : null, info.mtimeMs]
  })
  const before = snapshot()
  const { files, bytes, categories, sdkBytes } = await manage(['capacity', root])
  assert.deepEqual(snapshot(), before)
  assert.equal(bytes, before.reduce((sum, [, size]) => sum + (size ?? 0), 0))
  assert.equal(files, before.filter(([, size]) => size !== null).length)
  assert.equal(sdkBytes, 12)
  assert.equal(categories.sidecars.bytes, 2)
  assert.equal(categories.other.bytes, 5)
  assert.equal(categories.snapshots.files, 1)
  assert.equal(categories.pdf.bytes, orchardPdf().length)
  assert.equal(categories.packs.files, 1)
  assert(!JSON.stringify(categories).includes(root))
})

test('capacity rejects unmarked directories, hardlinks, invalid arity and relative paths', () => {
  const root = fresh()
  assert.throws(() => manage(['capacity', root]))
  assert.throws(() => manage(['capacity', '.']), /Usage/)
  assert.throws(() => manage(['capacity', root, root]), /Usage/)
  openStore(root).close()
  fs.linkSync(join(root, 'storage-format'), join(root, 'extra-link'))
  assert.throws(() => manage(['capacity', root]), /unlinked/)
})
