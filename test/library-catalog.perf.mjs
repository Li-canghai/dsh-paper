/**
 * 万篇文献库的列表与分页耗时（手动跑的基准，不进 `npm test`）。
 *
 *   node test/library-catalog.perf.mjs [篇数]
 *
 * 造 N 篇论文落到临时目录，量四件事：
 *   1. 冷启动：目录投影从零建起来（每篇都要读条目与正文 stat）；
 *   2. 热同步：源没变时再同步一次（应当几乎不做事）；
 *   3. 翻页：同一条件下连续取第 1 页（旧实现每次都要把全库读齐）；
 *   4. 深翻：取靠后的一页（SQL OFFSET 的代价要看得见）。
 *
 * 观察点不是「绝对毫秒数好不好看」，而是**热同步与翻页是否还随篇数线性增长** ——
 * 那正是这次改造要消掉的读放大。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLibraryCatalog } from '../lib/library-catalog.js'

const COUNT = Number(process.argv[2] ?? 10000)
const TAGS = ['统计', '机器学习', '待读', 'RAG', '评测']

/** 一份最小可用的库记录：目录投影读的是它，不是真实 JSON 文件。 */
const recordOf = index => {
  const documentId = String(index).padStart(64, '0')
  const item = {
    status: ['unread', 'reading', 'read'][index % 3],
    starred: index % 17 === 0,
    trashed: index % 101 === 0,
    tags: [TAGS[index % TAGS.length], TAGS[(index + 2) % TAGS.length]].filter((tag, at, all) => all.indexOf(tag) === at),
    added: new Date(Date.UTC(2026, 0, 1) + index * 60000).toISOString(),
    lastOpened: index % 5 === 0 ? new Date(Date.UTC(2026, 5, 1) + index * 60000).toISOString() : '',
  }
  // 🔴 目录投影按 `raw.id` 判身份（见 library-catalog 的 synchronize）：这里必须叫 id。
  return {
    id: documentId,
    pdfName: 'Paper ' + String(index).padStart(5, '0'),
    pdfPath: 'C:\\p\\' + documentId + '.pdf',
    title: 'Paper ' + index,
    year: String(2020 + (index % 6)),
    authors: ['Author ' + (index % 40)],
    item,
  }
}

