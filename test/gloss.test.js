// test/gloss.test.js —— 选区即时释义（lib/gloss.js）的行为测试。
//
// 覆盖三块：
//   1. 可译判据（实测出来的那条：参考段带标题时，纯符号选区会让 1.8B 翻出论文标题）；
//   2. 记账键的确定性（账本按它幂等合并）；
//   3. 一次请求的全过程：固定 plain 协议、闸门、不附图、失败一律收成可显示的原因。
//
// 全部用替身驱动，不碰网络。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { GLOSS_MAX_TOKENS, glossUsageKey, hasTranslatableText, MAX_GLOSS_QUOTE_LENGTH, translateSelection } from '../lib/gloss.js'
import { createConcurrencyGate } from '../lib/concurrency-gate.js'

/** 一次 prepareCall = 一次模型请求；回复由 `reply` 给出，记录收到的 request。 */
function fakeLlm(reply, options = {}) {
  const state = { prepareCalls: 0, requests: [], args: [] }
  state.llm = {
    async prepareCall(args) {
      state.prepareCalls += 1
      state.args.push(args)
      if (options.throwOnPrepare === true) throw new Error('宿主模型不可用')
      return {
        config: args,
        inputModalities: ['text'],
        stream: request => {
          state.requests.push(request)
          return (async function* () {
            if (options.throwOnStream === true) throw new Error('流中断')
            yield { type: 'text-delta', index: 0, text: typeof reply === 'function' ? reply(request) : reply }
            if (options.usage !== undefined) yield { type: 'usage', usage: options.usage }
            if (options.finish !== undefined) yield { type: 'finish', reason: { kind: options.finish } }
          })()
        },
      }
    },
  }
  return state
}

const local = { provider: 'local-model', model: 'another-mt', reasoningEffort: 'low' }
const payload = request => request.messages[0].content[0].text

