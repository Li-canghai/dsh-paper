import { StringDecoder } from 'node:string_decoder'

// Node --test emits one numbered TAP line for every not-ok test, including tests
// cancelled because a sibling or parent failed. Keep only those lines so CI can
// print a compact, complete index after the verbose log.
export function createTapFailureCollector() {
  const failures = new Map()
  const decoder = new StringDecoder('utf8')
  let carry = ''
  const collectLine = line => {
    const match = /^\s*not ok\s+(\d+)\s+(?:-\s+)?(.*)$/.exec(line.replace(/\r$/, ''))
    if (!match) return
    const number = Number(match[1])
    if (!failures.has(number)) failures.set(number, match[2].trim())
  }
  const collect = text => {
    carry += text
    const lines = carry.split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) collectLine(line)
  }
  return {
    push(chunk) { collect(typeof chunk === 'string' ? chunk : decoder.write(chunk)) },
    end() { collect(decoder.end()); if (carry !== '') collectLine(carry); carry = '' },
    failures() { return [...failures].map(([number, name]) => ({ number, name })) },
  }
}

export function formatTapFailureSummary(failures) {
  if (failures.length === 0) return ''
  const width = String(Math.max(...failures.map(entry => entry.number))).length
  return ['', `测试未通过编号（共 ${failures.length} 项，含父测试失败导致的取消）：`,
    ...failures.map(entry => `#${String(entry.number).padStart(width)} ${entry.name}`), ''].join('\n')
}
