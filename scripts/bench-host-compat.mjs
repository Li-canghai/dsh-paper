// Pair two checkouts with the same published host fixtures and Node binary.
// First request in each fresh process, then same-process repeated requests.
// No OS cache flush, user profile, network, browser or MinerU.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const load = (tree, file) => import(pathToFileURL(join(tree, file)).href)
const memoryKiB = () => {
  const { rss, heapUsed } = process.memoryUsage()
  return { rssKiB: rss / 1024, heapKiB: heapUsed / 1024 }
}
function peakRssKiB() {
  // Unlike getrusage().ru_maxrss, Linux VmHWM describes this executable's
  // address space and does not include the seeding parent's pre-exec RSS.
  // Do not substitute a possibly inherited high-water mark on other systems.
  if (process.platform !== 'linux') return null
  const match = /^VmHWM:\s+(\d+) kB$/m.exec(fs.readFileSync('/proc/self/status', 'utf8'))
  assert(match, 'Expected Linux process-local VmHWM')
  return Number(match[1])
}

async function measure(tree, library, legacy, ref) {
  const require = createRequire(join(tree, 'package.json'))
  const host = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
  const { Context } = await host('cordis')
  const ctx = new Context()
  const start = (ctx.use ?? ctx.plugin).bind(ctx)
  ctx.provide('sessionPersistence', { stat: () => { throw new Error('No existing sessions in this fixture') } })
  await start(await host('dsh-client-connection'))
  const connection = ctx.get('connection'), handler = connection.createSharedFetchHandler('/api')
  async function get(path) {
    const response = await handler.fetch(new Request('http://localhost/api/dsh-paper' + path), connection.browserPeer)
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const hostMemory = memoryKiB()
  const totalStart = performance.now(), cpu = process.cpuUsage()
  const paper = await load(tree, 'lib/index.js')
  await start({ inject: paper.inject, apply: scope => paper.apply(scope, {
    runtimeDir: legacy, storageNextDir: library, storageNextFull: true, metadataResolver: {},
  }) })
  const pagePath = '/library?page=1&limit=50&offset=0'
  const page = await get(pagePath)
  const firstMs = performance.now() - totalStart
  const firstPageMemory = memoryKiB()
  assert.equal(page.items.length, 50)
  const offset = Math.floor(ref.count / 2)
  const path = '/next-window?id=' + ref.id + '&offset=' + offset + '&version=' + ref.version
  let windowBytes = 0
  const read = fs.readSync
  fs.readSync = (...args) => { const n = read(...args); windowBytes += n; return n }
  const windowStart = performance.now()
  const reader = await get(path).finally(() => { fs.readSync = read })
  const windowMs = performance.now() - windowStart
  assert.equal(reader.blocks.length, 24)
  assert.equal(reader.total, ref.count)
  const { user, system } = process.cpuUsage(cpu)
  const firstWindowMemory = memoryKiB()
  const samples = { page: [], window: [] }
  for (let i = 0; i < 15; i++) {
    const startPage = performance.now()
    const samePage = await get(pagePath)
    samples.page.push(performance.now() - startPage)
    assert.equal(samePage.total, page.total)
    const startWindow = performance.now()
    const sameWindow = await get(path)
    samples.window.push(performance.now() - startWindow)
    assert.deepEqual(sameWindow.blocks, reader.blocks)
  }
  const warmPageMs = samples.page.sort((a, b) => a - b)[7]
  const warmWindowMs = samples.window.sort((a, b) => a - b)[7]
  globalThis.gc?.()
  const warmMemory = memoryKiB()
  const maxRssKiB = peakRssKiB()
  await ctx.fiber.dispose()
  const digest = createHash('sha256').update(JSON.stringify([page.total, page.items.map(row => row.documentId), reader.blocks])).digest('hex')
  return { firstMs, windowMs, warmPageMs, warmWindowMs, cpuMs: (user + system) / 1000,
    hostRssKiB: hostMemory.rssKiB, hostHeapKiB: hostMemory.heapKiB,
    firstPageRssKiB: firstPageMemory.rssKiB, firstPageAddedRssKiB: firstPageMemory.rssKiB - hostMemory.rssKiB,
    firstPageHeapKiB: firstPageMemory.heapKiB, firstWindowRssKiB: firstWindowMemory.rssKiB,
    firstWindowAddedRssKiB: firstWindowMemory.rssKiB - hostMemory.rssKiB, firstWindowHeapKiB: firstWindowMemory.heapKiB,
    warmRssKiB: warmMemory.rssKiB, warmHeapKiB: warmMemory.heapKiB, maxRssKiB, windowBytes, digest,
    host: require('@deepseek-ai/dsh-client-connection/package.json').version }
}

async function seed(tree, library, count) {
  const { openStore } = await load(tree, 'lib/next-store.js')
  const { fixture } = await load(tree, 'scripts/bench-storage.mjs')
  const { longPaper } = await load(tree, 'scripts/bench-reader.mjs')
  const store = openStore(library)
  for (let i = 0; i < count; i += 64) await store.addBatch(
    Array.from({ length: Math.min(64, count - i) }, (_, n) => fixture(i + n)),
  )
  const ref = store.add(longPaper(9411))
  assert.equal(store.sync(), count + 1)
  assert.equal(store.verify().documents, count + 1)
  store.close()
  return { id: ref.id, version: ref.version, count: ref.count }
}

if (process.argv[2] === 'sample') {
  console.log(JSON.stringify(await measure(...process.argv.slice(3, 6), JSON.parse(process.argv[6]))))
} else {
  const baseline = resolve(process.argv[2] ?? '')
  const candidate = resolve(import.meta.dirname, '..')
  const count = Number(process.argv[3] ?? 1024), rounds = Number(process.argv[4] ?? 9)
  assert(baseline !== candidate && Number.isSafeInteger(count) && count >= 64 && count <= 10000 &&
    Number.isSafeInteger(rounds) && rounds >= 5 && rounds <= 31, 'Use a distinct baseline checkout, 64–10000 papers and 5–31 rounds')
  const tmp = join(candidate, '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
  const run = fs.mkdtempSync(join(tmp, 'host-compat-bench-'))
  const { capacity } = await load(candidate, 'scripts/next-capacity.mjs')
  const variants = { baseline, candidate }, data = {}
  for (const [name, tree] of Object.entries(variants)) {
    const library = join(run, name), legacy = join(run, name + '-legacy')
    data[name] = { library, legacy, ref: await seed(tree, library, count), samples: [] }
  }
  // A/A control uses baseline code on the independently seeded candidate data.
  // Alternate all six permutations so a position/ecosystem warm-up cannot favor a build.
  data.control = { ...data.candidate, samples: [] }
  variants.control = baseline
  const orders = [
    ['baseline','control','candidate'], ['control','candidate','baseline'], ['candidate','baseline','control'],
    ['candidate','control','baseline'], ['control','baseline','candidate'], ['baseline','candidate','control'],
  ]
  for (let i = 0; i < rounds + 2; i++) {
    for (const name of orders[i % orders.length]) {
      const { library, legacy, ref, samples } = data[name]
      const result = spawnSync(process.execPath, ['--expose-gc', process.argv[1], 'sample', variants[name], library, legacy, JSON.stringify(ref)], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr || String(result.error ?? 'Benchmark subprocess failed'))
      if (i >= 2) samples.push(JSON.parse(result.stdout))
    }
  }

  const sample = data.baseline.samples[0]
  const result = { host: sample.host, count, rounds, node: process.versions.node, sqlite: process.versions.sqlite,
    platform: process.platform, arch: process.arch, cold: 'fresh process; OS cache not flushed',
    warm: '15 repeats of the same catalog page and reader window in each process',
    paired: 'same input, rotating ABC orders, A baseline/A control on candidate seeds/B branch',
    peakRss: process.platform === 'linux' ? 'child /proc/self/status VmHWM, through warm requests and GC' : 'unavailable',
    raw: Object.fromEntries(Object.entries(data).map(([name, { samples }]) => [name, samples])) }
  for (const [name, { library, samples }] of Object.entries(data)) {
    for (const s of samples) assert.deepEqual([s.host, s.digest, s.windowBytes], [sample.host, sample.digest, sample.windowBytes])
    const { bytes } = capacity(library)
    const stats = { bytes, windowBytes: sample.windowBytes, digest: sample.digest }
    for (const key of ['firstMs', 'windowMs', 'warmPageMs', 'warmWindowMs', 'cpuMs', 'hostRssKiB', 'hostHeapKiB', 'firstPageRssKiB', 'firstPageAddedRssKiB', 'firstPageHeapKiB', 'firstWindowRssKiB', 'firstWindowAddedRssKiB', 'firstWindowHeapKiB', 'warmRssKiB', 'warmHeapKiB', 'maxRssKiB']) {
      if (samples[0][key] === null) { stats[key] = null; continue }
      const values = samples.map(s => s[key]).sort((a, b) => a - b)
      stats[key] = { p50: +values[Math.floor(values.length / 2)].toFixed(3), max: +values.at(-1).toFixed(3) }
    }
    result[name] = stats
  }
  assert.equal(result.baseline.bytes, result.candidate.bytes, 'compatibility must not increase logical library size')
  console.log(JSON.stringify(result, null, 2))
}