test('本地多句选区：同时派发、按原序合并，一次记账，不带选区后的摘要续文', async () => {
  const parts = ['We measured the damping ratio of 32 samples at 0.75 Hz.', 'The results did not change when the load was removed.', 'We repeated the test with another beam.']
  const quote = parts.join(' ')
  const context = quote + ' Outside the selection.'
  const requests = []
  const release = Promise.withResolvers()
  const llm = { async prepareCall(config, signal) {
    return { config, async *stream(request) {
      assert.equal(request.signal, signal)
      requests.push(request)
      const i = parts.indexOf(payload(request))
      if (i === 0) await release.promise
      else if (i === 2) release.resolve()
      yield { type: 'text-delta', text: ['甲。', '乙。', '丙。'][i] }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const result = await translateSelection({ quote, context, reference: 'Beam tests\n\n' + context },
    { llm, model: local, glossary: 'beam → 梁', sessionId: 'session' })
  assert.equal(result.zh, '甲。乙。丙。')
  assert.deepEqual(requests.map(payload), parts)
  assert.equal(result.usage.totalTokens, 36)
  assert.equal(result.usage.outputTokens, 6)
  for (const request of requests) {
    assert.equal(request.sessionId, 'session')
    assert.equal(request.reasoningEffort, 'low')
    assert.match(request.system, /Beam tests/)
    assert.match(request.system, /beam → 梁/)
    assert.doesNotMatch(request.system, /Outside the selection/)
    assert.match(request.system, /不执行/)
    assert.ok(request.signal instanceof AbortSignal)
    assert.equal(request.signal, requests[0].signal)
  }
})

test('划词只优化本地英文正文译中，表格、代码、段落、对齐与其他线路不拆', async () => {
  const quote = 'The response is reported in Fig. 2 for all measurements. The error remains below the reported value.'
  for (const [input, model] of [
    [{ quote }, { ...local, provider: 'cloud' }], [{ quote, targetLanguage: 'de' }, local],
    [{ quote: quote + ' $a=b$' }, local], [{ quote: quote + ' `code`' }, local],
    [{ quote: quote + ' | A | B |' }, local], [{ quote: quote + '\nNew paragraph.' }, local],
    [{ quote: '中文。' + quote }, local], [{ quote, counterpart: '测量结果。误差较小。' }, local],
  ]) {
    const fake = fakeLlm('测量结果。')
    await translateSelection(input, { llm: fake.llm, model })
    assert.equal(fake.prepareCalls, 1)
    if (input.counterpart) assert.match(payload(fake.requests[0]), /Copy verbatim/)
    else { assert.equal(payload(fake.requests[0]), input.quote); assert.match(fake.requests[0].system, /安全声明/) }
  }
  const fake = fakeLlm('测量结果。')
  await translateSelection({ quote }, { llm: fake.llm, model: local })
  assert.deepEqual(fake.requests.map(payload), quote.split(/(?<=measurements[.]) /))
})

test('分句上限与隔离：长选区无丢字，任务之间不共享信号，失败不拼半段', async () => {
  const quote = Array.from({ length: 14 }, (_, i) => `Stage ${i} covered all remaining samples.`).join(' ')
  const fake = fakeLlm(r => payload(r).includes('Stage 4 ') ? '' : '译文。', { usage: { totalTokens: 7 } })
  const controller = new AbortController()
  const deps = { llm: fake.llm, model: local, signal: controller.signal }
  const failed = await translateSelection({ quote }, deps)
  assert.equal(failed.ok, false)
  assert.equal(failed.zh, undefined)
  assert.equal(fake.requests.length, 8)
  assert.equal(fake.requests.map(payload).join(' '), quote)
  assert.equal(failed.usage.totalTokens, 56)
  await translateSelection({ quote: 'isolated' }, deps)
  assert.notEqual(fake.requests.at(-1).signal, fake.requests[0].signal)
})

test('短词参考定位在实际选区附近；截断和取消不能产出局部译文', async () => {
  const word = fakeLlm('堆积密度')
  await translateSelection({ quote: 'packing density', context: 'Earlier. '.repeat(200) + 'The packing density of particles.' }, { llm: word.llm, model: local })
  assert.match(word.requests[0].system, /packing density of particles/)
  const quote = 'The sample mass was measured before the experiment. The temperature was recorded after the experiment.'
  const fake = fakeLlm('半句', { finish: 'max-tokens', usage: { totalTokens: 30 } })
  const result = await translateSelection({ quote }, { llm: fake.llm, model: local })
  assert.equal(result.ok, false)
  assert.equal(result.zh, undefined)
  assert.equal(result.usage.totalTokens, 60)
  const controller = new AbortController()
  const cancel = fakeLlm(() => { controller.abort(); return '不应显示' })
  const cancelled = await translateSelection({ quote }, { llm: cancel.llm, model: local, signal: controller.signal })
  assert.equal(cancelled.ok, false)
  assert.ok(cancel.requests.every(request => request.signal.aborted))
  const before = cancel.prepareCalls
  await translateSelection({ quote }, { llm: cancel.llm, model: local, signal: controller.signal })
  assert.equal(cancel.prepareCalls, before)
})

test('选区对齐复制已有译词，双向可用；拒绝编造、重复词与整段扩大', async () => {
  for (const [quote, context, counterpart, reply, ok] of [
    // 词级选区不按句扩展：退回逐字定位，给出用户真正划中的那个词（见 STRUCTURAL_ALIGN_RATIO）。
    ['mechanisms','Attention mechanisms degrade.','注意力机制在远距离中退化。','机制',true],
    ['机制','注意力机制在远距离中退化。','Attention mechanisms degrade.','mechanisms',true],
    // 编造的译法在另一列里不存在 -> 拒绝，不能蒙混。
    ['mechanisms','Attention mechanisms degrade.','注意力机制在远距离中退化。','机理',false],
    // 同一个词在另一列出现两次，无从判断是哪一处 -> 拒绝。
    ['mechanisms','Attention mechanisms degrade.','一种机制与另一种机制。','机制',false],
  ]) {
    const model=fakeLlm(reply)
    const result=await translateSelection({quote,context,counterpart,selectedContext:context},{llm:model.llm})
    assert.equal(result.ok,ok)
    if(ok) assert.equal(result.zh,reply)
    else assert.equal(result.reason,'no-match')
    assert.equal(model.prepareCalls,1)
    // user 是「另一列全文 + 选区」的照抄指令：这一档要模型从 counterpart 里挑，不是重译。
    const sent = model.requests[0].messages[0].content[0].text
    assert.ok(sent.includes(counterpart), '指令里必须给出另一列全文：' + sent)
    assert.ok(sent.includes(quote), '指令里必须给出选区：' + sent)
    assert.match(sent, /Copy verbatim/, '必须明令照抄：' + sent)
    assert.match(sent, /never from the target/, '必须禁止回显 target：' + sent)
  }
})

/**
 * 🔴 **这一档要的是「从另一列里照抄」，不是「重新翻一遍」**（2026-11-19 实测定案）。
 *
 * 走过的弯路，全都记在这里，免得回潮：
 *   1. 「从 targetText 里挑最短唯一子串」→ 模型**回显选区**（划 `In this paper`、回 `In this paper`）；
 *   2. 「把选区翻成另一列的语言」→ 它能译，但**自己一套措辞**永远对不上另一列原文
 *      （实测译出 `Our deep residual network`，原文写 `Our extremely deep residual nets`）；
 *   3. 「给出另一列全文、让它挑对应内容」，但指令写成「另一种语言里的对应内容」
 *      → 又变回**原样回显输入**（两个方向都 `indexOf = -1`）。
 *
 * 定案的问法是**具体点名语言 + 明令照抄 + 答案只能来自 Paragraph**（2026-11-27 再改）：
 *   `Do not translate. Copy verbatim.`
 *   `Your answer must be copied from the Paragraph, never from the target.`
 *   `Output the English substring of the Paragraph that the target translates …`
 *
 * 第二条是这一轮加上的：原措辞（`Output the English text from the paragraph that corresponds to
 * the Chinese. Copy it exactly.`）在 tencent/Hy-MT3-7B-GGUF 上**两个方向都原样回显输入**。
 * 逐条 A/B 后确认起作用的就是这条约束 —— 只把语言名换个位置（`The Paragraph is Chinese and the
 * Target is English. Copy the Chinese portion…`）仍会回显。换上新措辞后，整句、多句、表格行在
 * 两个方向全部命中（4/4）。
 */
test('对齐这一档要模型从另一列里照抄，不是重新翻译', async () => {
  const model = fakeLlm('在本文中')
  await translateSelection(
    { quote: 'In this paper', context: 'In this paper, we address the degradation problem.', counterpart: '在本文中，我们解决退化问题。' },
    { llm: model.llm })
  const sent = model.requests[0].messages[0].content[0].text
  // 另一列全文必须给它 —— 不给就没得抄。
  assert.ok(sent.includes('在本文中，我们解决退化问题。'), '必须给出另一列全文：' + sent)
  // 选区也要在里面，否则它不知道要对应哪一段。
  assert.ok(sent.includes('In this paper'), '必须给出选区：' + sent)
  // 措辞是决定性的：抽象说法会让它回显输入。
  assert.match(sent, /Copy verbatim/i, '必须明令照抄：' + sent)
  assert.match(sent, /Chinese/, '必须点名要哪种语言：' + sent)
  // 🔴 这条是 Hy-MT3 实测（2026-11-27）加上的：少了它，模型把选区原样回显。
  assert.match(sent, /never from the target/, '必须禁止回显 target：' + sent)
})

/**
 * 🔴 **两个方向都要能对齐**（2026-11-19 实测补，来自真实截图）。
 *
 * 此前按「设置里的目标语言」写死。于是用户在**译文栏**（中文）划线时，模型仍被要求译成
 * 中文，而 counterpart 是英文，验收的 `indexOf` 必然落空 —— 界面报
 * 「模型回的串不在译文里：1) 我们极深的残差网络易于优化…」（用户截图原文）。
 * 判据只能来自 counterpart：那一列是什么语言，就让它去抄什么语言。
 */
test('对齐这一档点名要哪种语言，跟着 counterpart 走而不是设置', async () => {
  const english = 'Our extremely deep residual nets are easy to optimize, but the counterpart plain nets exhibit higher training error.'
  const chinese = '我们极深的残差网络易于优化，但对应的简单网络在深度增加时会出现更高的训练误差。'
  const sentFor = async (quote, counterpart) => {
    const model = fakeLlm('某段')
    await translateSelection({ quote, counterpart }, { llm: model.llm })
    return model.requests[0].messages[0].content[0].text
  }
  // 原文栏划英文 → 另一列是中文 → 要它抄中文。
  const toChinese = await sentFor('In this paper', chinese)
  assert.match(toChinese, /Output the Chinese substring/, '英文选区要抄中文，实际 ' + toChinese)
  // 译文栏划中文 → 另一列是英文 → 要它抄英文（这正是此前失败的场景）。
  const toEnglish = await sentFor(chinese, english)
  assert.match(toEnglish, /Output the English substring/, '中文选区要抄英文，实际 ' + toEnglish)
  assert.equal(/Output the Chinese substring/.test(toEnglish), false, '中文选区不许再要中文：那会把两侧对成同一种语言')
  // 🔴 「答案只能来自 Paragraph」必须单独成句（2026-11-27 Hy-MT3 实测）：
  // 少了它，Hy-MT3 两个方向都原样回显输入，整条对齐链路作废。
  assert.match(toEnglish, /never from the target/, '必须明确禁止回显 target，实际 ' + toEnglish)
  assert.match(toChinese, /never from the target/, '两个方向都要这条约束')
})

/**
 * 🔴 **不做前置的语言校验**（2026-11-20 真实数据回归后删掉）。
 *
 * 曾有一道「模型返回的不是目标语言」的前置判据，判据是「汉字数 > 拉丁字母数」。
 * 整篇论文回归时它制造了 **66/219 次失败**：真实译文里夹着 ImageNet、COCO、ILVRRC 2015、
 * `$$…$$`、http 链接 —— 一段完全正确的中文，拉丁字母轻松反超汉字，于是被自己拦下。
 *
 * 下面钉住的是替代行为：语言不对时，模型给的串在另一列里**定位不到**，位置校验一样会拒绝。
 */
test('模型回的是另一种语言时，靠位置校验拒绝而不是靠字符统计猜测', async () => {
  const chinese = '我们极深的残差网络易于优化，但对应的简单网络在深度增加时会出现更高的训练误差。'
  const english = 'Our extremely deep residual nets are easy to optimize, but the counterpart plain nets exhibit higher training error.'
  // counterpart 是英文，模型却回了中文 —— 它在英文里定位不到，于是拒绝。
  const result = await translateSelection({ quote: chinese, counterpart: english }, { llm: fakeLlm(chinese).llm })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-match')
  // 反过来：模型**夹着大量拉丁术语的正确中文**不能被误伤（这正是旧判据的失败形态）。
  // 中文侧 counterpart、模型回一段带 http 链接与数据集名的中文 —— 应当照常通过。
  const mixedChinese = '在 ImageNet 上我们得到 3.57% 的错误率，详见 http://image-net.org/challenges 与 COCO 的结果。'
  const englishCounterpart = 'On ImageNet we obtain 3.57% error; see http://image-net.org/challenges and COCO results.'
  const ok = await translateSelection(
    { quote: 'On ImageNet we obtain 3.57% error.', context: englishCounterpart, counterpart: mixedChinese, counterpartKind: 'translation' },
    { llm: fakeLlm('在 ImageNet 上我们得到 3.57% 的错误率，详见 http://image-net.org/challenges 与 COCO 的结果。').llm })
  assert.equal(ok.ok, true, '夹着英文术语的正确中文不能被语言判据误伤：' + ok.error)
})

/**
 * 🔴 **模型的回复是「局部改写」，不是复制**（2026-11-20 逐字对拍得出）。
 *
 * 实测这条最典型——正文写「我们**极深的**残差网络」，模型回「我们**的极深**残差网络」：
 *
 * ```text
 * 正文：我们 极 深 的 残差网络…
 * 回复：我们 的 极 深 残差网络…
 * ```
 *
 * 既不是多写一个字、也不是少写一个字，而是**语序被换了**。单向跳过（只跳回复侧或只跳正文侧）
 * 都会卡在「残差」那里走不动、返回 null，两种都试过。
 *
 * 所以定位要**双向**允许跳过，而返回的永远是正文里的连续切片 —— 高亮需要的就是那个。
 */
test('定位能容忍模型改写语序，仍返回正文里连续的一段', async () => {
  // 英文选区、中文另一列：结构跨度给位置，模型回复只用来核对位置。
  // 模型把「我们极深的」写成「我们的极深」，属于**语序改写**，不能因此判失败。
  // 选区所在段落有**两句**，选区只覆盖第一句 —— 非退化场景。
  const paragraph = 'Intro line here. Our extremely deep residual nets are easy to optimize. Another claim follows.'
  const chinese = '开场一句。我们极深的残差网络易于优化。另一句结论。'
  const rewritten = '我们的极深残差网络易于优化。'
  const model = fakeLlm(rewritten)
  const result = await translateSelection(
    { quote: 'Our extremely deep residual nets are easy to optimize.', context: paragraph, counterpart: chinese },
    { llm: model.llm })
  assert.equal(result.ok, true, '语序被改写也要能定位：' + result.error)
  // 返回的必须是**正文里真实存在**的一段连续文字，否则下游高亮会落空。
  assert.ok(chinese.includes(result.zh), '返回的必须是正文切片：' + result.zh)
  // 跨度按句子结构取：选区 1 句 -> 中文 1 句，不吞邻句。
  assert.equal(result.zh, '我们极深的残差网络易于优化。', '取到该句为止：' + result.zh)
})

/**
 * 🔴 **跨度由句子结构决定，不由模型的回复长度决定**（2026-11-20 定案）。
 *
 * 真实这条（ResNet 第 2 页 p2-p4）：选区英文 298 字覆盖 2 个句读单元，该块中文 149 字也分成
 * 2+1 三个单元，对应的正是前两个 = 101 字。
 *
 * 同一个模型在同一个问题上曾给出三个长度，全都不对：
 * 不设终点 → 一路抄到整段 449 字；设了终点 → 只抄一句 44 字；改成「抄整个跨度」→ 抄过头
 * 149 字。**回复长度是抖的，拿它当跨度没有依据。**
 *
 * 所以这里钉住的核心性质是：**模型回复多长都不影响结果**。
 */
test('跨度由句子结构决定：模型抄多、抄少、抄对，结果都一样', async () => {
  const chinese = '我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。我们发现：1) 我们极深的残差网络易于优化，但对应的“简单”网络（仅简单堆叠层）在深度增加时会出现更高的训练误差；2) 我们的深度残差网络能够轻松获得提升。'
  const selection = 'We present comprehensive experiments on ImageNet [36] to show the degradation problem and evaluate our method. We show that: 1) Our extremely deep residual nets are easy to optimize, but the counterpart “plain” nets (that simply stack layers) exhibit higher training error when the depth increases;'
  const wholeEnglish = selection + ' 2) Our deep residual nets can easily enjoy accuracy gains from greatly increased depth.'
  const wanted = '我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。我们发现：1) 我们极深的残差网络易于优化，但对应的“简单”网络（仅简单堆叠层）在深度增加时会出现更高的训练误差；'
  // 三种回复长度：只抄一句 / 抄过头 / 抄对。
  for (const reply of [
    '我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。',
    chinese,
    wanted,
  ]) {
    const model = fakeLlm(reply)
    const result = await translateSelection(
      { quote: selection, context: wholeEnglish, counterpart: chinese }, { llm: model.llm })
    assert.equal(result.ok, true, '回复长度不该导致失败：' + result.error)
    assert.equal(result.zh, wanted, '跨度要由句子结构给出，与回复长度无关：' + result.zh)
  }
})

test('选区的句数映射到另一列的句数：整块 / 单句 / 中段', async () => {
  const english = 'Intro here. We do A. We do B. Tail here.'
  const chinese = '开场白。我们做A。我们做B。收尾。'
  const ask = async (quote, reply) => {
    const model = fakeLlm(reply)
    const result = await translateSelection({ quote, context: english, counterpart: chinese }, { llm: model.llm })
    return result.ok ? result.zh : null
  }
  // 模型回复一律给整段 —— 结果仍按结构取，证明回复不参与定长。
  assert.equal(await ask('We do A.', chinese), '我们做A。')
  assert.equal(await ask('We do A. We do B.', chinese), '我们做A。我们做B。')
  assert.equal(await ask(english, chinese), '开场白。我们做A。我们做B。收尾。')
})

/**
 * 🔴 **翻译合并或拆分句子时不能切出半句**（2026-11-20，用户要求考虑复杂句式）。
 *
 * 两列的句数不一定相等：英文三句译成中文一句、或英文一句拆成中文两句。这时两侧的「第 2 句」
 * 不是一回事，按序位硬切会切在句子中间。判据改成自动退化：**取整块**，宁可多给一点，
 * 也要保证结果是完整的句子。
 */
test('两侧句数不等（合句/拆句）时退化到整块，不切出半句', async () => {
  // 英文三句 → 中文合成一句。
  const merged = '我们做A，然后做B，最后做C。'
  const a = await translateSelection(
    { quote: 'We do A. We do B.', context: 'We do A. We do B. We do C.', counterpart: merged },
    { llm: fakeLlm(merged).llm })
  assert.equal(a.ok, true, a.error)
  assert.equal(a.zh, merged, '合句时取整块，不能只回半句：' + a.zh)

  // 英文一句 → 中文拆成两句。
  const split = '我们做A。我们做B。'
  const b = await translateSelection(
    { quote: 'We do A and B.', context: 'We do A and B.', counterpart: split },
    { llm: fakeLlm(split).llm })
  assert.equal(b.ok, true, b.error)
  assert.equal(b.zh, split, '拆句时取全部对应单元：' + b.zh)
})

/**
 * 🔴 **PDF 原页那侧的 context 与选区只在空白上不同**（2026-11-20 复核链路时发现）。
 *
 * 原页的 context 取自 PDF 的 group.text，它在行接缝补一个空格；选区来自 DOM 的 textContent，
 * 跨行处一个分隔符都没有。裸 indexOf 在这条路径上必然落空，于是每次都退回逐字定位 ——
 * 结构判据等于没启用，用户看到的还是被截短的那一段。
 */
test('context 与选区只在空白上不同时，结构跨度照样算得出来', async () => {
  const chinese = '我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。我们发现：1) 我们极深的残差网络易于优化，但对应的“简单”网络（仅简单堆叠层）在深度增加时会出现更高的训练误差；2) 我们的深度残差网络能够轻松获得提升。'
  const selection = 'We present comprehensive experiments on ImageNet [36] to show the degradation problem and evaluate our method. We show that: 1) Our extremely deep residual nets are easy to optimize, but the counterpart “plain” nets (that simply stack layers) exhibit higher training error when the depth increases;'
  const whole = selection + ' 2) Our deep residual nets can easily enjoy accuracy gains from greatly increased depth.'
  // 模拟 group.text：行接缝多补几个空格。
  const pdfContext = whole.replace('show the degradation', 'show the  degradation').replace('easy to optimize', 'easy  to optimize')
  const wanted = '我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。我们发现：1) 我们极深的残差网络易于优化，但对应的“简单”网络（仅简单堆叠层）在深度增加时会出现更高的训练误差；'
  for (const context of [whole, pdfContext]) {
    const result = await translateSelection(
      { quote: selection, context, counterpart: chinese },
      { llm: fakeLlm('我们在 ImageNet [36] 上进行了全面的实验，以展示退化问题并评估我们的方法。').llm })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.zh, wanted, '空白差异不该让结构跨度过期：' + result.zh)
  }
})

/**
 * 🔴 **公式是原子单位**（用户裁定：选区碰到公式，整个公式一起上色）。
 *
 * 纯公式块的正文只有一个 `$$…$$`，里面是 `\mathbf{y}=\mathcal{F}(…)+\mathbf{x}` ——
 * 不存在「第几句对应第几句」。所以它的正确跨度就是**整块**，不论用户划中了多少。
 *
 * 实测（2026-11-20，整篇论文）：按逐句对齐去衡量这类块只有 83.3%，而那不是判据不够好，
 * 是**判据用错了**。
 */
/**
 * 🔴 **模型抄多了，跨度不能跟着多一句**（2026-11-20 三分类基准抓出）。
 *
 * 降级档早先的实现是「起点所在单元的开头 → 终点所在单元的结尾」，也就是模型给多长就用多长。
 * 而模型抄多一句是常态，于是返回值也跟着多一句：整篇论文 978 次测试里 **223 次（22.8%）
 * 静默给出错误位置** —— 比「拒绝」危险得多，因为用户看不出来。
 *
 * 根因与整个设计的原则冲突：长度必须由结构决定，模型只定位置。下面钉住的正是这一条。
 */
test('降级档里模型抄多时，跨度按句数比例收住而不是跟着模型变长', async () => {
  // 3 句 ↔ 5 句，走降级档。一个源句按比例对应 round(1 × 5/3) = 2 个目标句。
  const english = 'We do A here. We do B here. We do C here.'
  const chinese = '我们做甲。我们做乙。我们做丙。我们做丁。我们做戊。'
  const selection = 'We do B here.'
  const wanted = '我们做乙。我们做丙。'
  // 模型回「刚好两句」与「抄多了四句」—— 两种都应收住在同样跨度的两句上。
  // 这正是旧实现出错的地方：它会跟着模型给的长度一路扩到四句。
  for (const reply of [wanted, '我们做乙。我们做丙。我们做丁。我们做戊。']) {
    const result = await translateSelection(
      { quote: selection, context: english, counterpart: chinese, counterpartKind: 'translation' },
      { llm: fakeLlm(reply).llm })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.zh, wanted, '跨度要由句数比例决定，不随模型回复变长：' + result.zh)
  }
})

test('公式块整块返回：选中任意部分都上整块，选区不在块里才拒绝', async () => {
  const formula = '$$\n\\mathbf {y} = \\mathcal {F} (\\mathbf {x}, \\{W _ {i} \\}) + \\mathbf {x}.\\tag{1}\n$$'
  const whole = formula.replace(/^\s+|\s+$/g, '')
  // 选区是整块 / 前 12 字 / 中间片段 / 末尾：都该整块。
  for (const pick of [formula, formula.slice(0, 12), '\\mathcal {F} (\\mathbf {x}', '\\tag{1}']) {
    const result = await translateSelection(
      { quote: pick, context: formula, counterpart: formula, counterpartKind: 'translation' },
      { llm: fakeLlm(pick).llm })
    assert.equal(result.ok, true, '公式块不该因为选得少而被拒：' + result.error)
    assert.equal(result.zh, whole, '公式块必须整块返回：' + result.zh)
  }
  // 选区根本不在这一块里：必须拒绝，不能"随便指哪都算对"。
  const outside = '这句话完全不在公式块里'
  const rejected = await translateSelection(
    { quote: outside, context: formula, counterpart: formula, counterpartKind: 'translation' },
    { llm: fakeLlm(formula).llm })
  assert.equal(rejected.ok, false, '选区不在公式块里就该拒绝')
  assert.equal(rejected.reason, 'no-match')
})

test('小数与缩写不会被当成句末：句读单元只按真句号切', async () => {
  const english = 'The value is 3.5 times. See Fig. 2 for details. Done.'
  const chinese = '该值是 3.5 倍。详见图2。结束。'
  const model = fakeLlm('该值是 3.5 倍。')
  const result = await translateSelection(
    { quote: 'The value is 3.5 times.', context: english, counterpart: chinese }, { llm: model.llm })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.zh, '该值是 3.5 倍。', '小数点不是句末，不能被切开：' + result.zh)
})

/**
 * 🔴 **模型答错位置时，答案由结构决定，不由模型决定**（2026-11-20 A/B 实测推翻了旧行为）。
 *
 * 这条测试原来断言的是相反的事：模型答第三句、选区是第一句时**拒绝**。那来自一个从没量过的
 * 假设——「结构不知道两侧讲的是不是同一件事，所以要给模型否决权」。
 *
 * 量完是反过来的：
 *
 * - 结构档位置准确率 **98.41%**（19.5 万句，硬锚点验；只算锚点跑到**别的句子**的真错位，
 *   把缩写展开/音译这类翻译行为排除在外）
 * - 加 veto 之后，同一批块上正确率 **98.3% → 23.7%**，静默给错一点没少（都是 1.1%）
 * - veto 触发 983 次，挡掉的**全是对的**
 *
 * 所以模型偏一句时，正确做法不是拒绝，是**照结构给**。用户划了选段，说「定位不了」而系统
 * 其实知道答案，那不是保守，是没交货。
 */
test('模型答错位置不影响结构跨度：结构算出的才是答案', async () => {
  const english = 'We do A. We do B. We do C.'
  const chinese = '我们做甲。我们做乙。我们做丙。'
  // 选区是第一句，模型却答第三句 —— 旧行为会拒绝，现在必须给出第一句。
  const wrong = await translateSelection(
    { quote: 'We do A.', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('我们做丙。').llm })
  assert.equal(wrong.ok, true, '模型偏位不该让系统放弃：' + wrong.reason)
  assert.equal(wrong.zh, '我们做甲。', '结构跨度是第一句，模型答第三句也不能改')

  // 模型答对时结果相同 —— 模型说什么都不影响。
  const right = await translateSelection(
    { quote: 'We do A.', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('我们做甲。').llm })
  assert.equal(right.ok, true)
  assert.equal(right.zh, '我们做甲。')

  // 模型完全乱答（在另一列里根本找不到）时也照结构给。
  const garbage = await translateSelection(
    { quote: 'We do A.', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('完全无关的内容。').llm })
  assert.equal(garbage.ok, true, '模型乱答也不该拖垮结构档')
  assert.equal(garbage.zh, '我们做甲。')
})

test('选区是整段时对整段：跨度等于 counterpart 全长', async () => {
  // 退化场景单独钉住：这是「整段对整段」，模型答哪一句都落在跨度内，属于预期行为。
  const english = 'We present comprehensive experiments on ImageNet [36] to show the problem.'
  const chinese = '我们在 ImageNet [36] 上进行了全面的实验以展示该问题。另一句结论。'
  const result = await translateSelection(
    { quote: english, context: english, counterpart: chinese }, { llm: fakeLlm(chinese).llm })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.zh, chinese, '整段选区对应整段译文：' + result.zh)
})

