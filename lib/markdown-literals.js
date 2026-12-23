/** Apply prose cleanup without rewriting code blocks, code spans or delimited math. */
export function mapMarkdownProse(text, transform) {
  if (!/[`~$\\]/.test(text) && !/^(?:[ \t]*>)*[ \t]*(?: {4}|\t)/m.test(text)) return transform(text)
  const ranges = []
  let open, indented
  let previousBlank = true, previousDepth = 0
  for (const match of text.matchAll(/[^\r\n]*(?:\r?\n|$)/g)) {
    if (match[0] === '') break
    const line = match[0].replace(/\r?\n$/, '')
    const prefix = /^(?: {0,3}>[ \t]?)+/.exec(line)?.[0] ?? ''
    const depth = (prefix.match(/>/g) ?? []).length
    const content = line.slice(prefix.length)
    const blank = content.trim() === ''
    const canIndent = previousBlank || depth !== previousDepth
    previousBlank = blank
    previousDepth = depth
    const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(content)
    if (open) {
      if (open.depth > depth && !blank) {
        ranges.push([open.at, match.index])
        open = undefined
      } else {
        if (fence && depth === open.depth && fence[1][0] === open.marker && fence[1].length >= open.length && fence[2].trim() === '') {
          ranges.push([open.at, match.index + match[0].length])
          open = undefined
          previousBlank = true
        }
        continue
      }
    }
    const isIndented = /^(?: {4}|\t)/.test(content)
    if (indented && (depth !== indented.depth || (!isIndented && !blank))) {
      ranges.push([indented.at, indented.to])
      indented = undefined
    }
    if (indented) {
      indented.to = match.index + match[0].length
      continue
    }
    if (fence && (fence[1][0] !== '`' || !fence[2].includes('`'))) {
      open = { at: match.index, marker: fence[1][0], length: fence[1].length, depth }
    } else if (isIndented && canIndent) {
      indented = { at: match.index, to: match.index + match[0].length, depth }
    }
  }
  if (open) ranges.push([open.at, text.length])
  if (indented) ranges.push([indented.at, indented.to])
  let output = '', cursor = 0
  for (const [from, to] of ranges) {
    output += mapCodeSpans(text.slice(cursor, from), transform) + text.slice(from, to)
    cursor = to
  }
  return output + mapCodeSpans(text.slice(cursor), transform)
}

function escapedAt(text, at) {
  let count = 0
  while (at > 0 && text[--at] === '\\') count += 1
  return count % 2 === 1
}

function mapCodeSpans(text, transform) {
  const ticks = [...text.matchAll(/`+/g)]
  const next = new Map(), closing = new Map()
  // Match complete runs, including a closing run preceded by a literal backslash.
  for (let index = ticks.length - 1; index >= 0; index -= 1) {
    const length = ticks[index][0].length
    if (next.has(length)) closing.set(index, next.get(length))
    next.set(length, index)
  }
  let output = '', cursor = 0
  for (let index = 0; index < ticks.length; index += 1) {
    if (escapedAt(text, ticks[index].index) || !closing.has(index)) continue
    const end = closing.get(index)
    output += mapMath(text.slice(cursor, ticks[index].index), transform)
    const to = ticks[end].index + ticks[end][0].length
    output += text.slice(ticks[index].index, to)
    cursor = to
    index = end
  }
  return output + mapMath(text.slice(cursor), transform)
}

function mapMath(text, transform) {
  // A single-dollar closer touches its content and cannot introduce another numeric amount.
  const math = /(?<!\\)(?:\$\$[\s\S]*?(?<!\\)\$\$|\$(?![\s$])(?:\\[^\r\n]|[^$\\\r\n])+(?<![\\\s])\$(?!\p{N})|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])/gu
  let output = '', cursor = 0
  for (const match of text.matchAll(math)) {
    output += transform(text.slice(cursor, match.index)) + match[0]
    cursor = match.index + match[0].length
  }
  return output + transform(text.slice(cursor))
}
