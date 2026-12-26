import assert from 'node:assert/strict'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { PaperRepository } from '../lib/storage.js'
import { PaperResolver } from '../lib/resolver.js'
import { effectiveMetadata, updateMetadata } from '../lib/paper-metadata.js'
import { publishedRuntimeDocument, tempRoot } from './helpers.mjs'

async function fixture(t) {
  const root = tempRoot(t, 'paper-publication-metadata-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const published = await publishedRuntimeDocument(root, repository, { pdfName: 'Paper.pdf', markdown: '# Paper\n\nBody.\n' })
  await copyFile(published.pdf, join(published.assetsDir, 'Paper.pdf'))
  await repository.writeArchivedDocument((await repository.snapshot()).documents[published.documentId])
  await updateMetadata(repository, published.documentId, { publisher: 'Original publisher', authors: ['Original Author'] })
  const raw = (await repository.snapshot()).documents[published.documentId]
  const source = join(root, 'reparsed.md')
  await writeFile(source, '# Paper\n\nNew parsed body.\n')
  return { root, repository, raw, source, resolver: new PaperResolver(repository),
    pdf: { hash: raw.id, name: raw.pdfName, path: raw.pdfPath } }
}

for (const cold of [false, true]) {
  test(`publication serializes concurrent metadata writes across repositories (cold=${cold})`, { timeout: 10000 }, async t => {
    const f = await fixture(t)
    const other = await publishedRuntimeDocument(f.root, f.repository, { pdfName: 'Other.pdf', pdfBytes: '%PDF-1.7 another paper' })
    await f.repository.writeArchivedDocument((await f.repository.snapshot()).documents[other.documentId])
    if (cold) {
      await f.repository.withDocumentWrite(f.raw.id, () => f.repository.updateDocument(f.raw.id, record => { record.hidden = true }))
      await f.repository.compact({ hiddenLimit: 0 })
    }
    const peer = new PaperRepository(f.repository.root)
    const snapshot = f.repository.snapshot.bind(f.repository)
    const lock = f.repository.withDocumentWrite.bind(f.repository)
    const peerLock = peer.withDocumentWrite.bind(peer)
    let entered, release, lockHeld = false, editingEntered = false
    const ready = new Promise(resolve => { entered = resolve })
    const proceed = new Promise(resolve => { release = resolve })
    f.repository.withDocumentWrite = (id, operation) => lock(id, async () => {
      lockHeld = true
      try { return await operation() } finally { lockHeld = false }
    })
    f.repository.snapshot = async () => {
      const state = await snapshot()
      entered()
      await proceed
      return state
    }
    peer.withDocumentWrite = (id, operation) => peerLock(id, async () => {
      if (id === f.raw.id) editingEntered = true
      return operation()
    })
    const publication = f.resolver.publishDocument(f.pdf, f.source)
    let editing
    try {
      await ready
      assert.equal(lockHeld, true, 'publication must hold the paper lock before reading inheritable facts')
      editing = updateMetadata(peer, f.raw.id, { publisher: 'Manual publisher', volume: '', authors: ['Research and Development, Inc.'] })
      // A different paper remains writable while this publication is paused.
      await updateMetadata(peer, other.documentId, { publisher: 'Independent publisher' })
      assert.equal(editingEntered, false, 'a second repository must wait for this paper, not other papers')
    } finally {
      release()
      await Promise.allSettled([publication, editing])
    }
    await publication
    await editing
    assert.equal(editingEntered, true)
    const latest = await effectiveMetadata((await snapshot()).documents[f.raw.id])
    assert.equal(latest.bibliography.publisher, 'Manual publisher')
    assert.deepEqual(latest.authors, ['Research and Development, Inc.'])
    assert.ok(latest.clearedMetadata.includes('volume'))
    assert.equal(latest.bibliography.volume, '')
    assert.equal(latest.metadataSources.publisher.provider, 'manual')
    assert.equal(latest.metadataSources.volume.provider, 'manual')
  })
}

test('publication inherits authoritative manifest facts when the state index is stale', async t => {
  const f = await fixture(t)
  await updateMetadata(f.repository, f.raw.id, { publisher: 'Authoritative publisher', volume: '', authors: ['Research and Development, Inc.'] })
  await f.repository.update(state => {
    state.documents[f.raw.id] = { ...state.documents[f.raw.id], bibliography: { publisher: 'Stale publisher', volume: 'Old volume' },
      authors: ['Stale Author'], clearedMetadata: [], metadataSources: {} }
  })
  await f.resolver.publishDocument(f.pdf, f.source)
  const latest = await effectiveMetadata((await f.repository.snapshot()).documents[f.raw.id])
  assert.equal(latest.bibliography.publisher, 'Authoritative publisher')
  assert.deepEqual(latest.authors, ['Research and Development, Inc.'])
  assert.ok(latest.clearedMetadata.includes('volume'))
  assert.equal(latest.metadataSources.publisher.provider, 'manual')
})

test('a failed publication releases its paper lock and preserves metadata', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  const manifest = join(f.root, 'runtime', 'library', f.raw.id, 'Paper.dsh-paper.json')
  const before = await readFile(manifest)
  await assert.rejects(() => f.resolver.publishDocument(f.pdf, join(f.root, 'missing.md')), /ENOENT/)
  assert.deepEqual(await readFile(manifest), before)
  await updateMetadata(new PaperRepository(f.repository.root), f.raw.id, { publisher: 'Saved after failure' })
  assert.equal((await effectiveMetadata((await f.repository.snapshot()).documents[f.raw.id])).bibliography.publisher, 'Saved after failure')
})