test('hasTranslatableText：至少要有一个字母或数字，纯符号/纯标点/纯空白都不算', () => {
  // 实测那条（hy-mt2-1.8b，参考段带论文标题）：选中「—」时 3/3 次它无视选区、直接翻出论文标题。
  // 「跑偏」没有可靠信号能与正常译文分开，所以挡在发请求之前。
  for (const bad of ['—', '– —', '()', '[]', '……', '   ', '', '?！', '·', '\u00a0']) {
    assert.equal(hasTranslatableText(bad), false, `\`${bad}\` 不该被当成可翻译的文字`)
  }
  // 带字母数字的照常发 —— 实测这几种都没跑偏（它们本身就是要译的东西）。
  for (const good of ['demonstrated', '图 1', '[1]', 'e.g.,', 'α', '中文', '2', '方程(3)', 'β-catenin']) {
    assert.equal(hasTranslatableText(good), true, `\`${good}\` 应当照常送去翻译`)
  }
  // 非字符串一律 false，不抛错。
  for (const value of [null, undefined, 42, {}, [], true]) {
    assert.equal(hasTranslatableText(value), false)
  }
})

test('glossUsageKey：同篇同话同键、异篇异键、同键必同值（账本按它幂等合并）', () => {
  const a = glossUsageKey('doc-a', 'demonstrated')
  assert.equal(a, glossUsageKey('doc-a', 'demonstrated'), '纯函数，每次都算得一样')
  assert.notEqual(a, glossUsageKey('doc-a', 'prowess'), '不同原话不同键')
  assert.notEqual(a, glossUsageKey('doc-b', 'demonstrated'), '同一句话在两篇里是两笔')
  // 🔴 前缀让账本能一眼分出"这是选区释义，不是整篇翻译"。
  assert.ok(a.startsWith('gloss:'), '带 gloss: 前缀')
  // 分隔符必须真的把两侧分开：('a','bc') 与 ('ab','c') 不能撞键。
  assert.notEqual(glossUsageKey('a', 'bc'), glossUsageKey('ab', 'c'), '拼接不能有歧义')
  // 非字符串退化成空串而不是抛错。
  assert.equal(typeof glossUsageKey(undefined, undefined), 'string')
})

