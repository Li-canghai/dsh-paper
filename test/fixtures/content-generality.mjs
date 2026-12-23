export const CONTENT_SEARCH_CASES = []
for (const tag of ['b', 'i', 'em', 'strong', 'span', 'sub', 'sup', 'div', 'p', 'td', 'a', 'label', 'time', 'small', 'mark', 'section', 'del', 's', 'code', 'abbr']) {
  CONTENT_SEARCH_CASES.push({ name: 'formatted body: ' + tag, text: `Neural <${tag}>retrieval</${tag}> improves relevance.`, query: '"neural retrieval"', expected: true })
}
for (const tag of ['span', 'a', 'label', 'time']) {
  CONTENT_SEARCH_CASES.push({ name: 'ignore formatting attributes: ' + tag, text: `<${tag} data-source="attributeonlynoise">Neural retrieval</${tag}> improves relevance.`, query: 'attributeonlynoise', expected: false })
}
CONTENT_SEARCH_CASES.push(
  { name: 'C++ template keyword', blockId: 'p1-c1', text: '```cpp\nstd::vector<int> values;\n```', query: 'int', expected: true },
  { name: 'C++ exact literal', blockId: 'p1-c1', text: '```cpp\nstd::vector<int> values;\n```', query: '"std::vector<int>"', expected: true },
  { name: 'C++ different template type', blockId: 'p1-c1', text: '```cpp\nstd::vector<int> values;\n```', query: '"std::vector<float>"', expected: false },
  { name: 'inline code keyword', text: 'The template emits `<span>` elements.', query: 'span', expected: true },
  { name: 'inline code literal', text: 'The template emits `<span>` elements.', query: '"<span>"', expected: true },
  { name: 'math comparison keyword', text: 'For $a<b>c$, compare the bounds.', query: 'b', expected: true },
  { name: 'math exact expression', text: 'For $a<b>c$, compare the bounds.', query: '"a<b>c"', expected: true },
  { name: 'math different expression', text: 'For $a<b>c$, compare the bounds.', query: '"a<em>c"', expected: false },
  { name: 'literal placeholder', text: 'A grammar uses <payload> placeholders.', query: 'payload', expected: true },
  { name: 'prose word wrap', text: 'We study co-\noperation.', query: 'cooperation', expected: true },
  { name: 'code subtraction line break', blockId: 'p1-c1', text: '```python\nleft-\nright\n```', query: 'leftright', expected: false },
  { name: 'currency and formatting', text: 'Costs $5 <b>per</b> item and $10 per bundle.', query: '"per item"', expected: true },
  { name: 'OCR markup copied into query', text: 'Large models describe the task.', query: 'Lar<sub>g</sub>e models', expected: true },
  { name: 'formatted phrase query compatibility', text: 'Participants met the inclusion criteria.', query: '"inclusion <i>criteria</i>"', expected: true },
  { name: 'table number', blockId: 'p1-t1', text: '<table><tr><td>Fusion</td><td>92.5</td></tr></table>', query: 'Fusion 92.5', expected: true },
  { name: 'multilingual text', text: '神经检索 Neural retrieval uses Café terminology.', query: '神经检索', expected: true },
  { name: 'accent word boundary', text: 'La caféine modifie les signaux.', query: 'caf', expected: false },
  { name: 'version kept contiguous', text: 'GPT-3 was assessed in 4 experiments.', query: 'GPT-4', expected: false },
)

export const CONTENT_READER_CASES = [
  { name: 'plain OCR markup', text: 'Lar<sub>g</sub>e models.', expected: 'Large models.' },
  { name: 'inline code', text: 'Use `<span>` literally.', expected: 'Use `<span>` literally.' },
  { name: 'math comparison', text: 'For $a<b>c$, compare the bounds.', expected: 'For $a<b>c$, compare the bounds.' },
  { name: 'prose plus fenced code', text: 'Lar<sub>g</sub>e models.\n```html\n<span>value</span>\n```', expected: 'Large models.\n```html\n<span>value</span>\n```' },
  { name: 'currency is prose', text: 'Costs $5 <b>per</b> item and $10 per bundle.', expected: 'Costs $5 per item and $10 per bundle.' },
  { name: 'tilde fence', text: '~~~html\n<sub>value</sub>\n~~~', expected: '~~~html\n<sub>value</sub>\n~~~' },
  { name: 'long fence', text: '````html\n```\n<sub>value</sub>\n````', expected: '````html\n```\n<sub>value</sub>\n````' },
]