// 临时目录放在系统 TEMP 而不是仓库里：一万篇是 2 万个小文件，Windows 上删这棵树会撞上
// 杀软扫描持有句柄（EPERM），而那发生在基准已经量完之后，不该让一次成功的测量报错退出。
const base = mkdtempSync(join(tmpdir(), 'dsh-paper-catalog-perf-'))
try {
  const root = join(base, 'runtime')
  const papers = join(base, 'papers')
  mkdirSync(papers, { recursive: true })
  const records = []
  for (let index = 0; index < COUNT; index += 1) {
    const record = recordOf(index)
    // 每篇一份 `.item.json` 与一份 Markdown：目录同步要按它们取 stat 签名，
    // 没有真实文件就测不出「指纹来源」这一层。
    writeFileSync(join(papers, record.id + '.item.json'), JSON.stringify(record.item))
    writeFileSync(join(papers, record.id + '.md'), '# ' + record.title + '\n')
    records.push(record)
  }

  const catalog = createLibraryCatalog({
    root,
    libraryPath: join(papers, 'library.json'),
    documents: async () => records,
    entry: {
      // 库自身（集合/保存搜索）也由入口给：目录同步每一步都要它。
      library: async () => ({ collections: [{ id: 'stats', name: '统计', parentId: null, documentIds: records.slice(0, 50).map(row => row.id) }], savedSearches: [] }),
      // 真实入口会给条目路径与正文路径；这里按同一形状给，让 stat 真的发生。
      metadata: row => ({
        identity: { pdfName: row.pdfName },
        itemPath: join(papers, row.id + '.item.json'),
        readDocument: { markdownPath: join(papers, row.id + '.md') },
      }),
      // 投影写的是 `entry.documentId`（与真实入口 read() 的返回形状一致）。
      read: async row => ({ ...row, documentId: row.id }),
    },
  })

  const page = (offset = 0) => catalog.view({
    selection: { kind: 'view', name: 'all' }, limit: 50, offset, order: 'added',
  })

  let started = Date.now()
  const cold = await page(0)
  const coldMs = Date.now() - started

  started = Date.now()
  await catalog.synchronize()
  const warmSyncMs = Date.now() - started

  const firstTimes = []
  for (let round = 0; round < 5; round += 1) {
    started = Date.now()
    await page(0)
    firstTimes.push(Date.now() - started)
  }
  firstTimes.sort((a, b) => a - b)

  const deepTimes = []
  for (let round = 0; round < 5; round += 1) {
    started = Date.now()
    await page(Math.floor(COUNT / 2))
    deepTimes.push(Date.now() - started)
  }
  deepTimes.sort((a, b) => a - b)

  started = Date.now()
  const filtered = await catalog.view({
    selection: { kind: 'collection', name: 'stats' }, limit: 50, offset: 0,
  })
  const filteredMs = Date.now() - started

  // 拆开量：一次 view() 里「取这一页」与「左栏那二十来条 COUNT」各占多少。
  // 直接对着 catalog.sqlite 按同一份 SQL 量，测的是这个投影本身，而不是外壳。
  const { DatabaseSync } = await import('node:sqlite')
  const probe = new DatabaseSync(join(root, 'index', 'catalog.sqlite'), { readOnly: true })
  const medians = (run, rounds = 7) => {
    const boxes = []
    for (let round = 0; round < rounds; round += 1) {
      const at = Date.now()
      run()
      boxes.push(Date.now() - at)
    }
    boxes.sort((a, b) => a - b)
    return boxes[Math.floor(boxes.length / 2)]
  }
  const PAGE = 'SELECT value FROM papers WHERE trashed=0 ORDER BY pinned DESC, added DESC, document_id'
  const pageSql = offset => medians(() => probe.prepare(PAGE + ' LIMIT 50 OFFSET ' + offset).all())
  const countSql = medians(() => probe.prepare('SELECT COUNT(*) AS count FROM papers WHERE trashed=0').get())
  // 左栏逐条量：facetsOf 一共二十来条 COUNT，不拆开就只能知道「facets 很贵」，
  // 不知道贵在哪一条 —— 而这几条的代价差着量级。
  const facetParts = {
    'COUNT trashed=0': medians(() => probe.prepare('SELECT COUNT(*) AS count FROM papers WHERE trashed=0').get()),
    'COUNT status': medians(() => probe.prepare('SELECT COUNT(*) AS count FROM papers WHERE trashed=0 AND status=?').get('unread')),
    'COUNT IN(collection)': medians(() => {
      const ids = probe.prepare('SELECT document_id FROM papers LIMIT 50').all().map(row => row.document_id)
      probe.prepare('SELECT COUNT(*) AS count FROM papers WHERE trashed=0 AND document_id IN (' + ids.map(() => '?').join(',') + ')').get(...ids)
    }),
    'COUNT NOT IN(all collections)': medians(() => {
      const ids = probe.prepare('SELECT document_id FROM papers LIMIT 50').all().map(row => row.document_id)
      probe.prepare('SELECT COUNT(*) AS count FROM papers WHERE trashed=0 AND document_id NOT IN (' + ids.map(() => '?').join(',') + ')').get(...ids)
    }),
    recent: medians(() => probe.prepare('SELECT value FROM papers WHERE trashed=0 AND opened IS NOT NULL ORDER BY pinned DESC, opened DESC LIMIT 8').all()),
    tags: medians(() => probe.prepare('SELECT tag, COUNT(*) AS count FROM tags WHERE document_id IN (SELECT document_id FROM papers WHERE trashed=0) GROUP BY tag').all()),
  }
  const facetSql = medians(() => {
    for (const where of ['trashed=0', 'trashed=0 AND status=?', 'trashed=0 AND starred=1',
      'trashed=1', 'trashed=0 AND document_id NOT IN (SELECT document_id FROM tags WHERE tag=?)']) {
      // 只有带占位符的那条能接参：多给参数会直接抛 column index out of range。
      const sql = 'SELECT COUNT(*) AS count FROM papers WHERE ' + where
      where.includes('?') ? probe.prepare(sql).get('unread') : probe.prepare(sql).get()
    }
    probe.prepare('SELECT value FROM papers WHERE trashed=0 AND opened IS NOT NULL ORDER BY pinned DESC, opened DESC LIMIT 8').all()
    probe.prepare('SELECT tag, COUNT(*) AS count FROM tags WHERE document_id IN (SELECT document_id FROM papers WHERE trashed=0) GROUP BY tag').all()
  })
  // 🔴 必须在 close 之前把这些跑完：上面的 medians 是惰性的，留到 console.log 里再算
  // 就会对着已关闭的连接执行（实测报 database is not open）。
  const split = { page0: pageSql(0), pageDeep: pageSql(Math.floor(COUNT / 2)), count: countSql, facets: facetSql }
  for (const [label, value] of Object.entries(facetParts)) split['f.' + label] = value
  probe.close()

  console.log(`docs=${COUNT} total=${cold.total} page=${cold.items.length}`)
  console.log(`cold(first page, builds catalog)=${coldMs}ms  warm-sync(no change)=${warmSyncMs}ms`)
  console.log(`page1 p50=${firstTimes[2]}ms min=${firstTimes[0]}ms  deep-offset(${Math.floor(COUNT / 2)}) p50=${deepTimes[2]}ms`)
  console.log(`unknown-collection filter=${filteredMs}ms rows=${filtered.items.length}`)
  console.log(`  split: page-sql(0)=${split.page0}ms page-sql(${Math.floor(COUNT / 2)})=${split.pageDeep}ms count=${split.count}ms facets≈${split.facets}ms`)
  const facetLines = Object.entries(split).filter(([key]) => key.startsWith('f.'))
    .map(([key, value]) => key.slice(2) + '=' + value + 'ms').join('  ')
  console.log('  facets: ' + facetLines)
  await catalog.stop()
} finally {
  // 🔴 清理失败不得盖掉测量：一万篇是 2 万个小文件，Windows 上杀软扫描会短暂持有句柄，
  // rmSync 抛 EPERM 时数字已经打出来了。这里降级成一句提示，退出码仍然是 0。
  try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  catch { console.log('（临时目录没能删干净，可与本次测量无关：' + base + '）') }
}