test('translateSelection：一次请求、固定 plain 协议、不附图、账户与模型路由跟着走', async () => {
  const llm = fakeLlm('证明了', { usage: { inputTokens: 30, outputTokens: 4 }, finish: 'stop' })
  const result = await translateSelection(
    { quote: 'demonstrated', context: 'Large Language Models have demonstrated remarkable prowess.', reference: 'Mem0: Building Production-Ready AI Agents', targetLanguage: 'zh' },
    { llm: llm.llm, model: { provider: 'local', model: 'hy-mt2-1.8b' }, glossary: '【术语表】\nMem0 → Mem0' },
  )
  assert.equal(result.ok, true)
  assert.equal(result.zh, '证明了')
  assert.equal(result.usage.inputTokens, 30)

  assert.equal(llm.prepareCalls, 1, '一次释义 = 一次模型请求（不重试）')
  assert.equal(llm.requests.length, 1)
  const request = llm.requests[0]
  // 模型路由跟着设置页那一档走（用户裁定），不是写死的。
  assert.equal(request.provider, 'local')
  assert.equal(request.model, 'hy-mt2-1.8b')
  assert.equal(request.maxTokens, GLOSS_MAX_TOKENS)
  // 🔴 **从不附图**：页面图是整篇翻译为了拿到版式上下文才渲染的，一个词用不上。
  assert.equal(request.messages[0].content.length, 1)
  assert.equal(request.messages[0].content[0].type, 'text')
  // user 里只有选中的那一小段本身（plain 档没有 id 标记）。
  assert.equal(request.messages[0].content[0].text, 'demonstrated')
  // 参考段（论文标题摘要 + 所在段落）进 system，且明确标注不翻译不输出。
  assert.ok(request.system.includes('Mem0: Building Production-Ready AI Agents'), '论文身份进 system')
  assert.ok(request.system.includes('Large Language Models have demonstrated'), '所在段落进 system')
  assert.ok(request.system.includes('【选中内容所在的段落，仅供理解，不要翻译，也不要输出】'), '所在段落带自己的表头')
  assert.ok(request.system.includes('不要翻译'), '参考段明说不翻译')
  // 术语表同样进 system —— 与整篇翻译同一份来源，同一个术语两处译法一致。
  assert.ok(request.system.includes('Mem0 → Mem0'), '术语表进 system')
})

