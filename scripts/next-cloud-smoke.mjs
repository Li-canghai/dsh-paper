// Manual only: no user input, no user PDFs, no raw provider output or retries.
import fs from 'node:fs'
import { join, relative } from 'node:path'
import { apply } from '../lib/index.js'
import { openStore } from '../lib/next-store.js'

function sample() {
  const stream = [
    'BT /F1 22 Tf 65 715 Td (Orchard Observations) Tj',
    '/F1 13 Tf 0 -45 Td (Three observers counted apricots in a small orchard.) Tj',
    '0 -22 Td (The morning survey recorded seventeen trees.) Tj',
    '0 -22 Td (The afternoon survey confirmed the same total.) Tj ET',
  ].join('\n') + '\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ]
  let text = '%PDF-1.4\n', xref = 'xref\n0 6\n0000000000 65535 f \n'
  objects.forEach((obj, i) => {
    xref += `${String(text.length).padStart(10, '0')} 00000 n \n`
    text += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  return Buffer.from(`${text}${xref}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${text.length}\n%%EOF\n`)
}

const report = { stage: 'setup', jobs: 0 }
async function run() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  if (!fs.lstatSync(tmp).isDirectory() || relative(tmp, fs.realpathSync.native(tmp))) throw new Error()
  const dir = fs.mkdtempSync(join(tmp, 'next-live-'))
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = dir
  const source = join(dir, 'orchard.pdf'), storageNextDir = join(dir, 'store')
  fs.writeFileSync(source, sample(), { flag: 'wx' })
  const tools = new Map(), owner = 'synthetic'
  let close, job
  await apply({
    effect(setup) { close = setup() },
    inject(_, setup) { setup({ tools: { register(tool) { tools.set(tool.name, tool) } } }) },
    get(name) {
      if (name === 'jobs') return { start(spec) {
        if (++report.jobs !== 1) throw new Error()
        job = spec.run({ id: 'single', updateProgress() {} })
        return 'single'
      } }
    },
  }, { storageNextDir, storageNextAnalysis: true, parseConcurrency: 1 })
  const call = (name, args) => tools.get(name).execute(args, { agent: { session: { id: owner } } })
  let id, taskId
  try {
    report.stage = 'submission'
    const start = Date.now()
    const ack = await call('Paper_analysis', { source })
    taskId = ack.taskId
    if (!taskId || !job) throw new Error()
    const timer = setTimeout(() => job.cancel(), 180000)
    try { report.job = (await job.done).status } finally { clearTimeout(timer) }
    report.ms = Date.now() - start
    const result = await call('Paper_analysis', { taskId })
    report.status = result.papers[0]?.status ?? 'unknown'
    if (report.status !== 'ready') throw new Error()
    id = result.papers[0].documentId
    report.stage = 'search'
    for (const query of ['apricots', 'seventeen']) {
      const search = await call('Paper_read', { action: 'search', query })
      if (!search.hits.some(hit => hit.documentId === id && hit.blockId)) throw new Error()
    }
  } finally { await close() }
  report.stage = 'reopen'
  const store = openStore(storageNextDir)
  try {
    const row = store.parseTasks.get(taskId, owner)
    report.documents = store.verify().documents
    report.blocks = store.withReader(id, r => r.blocks.length)
    report.recovered = row.status === 'ready' && row.version === store.get(id).version
    if (report.jobs !== 1 || !report.recovered || !report.blocks || report.documents !== 1) throw new Error()
    report.stage = 'verified'
  } finally { store.close() }
}

if (process.argv.length === 3 && process.argv[2] === '--submit-one') {
  try { await run() } catch { process.exitCode = 1 }
  console.log(JSON.stringify(report))
} else {
  console.log('Offline only. --submit-one sends one synthetic page to MinerU and may consume quota.')
  if (!sample().includes('apricots')) process.exitCode = 1
}
