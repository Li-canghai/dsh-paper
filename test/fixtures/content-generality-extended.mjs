export const EXTENDED_CONTENT_CASES = []
const add = (category, name, text, query, expected, blockId = 'p1-p1') => EXTENDED_CONTENT_CASES.push({ category, name, text, query, expected, blockId })
const quote = text => '"' + text + '"'
for (const phrase of ['mitochondrial morphology', 'spectral reconstruction', 'carbon assimilation', 'posterior calibration', 'syntactic alignment', 'distributed consensus']) {
  const [first, second] = phrase.split(' ')
  add('format-body', phrase + ': split word', first.slice(0, 3) + '<em>' + first.slice(3) + '</em> ' + second + ' is measured.', quote(phrase), true)
  add('format-body', phrase + ': heading', '<section><h2>' + phrase + '</h2></section>', quote(phrase), true)
  add('format-query', phrase + ': hyperlink query', 'We examine ' + phrase + '.', quote('<a>' + phrase + '</a>'), true)
  add('format-query', phrase + ': nested inline query', 'We examine ' + phrase + '.', quote('<span><b>' + phrase + '</b></span>'), true)
}
for (const tag of ['p', 'td', 'label', 'time']) add('format-query', tag + ' query', 'Adaptive estimation is discussed.', quote('<' + tag + '>adaptive estimation</' + tag + '>'), true)
for (const type of ['double', 'span', 'label', 'em', 'short']) {
  const text = '```cpp\nstd::vector<' + type + '> entries;\n```'
  add('code', type + ': keyword', text, type, true, 'p1-c1')
  add('code', type + ': wrong template', text, quote('std::vector<float>'), false, 'p1-c1')
}
for (const tag of ['b', 'i', 'span', 'label']) add('code', tag + ': literal paired markup', '```html\n<' + tag + '>nestedvalue</' + tag + '>\n```', quote('`<' + tag + '>nestedvalue</' + tag + '>`'), true, 'p1-c1')
for (const delimiters of [['$', '$'], ['$$\n', '\n$$'], ['\\(', '\\)'], ['\\[', '\\]']]) {
  const text = 'Bounds are ' + delimiters[0] + 'u<em>v' + delimiters[1] + '.'
  add('math', delimiters[0] + ': exact', text, quote('u<em>v'), true)
  add('math', delimiters[0] + ': wrong expression', text, quote('u<b>v'), false)
}
for (const text of [
  'Costs $7 <b>per</b> sample and $23 for controls.',
  'Costs $7.50 <em>per</em> sample; the next batch is $23.80.',
  'Budget: $70 <i>per</i> sample and $230 total; use $u<em>v$ as a constraint.',
  'Budget: \\$7 <b>per</b> sample and \\$23 for controls.',
]) add('currency', text, text, quote('per sample'), true)
for (const tag of ['svg', 'math', 'acronym', 'nobr', 'strike']) {
  add('markup-noise', tag + ': attribute', '<' + tag + ' data-origin="hiddenattributeprobe">Visible observation.</' + tag + '>', 'hiddenattributeprobe', false)
}
for (const tag of ['nobr', 'acronym', 'strike']) add('markup-body', tag + ': visible phrase', 'Robust <' + tag + '>optimization</' + tag + '> is evaluated.', quote('robust optimization'), true)
add('markup-noise', 'known svg child attribute', '<svg><path d="narrativepathprobe" /></svg>', 'narrativepathprobe', false)
add('markup-noise', 'known HTML attribute', '<label data-origin="knownattributeprobe">Visible observation.</label>', 'knownattributeprobe', false)
add('placeholder', 'unfenced placeholder', 'A derivation contains <operand> and a <tensor> placeholder.', 'operand', true)
add('placeholder', 'unfenced comparison', 'The ordered interval u<r>v is reported.', quote('u<r>v'), true)
add('breaks', 'prose split', 'We study thermo-\ndynamics.', 'thermodynamics', true)
add('breaks', 'code subtraction', '```python\nalpha-\nbeta\n```', 'alphabeta', false, 'p1-c1')
add('breaks', 'inline code subtraction', 'Use `alpha-\nbeta` in the listing.', 'alphabeta', false)
add('fences', 'tilde fenced label', '~~~html\n<label>signal</label>\n~~~', 'label', true, 'p1-c1')
add('fences', 'unclosed backtick fence', '```html\n<span>signal</span>', 'span', true, 'p1-c1')
add('fences', 'indented code', '    <span>signal</span>', 'span', true, 'p1-c1')
add('fences', 'quoted tilde fence', '> ~~~html\n> <span>signal</span>\n> ~~~', 'span', true, 'p1-c1')
add('identifiers', 'decimal exact', 'The score is 0.125.', '0.125', true)
add('identifiers', 'decimal absent', 'The score is 0.0125.', '0.125', false)
add('identifiers', 'version absent', 'Release v3 was used in 6 trials.', 'v3.6', false)
add('identifiers', 'version present', 'Release v3.6 was used.', 'v3.6', true)
add('language', 'Japanese', '注意機構について説明する。', '注意機構', true)
add('language', 'Korean', '주의 메커니즘을 설명한다.', '주의', true)
add('language', 'Chinese', '本文分析结构可靠性与裂纹传播。', '结构可靠性', true)
add('language', 'accent exact', 'Análisis de energía.', 'energía', true)
add('language', 'accent boundary negative', 'Análisis de energía.', 'energ', false)
add('language', 'full width', 'Ａｄａｐｔｉｖｅ estimation is described.', 'adaptive estimation', true)
add('attributes', 'double quoted inline formatting', 'Endo<span title="counterexample">crine</span> signaling.', quote('endocrine signaling'), true)
add('attributes', 'query double quoted formatting', 'Endocrine signaling.', quote('Endo<span title="counterexample">crine</span> signaling'), true)


export const CONTENT_CONTRASTS = [
  { name: 'code template disambiguation', query: '"std::array<double>"', texts: ['```cpp\nstd::array<double> values;\n```', '```cpp\nstd::array<int> values;\n```'], expected: [0] },
  { name: 'math expression disambiguation', query: '"p<q>r"', texts: ['For $p<q>r$, consider the interval.', 'For $p<em>r$, consider the interval.'], expected: [0] },
  { name: 'hyperlink formatted query', query: '"<a>spectral response</a>"', texts: ['We study spectral response.', 'The response was not spectral.'], expected: [0] },
  { name: 'SVG attribute should not be prose', query: 'svgattributeonlyprobe', texts: ['<svg data-title="svgattributeonlyprobe"><text>Observed curve</text></svg>', 'Observed curve.'], expected: [] },
  { name: 'legacy markup visible words', query: '"robust optimization"', texts: ['Robust <nobr>optimization</nobr> is discussed.', 'Robustness is discussed in optimization.'], expected: [0] },
  { name: 'subtraction must not create words', query: 'lambdasigma', texts: ['```python\nlambda-\nsigma\n```', 'lambda and sigma.'], expected: [] },
  { name: 'version must stay contiguous', query: 'v7.2', texts: ['Version v7.2 was tested.', 'Version v7 was tested in 2 trials.'], expected: [0] },
  { name: 'currency with formatted words', query: '"per dose"', texts: ['Costs $9 <b>per</b> dose and $18 in total.', 'The total amount per vial was specified.'], expected: [0] },
]