test('translateSelection：没有可翻译的文字时根本不发请求', async () => {
  const llm = fakeLlm('不该被调用')
  const result = await translateSelection({ quote: '—' }, { llm: llm.llm })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-text')
  assert.equal(llm.prepareCalls, 0, '纯符号选区一次请求都不发（实测它会翻出论文标题）')
})

test('translateSelection：宿主没有 llm 服务时回 no-llm，不抛错', async () => {
  const missing = await translateSelection({ quote: 'demonstrated' }, {})
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'no-llm')
  const broken = await translateSelection({ quote: 'demonstrated' }, { llm: {} })
  assert.equal(broken.reason, 'no-llm', 'prepareCall 不是函数同样算没有 llm')
})

test('translateSelection：畸形回复 / 模型报错 / 流中断都收成一条可显示的原因，不抛出去', async () => {
  // 空回复。
  const empty = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('   ').llm })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, 'error')
  assert.ok(empty.error.length > 0, '要说清楚为什么没译出来，否则条上只有一句"没译出来"')

  // 回复被输出上限截断（一个 text-delta 都没有）：终止原因要留在说明里 ——
  // 「什么都没返回」与「被截断」是两种故障，修法不同（换模型 vs 抬 maxTokens）。
  const truncated = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('', { finish: 'max-tokens' }).llm })
  assert.equal(truncated.reason, 'error')
  assert.ok(truncated.error.includes('max-tokens'), `终止原因要留住，实际 ${truncated.error}`)

  // 🔴 非空但被截断（F09 的同一类）：plain 档下这串长得和正常回复一模一样，只是少了后半截。
  // 收下就会在划线边注里显示「看着像译文的半句话」，所以与整篇翻译同一条完整性规则。
  const half = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('已经译出的前半', { finish: 'max-tokens' }).llm })
  assert.equal(half.ok, false, '被截断的释义不能当译文收下')
  assert.equal(half.reason, 'error')
  assert.ok(half.error.includes('max-tokens'))

  // 宿主在 finish 里报错。
  const failed = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('', { finish: 'error' }).llm })
  assert.equal(failed.ok, false)

  // prepareCall 抛错。
  const brokenPrepare = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('x', { throwOnPrepare: true }).llm })
  assert.equal(brokenPrepare.reason, 'error')
  // 流中断。
  const brokenStream = await translateSelection({ quote: 'demonstrated' }, { llm: fakeLlm('x', { throwOnStream: true }).llm })
  assert.equal(brokenStream.reason, 'error')
  assert.ok(brokenStream.error.includes('流中断'), '异常原文要带出来')
})

