/**
 * 获取层的用例。全部跑在 mkdtempSync 出来的临时目录上，网络一律由注入的替身承担：
 * 真 fetch 一次都不许发，否则这套用例会随网络与第三方站点一起漂。
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { test } from 'node:test'

import { classifySource, findPdfLink, resolvePdfSource } from '../lib/source-resolver.js'
import { tempRoot } from './helpers.mjs'

const PDF_BYTES = '%PDF-1.7 test payload'

/** 造一份假响应。headers.get 按名字查，拿不到就是 null —— 与 undici 的表面一致。 */
function response(body, { contentType = 'application/pdf', url = 'https://example.test/', status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: name => (name.toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => String(body),
    json: async () => JSON.parse(String(body)),
    // 真 fetch 给的是 ArrayBuffer；Buffer.from(string) 会落在共享池里带上 byteOffset，
    // 所以这里必须切出真正属于这段内容的那一块，否则替身和真响应的行为会不一致。
    arrayBuffer: async () => {
      const bytes = Buffer.from(body)
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    },
  }
}

/** 一个只在内存里回答的 fetch 替身；routes 未命中的 URL 直接计入 calls 并抛错。 */
function fakeFetch(routes) {
  const calls = []
  const impl = async url => {
    calls.push(url)
    const route = routes[url]
    if (!route) throw new Error(`测试替身没有为这个 URL 准备响应：${url}`)
    return route
  }
  impl.calls = calls
  return impl
}

function makePdf(dir, name, bytes = PDF_BYTES) {
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

const ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title type="text">ArXiv Query: id_list=2401.12345</title>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <published>2024-01-22T18:00:00Z</published>
    <title type="text">A Very
      Long Title</title>
    <author><name>Ada Lovelace</name></author>
    <author><name>Alan Turing</name></author>
  </entry>
</feed>`

/** 一份能走通下载的 Crossref 响应；DOI 由用例决定，传 undefined 时这个键整个不出现。 */
function crossrefBody(doi) {
  return JSON.stringify({
    message: {
      DOI: doi,
      title: ['A Published Paper'],
      author: [{ given: 'Ada', family: 'Lovelace' }],
      issued: { 'date-parts': [[2020, 3, 1]] },
      link: [{ 'content-type': 'application/pdf', URL: 'https://example.test/paper.pdf' }],
    },
  })
}

const CROSSREF_NO_LINK = {
  message: {
    DOI: '10.1234/x',
    title: ['Some Published Paper'],
    author: [{ family: 'Lovelace' }],
    issued: { 'date-parts': [[2020, 3, 1]] },
    link: [],
  },
}

test('判别顺序：五种写法各自归到正确的 sourceType', async t => {
  const root = tempRoot(t)
  const pdf = makePdf(root, 'paper.pdf')

  assert.equal((await classifySource('arxiv:2401.12345')).sourceType, 'arxiv')
  // 带版本号与 arXiv: 前缀是同一篇，仍是 arxiv。
  assert.equal((await classifySource('arXiv:2401.12345v2')).sourceType, 'arxiv')
  assert.equal((await classifySource('10.1234/x')).sourceType, 'doi')
  assert.equal((await classifySource('doi:10.1234/x')).sourceType, 'doi')
  assert.equal((await classifySource('https://example.test/a')).sourceType, 'url')
  assert.equal((await classifySource('http://example.test/a')).sourceType, 'url')
  assert.equal((await classifySource('a'.repeat(64))).sourceType, 'library')
  assert.equal((await classifySource(pdf)).sourceType, 'local')
  assert.equal((await classifySource(root)).sourceType, 'folder')

  // 相对路径必须按 cwd 解析成绝对路径再落地，否则会跟着宿主进程的工作目录漂。
  const resolved = await resolvePdfSource('paper.pdf', { cwd: root })
  assert.equal(resolved.failures.length, 0)
  assert.equal(resolved.items.length, 1)
  assert.equal(resolved.items[0].sourceType, 'local')
  assert.equal(resolved.items[0].pdfPath, pdf)
  assert.equal(resolved.items[0].pdfName, 'paper.pdf')
})

test('无法识别：错误信息含「无法识别」且列出支持的写法', async t => {
  const root = tempRoot(t)

  // 分类器层面就是抛错（错误信息是给调用方看的完整文案）。
  const error = await classifySource('foo bar').then(() => null, caught => caught)
  assert.ok(error, '无法识别的输入必须抛错')
  assert.match(error.message, /无法识别/)
  assert.match(error.message, /arxiv:/)
  assert.match(error.message, /doi:/)
  assert.match(error.message, /https:\/\//)

  // 但进了批处理它就是一条失败，不是整批抛错。
  const resolved = await resolvePdfSource('foo bar', { cwd: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /无法识别/)
  assert.ok(resolved.failures[0].error.length < 200, '错误串要能完整穿过 errorText 的截断')
})

test('不存在的绝对路径：报「文件不存在」，不报「无法识别」', async t => {
  const root = tempRoot(t)
  // 用 resolve 而不是 join：无论 tmpdir() 给的是绝对还是相对路径，这条输入都必须是绝对路径，
  // 否则它会从右边的相对分支绕过去 —— 用例看着绿了，左边那条分支一次都没跑到。
  const missing = resolve(tmpdir(), 'dsh-paper-not-here-12345.pdf')
  assert.ok(isAbsolute(missing), '这条用例的前提是输入为绝对路径')

  const error = await classifySource(missing).then(() => null, caught => caught)
  assert.ok(error, '不存在的绝对路径必须抛错')
  assert.match(error.message, /文件不存在/)
  assert.equal(error.message.includes('无法识别'), false, '这条错在路径上，不在写法上')
  // 回显解析后的绝对路径：调用方要改的是这个路径本身。
  assert.ok(error.message.includes(resolve(missing)), '错误里要带上实际的绝对路径')

  // 进了批处理它就是一条普通失败，不中断整批。
  const resolved = await resolvePdfSource(missing, { cwd: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /文件不存在/)
  assert.equal(resolved.failures[0].error.includes('无法识别'), false)
  assert.ok(resolved.failures[0].error.length < 200, '错误串要能完整穿过 errorText 的截断')
})

test('不存在的相对路径：看着像路径的报「文件不存在」，不像路径的仍旧报「无法识别」', async t => {
  const root = tempRoot(t)
  const typo = 'transfomer.pdf'

  // 「看起来像路径」= 含分隔符，或以 .pdf 结尾（不分大小写）：三种写法都要落到路径错上。
  for (const input of ['nope/missing.pdf', 'nope\\missing.pdf', 'nope/missing', typo, 'Paper.PDF']) {
    const error = await classifySource(input, { cwd: root }).then(() => null, caught => caught)
    assert.ok(error, `${input} 必须抛错`)
    assert.match(error.message, /文件不存在/, `${input} 看着像路径，错该报在路径上`)
    assert.equal(error.message.includes('无法识别'), false, `${input} 不该被当成写法错误`)
    // 相对路径要回显锚在 cwd 上的绝对路径，光给 'nope/missing.pdf' 说不清该去哪儿找。
    assert.ok(error.message.includes(resolve(root, input)), `${input} 的错误里要带上解析后的绝对路径`)
  }

  const resolved = await resolvePdfSource('nope/missing.pdf', { cwd: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /文件不存在/)

  // 回归：真正不像路径的输入，仍旧走原来的「无法识别」。
  for (const input of ['foo bar', '不是路径']) {
    const error = await classifySource(input, { cwd: root }).then(() => null, caught => caught)
    assert.ok(error, `${input} 必须抛错`)
    assert.match(error.message, /无法识别/, `${input} 既无分隔符也无 .pdf 后缀，错该报在写法上`)
    assert.equal(error.message.includes('文件不存在'), false, `${input} 不该被当成路径错误`)
  }
})

test('路径读不了（非 ENOENT）与路径不存在是两种报错', async t => {
  const root = tempRoot(t)
  // 环境无关地逼出一个非 ENOENT 的 stat 失败：含 NUL 的路径在 Node 里一律 ERR_INVALID_ARG_VALUE。
  // 真去凑 EACCES/EPERM 得看平台和权限，用例会随机变红，不能拿它当判据。
  const broken = `${join(root, 'broken')}${String.fromCharCode(0)}.pdf`

  const error = await classifySource(broken).then(() => null, caught => caught)
  assert.ok(error, '读不了的路径必须抛错')
  assert.match(error.message, /无法读取文件/)
  assert.equal(error.message.includes('文件不存在'), false, '读不了 != 不存在，两种修法不能混成一句')
  assert.equal(error.message.includes('无法识别'), false)
})

test('回归：真实存在的 pdf / 文件夹 / library 不受新增分支影响', async t => {
  const root = tempRoot(t)
  const pdf = makePdf(root, 'paper.pdf')
  const folder = join(root, 'papers')
  mkdirSync(folder)
  const inFolder = makePdf(folder, 'inner.pdf')
  const libraryPdf = makePdf(root, 'library.pdf')
  const id = 'f'.repeat(64)
  const missing = resolve(tmpdir(), 'dsh-paper-not-here-12345.pdf')

  // 三条好路径 + 一条坏路径混在一批里：好的一条都不能受影响，坏的只代表它自己。
  const resolved = await resolvePdfSource([pdf, folder, id, missing].join('\n'), {
    cwd: root,
    lookupDocument: async lookupId => (lookupId === id ? { pdfPath: libraryPdf } : undefined),
  })
  assert.deepEqual(resolved.items.map(item => item.pdfPath), [pdf, inFolder, libraryPdf])
  assert.deepEqual(resolved.items.map(item => item.sourceType), ['local', 'folder', 'library'])
  assert.equal(resolved.failures.length, 1)
  assert.equal(resolved.failures[0].input, missing)
  assert.match(resolved.failures[0].error, /文件不存在/)
})

test('多行输入：一次传入两行路径，items 顺序与输入一致', async t => {
  const root = tempRoot(t)
  const first = makePdf(root, 'a.pdf')
  const second = makePdf(root, 'b.pdf')

  const resolved = await resolvePdfSource(`${first}\n${second}`, { cwd: root })
  assert.equal(resolved.failures.length, 0)
  assert.deepEqual(resolved.items.map(item => item.pdfPath), [first, second])
  assert.deepEqual(resolved.items.map(item => item.sourceType), ['local', 'local'])

  // 空白行要被丢掉，不能变成两条"无法识别"。
  const padded = await resolvePdfSource(`\n  ${first}  \n\n${second}\n\n`, { cwd: root })
  assert.equal(padded.failures.length, 0)
  assert.equal(padded.items.length, 2)
})

test('单条失败不中断：真 pdf + 无法识别 + 真 pdf', async t => {
  const root = tempRoot(t)
  const first = makePdf(root, 'a.pdf')
  const second = makePdf(root, 'b.pdf')

  const resolved = await resolvePdfSource([first, 'foo bar', second].join('\n'), { cwd: root })
  assert.equal(resolved.items.length, 2)
  assert.deepEqual(resolved.items.map(item => item.pdfPath), [first, second])
  assert.equal(resolved.failures.length, 1)
  assert.equal(resolved.failures[0].input, 'foo bar')
})

/**
 * F19：同进程并发下载同一 URL 时，临时文件名不能撞。
 *
 * 计数器是每个 downloader 实例自己的，而每次 `resolvePdfSource` 都新建一个实例 ——
 * 于是并发的第一次下载全算出 `…-1.tmp.pdf`，互相踩文件，其中一个 rename 时另一个已经搬走，
 * 直接 ENOENT（实测 8 路里 4 路失败）。现在临时名带随机 UUID 且以 `wx` 独占打开。
 */
test('同进程并发下载同一 URL 不会撞临时文件名（F19）', async t => {
  const root = tempRoot(t)
  const url = 'https://example.test/paper.pdf'
  const gate = []
  let opened = 0
  const impl = async target => {
    // 屏障：8 个请求都到齐才一起放行，把"同时写临时文件"的窗口放到最大。
    await new Promise(resolve => {
      gate.push(resolve)
      opened += 1
      if (opened >= 8) for (const release of gate.splice(0)) release()
    })
    return response(PDF_BYTES, { url: target })
  }
  const results = await Promise.all(Array.from({ length: 8 }, () => resolvePdfSource(url, { fetch: impl, tmpRoot: root })))
  for (const result of results) {
    assert.equal(result.failures.length, 0, JSON.stringify(result.failures))
    assert.equal(result.items.length, 1)
  }
  assert.equal(new Set(results.map(result => result.items[0].pdfPath)).size, 1, '同一 URL 落到同一份缓存')
  assert.equal(readFileSync(results[0].items[0].pdfPath, 'utf8'), PDF_BYTES)
})

/**
 * F20：工具说明一直拿裸 arXiv 编号当示例，分类器却不认。
 */
test('裸 arXiv 编号能识别；同名本地文件优先（F20）', async t => {
  const root = tempRoot(t)
  assert.deepEqual(await classifySource('1706.03762', { cwd: root }), { sourceType: 'arxiv', id: '1706.03762' })
  assert.deepEqual(await classifySource('1706.03762v3', { cwd: root }), { sourceType: 'arxiv', id: '1706.03762v3' })
  assert.deepEqual(await classifySource('arxiv:1706.03762', { cwd: root }), { sourceType: 'arxiv', id: '1706.03762' })
  // 老式编号（2015 年前）：带类别前缀与斜杠。
  assert.deepEqual(await classifySource('hep-th/9901001', { cwd: root }), { sourceType: 'arxiv', id: 'hep-th/9901001' })
  assert.deepEqual(await classifySource('arxiv:math.GT/0309136', { cwd: root }), { sourceType: 'arxiv', id: 'math.GT/0309136' })

  // 路径优先：cwd 里真有一个叫 1706.03762 的文件时，它必须是本地文件，不是编号。
  const local = makePdf(root, '1706.03762')
  assert.deepEqual(await classifySource('1706.03762', { cwd: root }), { sourceType: 'local', path: local })
  // 看着像路径的仍然按路径报错，不该被编号分支吃掉。
  await assert.rejects(() => classifySource('missing/1706.03762', { cwd: root }), /文件不存在/)
})

/**
 * F21：落地页属性里的 HTML 实体不能原样进 URL。
 *
 * 正常出版方的下载链接常写成 `?download=1&amp;token=abc`；不解实体就去请求带 `amp;token`
 * 的地址（实测 403），而正确的 `&token` 路由从未被尝试。
 */
test('findPdfLink 先解属性实体再解析 URL（F21）', () => {
  const base = 'https://example.test/article/1'
  assert.equal(
    findPdfLink('<meta name="citation_pdf_url" content="https://example.test/p.pdf?download=1&amp;token=abc">', base),
    'https://example.test/p.pdf?download=1&token=abc',
    '命名实体',
  )
  assert.equal(
    findPdfLink('<meta name="citation_pdf_url" content="https://example.test/p.pdf?a=1&#38;b=2">', base),
    'https://example.test/p.pdf?a=1&b=2',
    '十进制数字实体',
  )
  assert.equal(
    findPdfLink('<meta name="citation_pdf_url" content="https://example.test/p.pdf?a=1&#x26;b=2">', base),
    'https://example.test/p.pdf?a=1&b=2',
    '十六进制数字实体',
  )
  // 属性顺序、单引号、相对地址同样要过一遍解码。
  assert.equal(
    findPdfLink("<a href='/p.pdf?x=1&amp;y=2'>PDF</a>", base),
    'https://example.test/p.pdf?x=1&y=2',
  )
  assert.equal(findPdfLink('<a href="/page.html">HTML</a>', base), null, '不是 PDF 的不返回')
})

test('arXiv：元数据正常时取到 title/year；元数据失败只降级不阻断', async t => {
  const root = tempRoot(t)
  // 🔴 **PDF 按带版本地址取**（F11）：Atom 里写的是 v1，请求的就是 /pdf/2401.12345v1。
  // 不带版本的地址是可变地址，而下载缓存按 URL 永久命中 —— 那样 v2 的元数据会配上 v1 的字节。
  const pdfUrl = 'https://arxiv.org/pdf/2401.12345v1'
  const apiUrl = 'https://export.arxiv.org/api/query?id_list=2401.12345'

  const ok = fakeFetch({
    [apiUrl]: response(ARXIV_XML, { contentType: 'application/atom+xml', url: apiUrl }),
    [pdfUrl]: response(PDF_BYTES, { url: pdfUrl }),
  })
  const resolved = await resolvePdfSource('arxiv:2401.12345', { fetch: ok, tmpRoot: root })
  assert.equal(resolved.failures.length, 0)
  const [item] = resolved.items
  assert.equal(item.sourceType, 'arxiv')
  assert.equal(item.sourceUrl, pdfUrl, '取的是 Atom 声明的那个版本')
  // 文件名必须来自 sha256(url)，绝不能是远端给的名字（arXiv 的 id、Content-Disposition 都不可信）。
  assert.match(item.pdfName, /^[0-9a-f]{16}\.pdf$/)
  assert.equal(item.pdfName.includes('2401.12345'), false)
  // feed 自己的 <title> 不能盖过 <entry> 里的那个；换行要折成空格。
  assert.equal(item.title, 'A Very Long Title')
  assert.deepEqual(item.metadata, { authors: ['Ada Lovelace', 'Alan Turing'], year: '2024', repository: 'arXiv', archiveId: '2401.12345' })

  // 元数据接口抛错：这一条仍然要拿到 pdfPath，title 退化成 id。
  const broken = async url => {
    if (url === apiUrl) throw new Error('元数据接口挂了')
    return response(PDF_BYTES, { url: pdfUrl })
  }
  const degraded = await resolvePdfSource('arxiv:2401.12345', { fetch: broken, tmpRoot: root })
  assert.equal(degraded.failures.length, 0, '元数据失败不该让整条来源失败')
  assert.equal(degraded.items.length, 1)
  // 拿不到元数据就拿不到版本，只能沿用不带版本的地址（缓存键也因此不同）。
  assert.equal(degraded.items[0].sourceUrl, 'https://arxiv.org/pdf/2401.12345')
  assert.equal(degraded.items[0].title, '2401.12345')
})

/**
 * F11：同一篇**不带版本**的 arXiv 再次导入时，PDF 要跟着版本换。
 *
 * 缓存键是 URL 的哈希，而 `/pdf/<id>` 是**可变地址**：用不带版本的地址，第二次导入命中
 * 第一版的缓存文件，元数据却是最新版的事实 —— 新事实配旧 PDF，且调用记录里连第二次 PDF
 * 请求都不会出现（实测：只有 API / PDF / API）。
 */
test('同一篇不带版本的 arXiv 再次导入时，PDF 跟着版本换（F11）', async t => {
  const root = tempRoot(t)
  const apiUrl = 'https://export.arxiv.org/api/query?id_list=2401.12345'
  const v1 = 'https://arxiv.org/pdf/2401.12345v1'
  const v2 = 'https://arxiv.org/pdf/2401.12345v2'
  const xmlOf = (version, title) => ARXIV_XML
    .replace('2401.12345v1', '2401.12345' + version)
    .replace('A Very\n      Long Title', title)
  let latest = { version: 'v1', title: 'First Version' }
  const impl = async url => {
    const target = String(url)
    if (target === apiUrl) return response(xmlOf(latest.version, latest.title), { contentType: 'application/atom+xml', url: target })
    if (target === v1) return response('%PDF-1.7 version one', { url: target })
    if (target === v2) return response('%PDF-1.7 version two', { url: target })
    // 不带版本的地址（可变地址）：远端此刻给的是 v1 的字节。老实现就是靠它拿到「最新版 PDF」。
    if (target === 'https://arxiv.org/pdf/2401.12345') return response('%PDF-1.7 version one', { url: target })
    throw new Error('不该请求这个地址：' + target)
  }

  const first = await resolvePdfSource('arxiv:2401.12345', { fetch: impl, tmpRoot: root })
  assert.equal(first.failures.length, 0)
  assert.equal(first.items[0].sourceUrl, v1)
  assert.equal(first.items[0].title, 'First Version')
  assert.equal(readFileSync(first.items[0].pdfPath, 'utf8'), '%PDF-1.7 version one')

  // 同一篇发布了 v2：元数据重取到新事实，PDF 也必须真的是 v2 那份。
  latest = { version: 'v2', title: 'Second Version' }
  const second = await resolvePdfSource('arxiv:2401.12345', { fetch: impl, tmpRoot: root })
  assert.equal(second.failures.length, 0)
  assert.equal(second.items[0].sourceUrl, v2, 'PDF 地址带上了具体版本')
  assert.equal(second.items[0].title, 'Second Version')
  assert.equal(readFileSync(second.items[0].pdfPath, 'utf8'), '%PDF-1.7 version two',
    '缓存的旧字节不能被当成新版本的 PDF')
  assert.notEqual(second.items[0].pdfPath, first.items[0].pdfPath, '两个版本是两份缓存文件')
})

test('arXiv 元数据只走 HTTPS：明文端点一次都不请求', async t => {
  const root = tempRoot(t)
  const calls = []
  // 任何 http:// 请求都会落到这里报错，于是"元数据是否走了明文"变成一条可判定的断言。
  const impl = async url => {
    const target = String(url)
    calls.push(target)
    if (target.startsWith('https://export.arxiv.org/api/query')) return response(ARXIV_XML, { contentType: 'application/atom+xml', url: target })
    if (target.startsWith('https://arxiv.org/pdf/')) return response(PDF_BYTES, { url: target })
    throw new Error('不该请求这个地址：' + target)
  }

  const resolved = await resolvePdfSource('arxiv:2401.12345', { fetch: impl, tmpRoot: root })
  assert.equal(resolved.failures.length, 0)
  assert.equal(resolved.items[0].title, 'A Very Long Title', '元数据必须真的被采用，否则这条断言证明不了走的是 https')
  assert.deepEqual(calls.map(url => new URL(url).protocol), ['https:', 'https:'])
})

test('arXiv 元数据必须指向请求的那一篇，版本规则与富化链路一致', async t => {
  const root = tempRoot(t)
  const cases = [
    // 请求不带版本：arXiv 默认回最新版，接受。
    ['2401.12345', '2401.12345v2', 'A Very Long Title'],
    // 请求带版本：响应必须精确相等。
    ['2401.12345v2', '2401.12345v2', 'A Very Long Title'],
    // 版本对不上：拿到的是另一个版本的事实，不能入库。
    ['2401.12345v2', '2401.12345v3', null],
    // 另一篇论文：编号都不对，更不能入库。
    ['2401.12345', '2501.00002', null],
  ]

  for (const [requested, returned, expectedTitle] of cases) {
    const apiUrl = 'https://export.arxiv.org/api/query?id_list=' + requested
    const pdfUrl = 'https://arxiv.org/pdf/' + requested
    const xml = ARXIV_XML.replace('<id>http://arxiv.org/abs/2401.12345v1</id>', '<id>http://arxiv.org/abs/' + returned + '</id>')
    // 元数据对得上时 PDF 取的是**返回的那个版本**；对不上/降级时才是请求原样。
    const versionedUrl = 'https://arxiv.org/pdf/' + returned
    const impl = fakeFetch({
      [apiUrl]: response(xml, { contentType: 'application/atom+xml', url: apiUrl }),
      [pdfUrl]: response(PDF_BYTES, { url: pdfUrl }),
      [versionedUrl]: response(PDF_BYTES, { url: versionedUrl }),
    })

    const resolved = await resolvePdfSource('arxiv:' + requested, { fetch: impl, tmpRoot: root })
    assert.equal(resolved.failures.length, 0, requested + ' → ' + returned + ' 不该让整条来源失败')
    const [item] = resolved.items
    if (expectedTitle !== null) {
      assert.equal(item.title, expectedTitle, requested + ' → ' + returned)
      assert.deepEqual(item.metadata, { authors: ['Ada Lovelace', 'Alan Turing'], year: '2024', repository: 'arXiv', archiveId: requested })
    } else {
      // 降级：标题退回请求里的 id，伪造的题名/作者/年份一个都不许留下。
      assert.equal(item.title, requested, requested + ' → ' + returned + ' 必须降级')
      assert.deepEqual(item.metadata, { authors: [], year: null, repository: 'arXiv', archiveId: requested })
    }
  }
})

test('DOI：发布方没有 PDF 链接时报固定文案', async t => {
  const root = tempRoot(t)
  const endpoint = 'https://api.crossref.org/works/10.1234/x'
  const impl = fakeFetch({
    [endpoint]: response(JSON.stringify(CROSSREF_NO_LINK), { contentType: 'application/json', url: endpoint }),
  })

  const resolved = await resolvePdfSource('doi:10.1234/x', { fetch: impl, tmpRoot: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.equal(
    resolved.failures[0].error,
    'DOI 已解析到元数据，但发布方未提供可下载的 PDF 链接（10.1234/x）',
  )
})

test('DOI：响应里的 DOI 必须就是请求的那一篇，对不上不许下载', async t => {
  const cases = [
    // 另一篇论文：这正是「请求 A、返回 B」被当成成功的形态。
    ['10.1234/wanted', '10.1234/other'],
    // 响应没给 DOI 或给了空串：无从确认是不是这一篇，同样拒绝。
    ['10.1234/wanted', undefined],
    ['10.1234/wanted', ''],
  ]

  for (const [requested, returned] of cases) {
    const root = tempRoot(t)
    const endpoint = 'https://api.crossref.org/works/' + requested
    const impl = fakeFetch({
      [endpoint]: response(crossrefBody(returned), { contentType: 'application/json', url: endpoint }),
    })

    const resolved = await resolvePdfSource('doi:' + requested, { fetch: impl, tmpRoot: root })
    const label = requested + ' → ' + String(returned)
    assert.equal(resolved.items.length, 0, label)
    assert.equal(resolved.failures.length, 1, label)
    assert.match(resolved.failures[0].error, /DOI 与请求不一致/, label)
    // 核对必须发生在下载之前：对不上就一次字节都不该取。替身没准备 PDF 路由，
    // 真去下载会以「没有为这个 URL 准备响应」失败，这里连调用列表都要相等。
    assert.deepEqual(impl.calls, [endpoint], label)
  }
})

test('DOI：只有大小写不同仍算同一篇', async t => {
  const root = tempRoot(t)
  const endpoint = 'https://api.crossref.org/works/10.1234/ABC'
  const pdfUrl = 'https://example.test/paper.pdf'
  const impl = fakeFetch({
    [endpoint]: response(crossrefBody('10.1234/abc'), { contentType: 'application/json', url: endpoint }),
    [pdfUrl]: response(PDF_BYTES, { url: pdfUrl }),
  })

  const resolved = await resolvePdfSource('doi:10.1234/ABC', { fetch: impl, tmpRoot: root })
  assert.equal(resolved.failures.length, 0)
  const [item] = resolved.items
  assert.equal(item.sourceType, 'doi')
  assert.equal(item.title, 'A Published Paper')
  // 记录里保留用户请求的写法：大小写不同不改变指向，两者都是同一篇。
  assert.equal(item.metadata.doi, '10.1234/ABC')
  assert.deepEqual(impl.calls, [endpoint, pdfUrl])
})

test('URL：页面里有 citation_pdf_url（属性顺序反过来）时按它下载', async t => {
  const root = tempRoot(t)
  const pageUrl = 'https://example.test/article'
  const pdfUrl = 'https://example.test/files/paper.pdf'
  // content 写在 name 前面：真实页面两种顺序都有，正则不能假定 name 在前。
  const html = `<html><head><meta content="${pdfUrl}" name="citation_pdf_url"></head>
    <body><a href="/other.html">elsewhere</a></body></html>`

  const impl = fakeFetch({
    [pageUrl]: response(html, { contentType: 'text/html; charset=utf-8', url: pageUrl }),
    [pdfUrl]: response(PDF_BYTES, { url: pdfUrl }),
  })
  const resolved = await resolvePdfSource(pageUrl, { fetch: impl, tmpRoot: root })

  assert.equal(resolved.failures.length, 0)
  assert.equal(resolved.items.length, 1)
  assert.equal(resolved.items[0].sourceType, 'url')
  assert.equal(resolved.items[0].sourceUrl, pdfUrl)
  // 只该发两次：落地页一次、PDF 一次。多发的请求在真实站点上就是被限流的次数。
  assert.deepEqual(impl.calls, [pageUrl, pdfUrl])
})

test('URL：页面里既没有 meta 也没有 .pdf 链接', async t => {
  const root = tempRoot(t)
  const pageUrl = 'https://example.test/empty'
  const impl = fakeFetch({
    [pageUrl]: response('<html><body><a href="/readme.txt">nope</a></body></html>', { contentType: 'text/html', url: pageUrl }),
  })

  const resolved = await resolvePdfSource(pageUrl, { fetch: impl, tmpRoot: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /页面里没有找到 PDF 链接/)
  assert.equal(impl.calls.length, 1)
})

test('下载幂等：同一 URL 第二次不再发请求', async t => {
  const root = tempRoot(t)
  const url = 'https://example.test/direct.pdf'
  const impl = fakeFetch({ [url]: response(PDF_BYTES, { url }) })

  const first = await resolvePdfSource(url, { fetch: impl, tmpRoot: root })
  assert.equal(first.failures.length, 0, '第一次下载应当成功')
  assert.equal(impl.calls.length, 1)

  const second = await resolvePdfSource(url, { fetch: impl, tmpRoot: root })
  assert.equal(second.failures.length, 0)
  assert.equal(second.items[0].pdfPath, first.items[0].pdfPath)
  assert.equal(impl.calls.length, 1, '第二次必须命中磁盘缓存，不再发请求')
})

test('下载内容不是 PDF：200 + application/pdf 但正文是 HTML', async t => {
  const root = tempRoot(t)
  const url = 'https://example.test/login-wall'
  const impl = fakeFetch({
    [url]: response('<html><body>请先登录</body></html>', { contentType: 'application/pdf', url }),
  })

  const resolved = await resolvePdfSource(url, { fetch: impl, tmpRoot: root })
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /不是 PDF/)
  assert.match(resolved.failures[0].error, /login-wall/)
})

test('folder：展开目录下的全部 PDF；空目录算一条失败', async t => {
  const root = tempRoot(t)
  const folder = join(root, 'papers')
  mkdirSync(folder)
  const first = makePdf(folder, 'a.pdf')
  const second = makePdf(folder, 'b.pdf')
  writeFileSync(join(folder, 'notes.txt'), 'not a pdf')

  const resolved = await resolvePdfSource(folder, { cwd: root })
  assert.equal(resolved.failures.length, 0)
  assert.deepEqual(resolved.items.map(item => item.pdfPath), [first, second])
  assert.deepEqual(resolved.items.map(item => item.sourceType), ['folder', 'folder'])

  const empty = join(root, 'empty')
  mkdirSync(empty)
  const none = await resolvePdfSource(empty, { cwd: root })
  assert.equal(none.items.length, 0)
  assert.equal(none.failures.length, 1)
  assert.equal(none.failures[0].error, `文件夹里没有找到 PDF：${empty}`)
})

test('library：documentId 交给 lookupDocument；没注入就是查不到', async t => {
  const root = tempRoot(t)
  const id = 'f'.repeat(64)
  const pdf = makePdf(root, 'library.pdf')

  const found = await resolvePdfSource(id, {
    lookupDocument: async lookupId => (lookupId === id ? { pdfPath: pdf, title: '库里的标题' } : undefined),
  })
  assert.equal(found.failures.length, 0)
  assert.equal(found.items.length, 1)
  assert.equal(found.items[0].sourceType, 'library')
  assert.equal(found.items[0].pdfPath, pdf)
  assert.equal(found.items[0].title, '库里的标题')

  const missing = await resolvePdfSource(id, { lookupDocument: async () => undefined })
  assert.equal(missing.items.length, 0)
  assert.equal(missing.failures.length, 1)
  assert.equal(missing.failures[0].error, `库里没有这篇论文：${id}`)

  // 没注入 lookupDocument 与"查不到"是同一件事，不该抛别的错。
  const uninjected = await resolvePdfSource(id)
  assert.equal(uninjected.failures.length, 1)
  assert.equal(uninjected.failures[0].error, `库里没有这篇论文：${id}`)
})

test('本地来源绝不触碰全局 fetch', async t => {
  const root = tempRoot(t)
  const pdf = makePdf(root, 'paper.pdf')
  const real = globalThis.fetch
  globalThis.fetch = () => { throw new Error('本地来源不该发任何网络请求') }
  t.after(() => { globalThis.fetch = real })

  const resolved = await resolvePdfSource([pdf, root, 'f'.repeat(64)].join('\n'), { cwd: root })
  // 两条：文件路径一条，文件夹一条（同一份 PDF 走两条来源本来就会各自产出）。
  assert.equal(resolved.items.length, 2)
  assert.deepEqual(resolved.items.map(item => item.pdfPath), [pdf, pdf])
  assert.deepEqual(resolved.items.map(item => item.sourceType), ['local', 'folder'])
  assert.equal(resolved.failures.length, 1, '只有查不到的 documentId 该失败')
})