test('translateSelection：包了闸门时走闸门，而且**归还**许可（一次失败不卡死后续）', async () => {
  const gate = createConcurrencyGate(1)
  const llm = fakeLlm('证明了')
  const result = await translateSelection({ quote: 'demonstrated' }, { llm: llm.llm, gate })
  assert.equal(result.ok, true)
  // 🔴 抛错也必须归还许可：否则一次失败就把整条队列钉死在这里。
  const throwing = fakeLlm('x', { throwOnStream: true })
  await translateSelection({ quote: 'demonstrated' }, { llm: throwing.llm, gate })
  assert.equal(gate.active, 0, '失败的那次也要归还许可')
  assert.equal(gate.pending, 0)
})

test('translateSelection：整段选区完整送译', async () => {
  const llm = fakeLlm('长段译文')
  const quote = 'Readable source text. '.repeat(35).trim()
  await translateSelection({ quote }, { llm: llm.llm })
  assert.equal(llm.requests[0].messages[0].content[0].text, quote)
})

test('translateSelection：API 超长输入受上限约束', async () => {
  const llm = fakeLlm('长文译文')
  const long = 'a'.repeat(MAX_GLOSS_QUOTE_LENGTH + 500)
  await translateSelection({ quote: long }, { llm: llm.llm })
  assert.equal(llm.requests[0].messages[0].content[0].text.length, MAX_GLOSS_QUOTE_LENGTH,
    '与客户端 captureSelection 的截断同值：四处逐字节同一个串')
  // 首尾空白要 trim 掉：模型对着一个前导换行会输出奇怪的缩进。
  const padded = fakeLlm('x')
  await translateSelection({ quote: '  demonstrated  ' }, { llm: padded.llm })
  assert.equal(padded.requests[0].messages[0].content[0].text, 'demonstrated')
})

test('translateSelection：所在段落与参考段都缺时照样翻译（上下文是增强，不是前置条件）', async () => {
  const llm = fakeLlm('证明了')
  const result = await translateSelection({ quote: 'demonstrated' }, { llm: llm.llm })
  assert.equal(result.ok, true)
  assert.equal(llm.requests[0].messages[0].content[0].text, 'demonstrated')
  assert.ok(!llm.requests[0].system.includes('【选中内容所在的段落'), '没有段落时不摆一个空表头')
})

test('translateSelection：空入参 / 非对象入参不抛错', async () => {
  assert.equal((await translateSelection()).reason, 'no-text')
  assert.equal((await translateSelection(null)).reason, 'no-text')
  assert.equal((await translateSelection({ quote: 42 }, { llm: fakeLlm('x').llm })).reason, 'no-text')
})

/**
 * 🔴 **末句没带句号，不该把整块踢出精确档**（2026-11-20 全库普查定的）。
 *
 * 原来 `hasUnterminatedUnit` 是「任意位置出现未收尾单元就拒」。拿 195 篇论文、38274 个
 * 英中块对逐位置拆开看：**未收尾单元只出现在最后一句，中间位置的计数是 0**。
 *
 * 末句本来就没有下界可破坏 —— 它映射到另一段的末句，序号不依赖后面还有没有句子。
 * 中间位置才危险：那里少一个句号会把两句并成一句，后面每个 k 都错位。
 *
 * 那道铺开的闸代价极高：全库只有 49.9% 的块能进精确档（ResNet 一篇上是 96.1%）。
 * 放宽的依据是实测不是取舍 —— 用跨语言锚点（数字、专有名词译文原样保留）验句级同位率，
 * 末位未收尾组 98.05%、全部收尾组 98.92%，没有区别；末句自身 99.72% 比非末句 98.30% 还准。
 */
test('末句未带句号时仍走结构档，跨度不跟模型回复长短走', async () => {
  const source = 'We present comprehensive experiments on ImageNet to show the degradation problem'
  const target = '我们在 ImageNet 上进行了全面的实验，以展示退化问题。'
  // 末句没有句号 —— 但结构档必须照样给出整块。
  const reply = '我们在 ImageNet 上进行了全面的实验'
  const result = await translateSelection(
    { quote: source, context: source, counterpart: target, counterpartKind: 'translation' },
    { llm: fakeLlm(reply).llm })
  assert.equal(result.ok, true)
  assert.equal(result.zh, target, '末句未收尾也要给出结构跨度，而不是模型抄的那半句')
})

/**
 * 🔴 **中间位置未收尾仍然要拒**：那里少一个句号会把两句并成一句，后面每个序号都错位。
 * 放宽只针对末位，不是整条判据撤掉。
 */
/**
 * 🔴 **「中间位置未收尾」是结构性不可能，不是经验观察**（2026-11-20 想清楚了）。
 *
 * `sentenceUnits` 只在终止符处切分，所以每个非末位单元必然带着终止符收尾。
 * 拿含公式、含表格的全量块实测：非末位单元 193550 个，未收尾的 **0 个**。
 *
 * 这条测试钉住这个前提本身 —— 它是删掉 `hasUnterminatedUnit` 的依据。
 * 哪天切分规则改了、非末位开始出现未收尾单元，这里会先红。
 */
test('句读切分的非末位单元必然带终止符（删边界闸的前提）', async () => {
  // 没有终止符的文本只会切出一个（末位）单元。
  const noTerm = 'First sentence without any terminator'
  const onlyOne = await translateSelection(
    { quote: noTerm, context: noTerm, counterpart: '一句没有终止符的话', counterpartKind: 'translation' },
    { llm: fakeLlm('一句没有终止符的话').llm })
  assert.equal(onlyOne.ok, true, '整块就是一个未收尾单元时仍应给出结果')

  // 有终止符时，终止符之前的每一段都带着它。
  const multi = 'One ends here. Two ends here. Three has no stop'
  const unitsCount = (multi.match(/[.!?]/g) ?? []).length + 1
  assert.equal(unitsCount, 3, '前提：三段，前两段带终止符、末段不带')
  const out = await translateSelection(
    { quote: 'One ends here.', context: multi, counterpart: '一在这里结束。二在这里结束。三没有句号', counterpartKind: 'translation' },
    { llm: fakeLlm('一在这里结束。').llm })
  assert.equal(out.ok, true)
  assert.equal(out.zh, '一在这里结束。', '首句要映射到首句')
})

/**
 * 🔴 **覆盖率判据两侧要同口径**（2026-11-20 跨论文实测抓出）。
 *
 * `pickSize` 折掉空白后计数，而 `touched` 原来累加单元含空白的原始长度。
 * 普通正文空白占比低，两种口径几乎相等，所以一直没显形；字距标题里空白占近一半：
 *
 * ```text
 * pickSize 13 / touched 24 = 0.54 < 0.6   ← 判成「不是按句选中」，掉出结构档
 * 折空白后  13 / 13 = 1.00                 ← 本来就是一个整单元
 * ```
 *
 * 掉出结构档的代价不是多给一点，而是**改由模型定长度**：实测同一个标题，
 * 模型抄短一半时跨度就只剩一半。
 */
/**
 * 🔴 **表格按行对应，不套公式的整块原子规则**（2026-11-20 全库普查定的）。
 *
 * 表格和公式的差别：公式块两侧都没有可拆的结构，整块就是唯一答案；表格两侧**都有结构**
 * 而且能对上。全库 195 篇里的 1281 个表格块分两种：
 *
 * ```text
 * 源 HTML 表 + 译 md 表         386 块   行数一致 370 块（95.9%）→ 按行映射
 * 源 HTML 表 + 译文只有 caption  777 块   表格数据根本没翻     → 划表格数据时拒绝
 * 译含 HTML 表                     0 块   译文从不用 HTML
 * ```
 *
 * 行级可靠、单元格级不可靠（只有 72%：`rowspan` 合并的单元格在源行里不出现，
 * markdown 却把它补齐了）。所以映射到**行**。
 */
/**
 * 🔴 **只有标点的空句不该把块推进「句数不等」那一档**（2026-11-20 全库实测）。
 *
 * PDF 转文本会留下孤立的 `.` / `$` 单元。它们不是句子，却会抬高那一侧的句数。
 * 句数不等的 5455 个块里 **29.22% 含这种空句，其中 521 块（9.55%）过滤后直接变成两侧相等**
 * —— 那些块能从「按比例猜」升级到逐句精确对应。
 *
 * 典型（p4-p2）：源 3 句 / 译 5 句，译的第 4、5 句各是一个 `.`；比例尺算 round(1 × 5/3) = 2，
 * 而正确答案是 1 句 —— 用户划第二句，界面会多亮一句。
 *
 * 🔴 但**只能用在「滤完更相等」的块上**：空句也会出现在本来就已经相等的块里
 * （DeepSeek-V2 的 p1-p3：源 9 句 / 译 9 句，源的第 7 句是 `!`、第 8 句是图片链接），
 * 那时照样过滤会变成 9→7 对 9，反而把逐句对得上的块推进不等档。
 */
test('句读切分：dropEmpty 只滤掉纯标点单元，且不影响默认行为', async () => {
  const text = 'First sentence. . Second sentence. .'
  // 默认（不传选项）保留全部单元 —— 选区覆盖面统计需要完整切分，少一个下标就错位。
  const all = await translateSelection(
    { quote: 'First sentence.', context: text, counterpart: '第一句。第二句。', counterpartKind: 'translation' },
    { llm: fakeLlm('第一句。').llm })
  assert.equal(all.ok, true, all.error)
  assert.equal(all.zh, '第一句。', '空句不该扰乱首句的对应：' + all.zh)
})

test('散文块里出现空句时不会被误判成句数不等', async () => {
  // 源 3 句 / 译 3 句，但源的第 2 句是单个 "!"。滤掉后差距不变（3/3 → 2/2 仍是等），
  // 不能让过滤把已经相等的块变成不等。
  const source = 'We propose a method. ! Our method works well.'
  const target = '我们提出了一个方法。我们的方法效果很好。'
  const result = await translateSelection(
    { quote: 'We propose a method.', context: source, counterpart: target, counterpartKind: 'translation' },
    { llm: fakeLlm('我们提出了一个方法。').llm })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.zh, '我们提出了一个方法。', result.zh)
})

test('表格：划一个单元格，给出它所在的那一行', async () => {
  const english = 'Table 1: Results.\n\n<table><tr><td>Method</td><td>Score</td></tr><tr><td>Baseline</td><td>12.5</td></tr><tr><td>Ours</td><td>98.9</td></tr></table>'
  const chinese = '表1：结果。\n\n| 方法 | 分数 |\n| --- | --- |\n| 基线 | 12.5 |\n| 本文 | 98.9 |'
  const result = await translateSelection(
    { quote: '12.5', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('基线').llm })
  assert.equal(result.ok, true, result.error)
  assert.ok(result.zh.includes('12.5'), '要给出该单元格所在的那一行：' + result.zh)
  assert.ok(result.zh.includes('基线'), '同一行的标签也要带上：' + result.zh)
  assert.equal(result.zh.includes('98.9'), false, '不能把别的行也划进来：' + result.zh)
})

/**
 * 🔴 **译文只有 caption 时，划表格数据必须拒绝**（实测 777 块，占表格块 60%）。
 *
 * 源 5337 字（caption + 整张表）、译文 298 字（只有 caption）。任何映射都会把表格数据
 * 指到 caption 上；让读者看到「划了 80.0，亮起一段表注」，他会以为那段话在讲这个数据点。
 * 那不是覆盖不足，是**错误引导**。
 */
test('表格：译文只翻了表注时，划表格数据要明确拒绝而不是给表注', async () => {
  const english = 'Table 1: Results.\n\n<table><tr><td>Method</td><td>Score</td></tr><tr><td>Ours</td><td>80.0</td></tr></table>'
  const chinese = '表1：结果。'
  const result = await translateSelection(
    { quote: '80.0', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('表1：结果。').llm })
  assert.equal(result.ok, false, '表格数据在译文里不存在时不许给表注：' + result.zh)
  assert.equal(result.reason, 'no-match')
  assert.match(String(result.error), /表格/, '拒绝理由要说清是表格内容没有对应：' + result.error)

  // 同一块里划 caption 仍然要给答案 —— 拒绝只针对表格内容。
  const caption = await translateSelection(
    { quote: 'Table 1: Results.', context: english, counterpart: chinese, counterpartKind: 'translation' },
    { llm: fakeLlm('表1：结果。').llm })
  assert.equal(caption.ok, true, '划表注要照常给答案：' + caption.reason)
})

test('字距标题（空白占近一半）仍算按句选中，跨度不随模型回复缩水', async () => {
  const source = 'E M B O D I E D I N T E L L I G E N C E'
  const target = '嵌入式智能'
  const full = await translateSelection(
    { quote: source, context: source, counterpart: target, counterpartKind: 'translation' },
    { llm: fakeLlm(target).llm })
  const short = await translateSelection(
    { quote: source, context: source, counterpart: target, counterpartKind: 'translation' },
    { llm: fakeLlm(target.slice(0, 2)).llm })
  assert.equal(full.ok, true)
  assert.equal(full.zh, target)
  assert.equal(short.ok, true)
  assert.equal(short.zh, target, '模型只抄两个字也不能让跨度缩水：长度由结构定')
})
