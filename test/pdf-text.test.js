/**
 * PDF 文本层：命令成功、命令失败、返回空三种情形都只影响「能不能对齐」，不抛错。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { extractPdfLines } from '../lib/pdf-text.js'

const XML = [
  '<html><body><doc><page width="612" height="792"><flow><block>',
  '<line xMin="72" yMin="100" xMax="540" yMax="110"><word xMin="72" yMin="100" xMax="90" yMax="110">Hello</word></line>',
  '<line xMin="72" yMin="120" xMax="540" yMax="130"><word xMin="72" yMin="120" xMax="90" yMax="130">world</word></line>',
  '</block></flow></page></doc></body></html>',
].join('')

test('extractPdfLines：解析出逐行文本与坐标', async () => {
  const calls = []
  const lines = await extractPdfLines('paper.pdf', {
    run: async (command, args) => { calls.push([command, args]); return { code: 0, stdout: XML } },
  })
  assert.deepEqual(calls, [['pdftotext', ['-bbox-layout', 'paper.pdf', '-']]])
  assert.equal(lines.length, 2)
  assert.equal(lines[0].text, 'Hello')
  assert.deepEqual(lines[0].bbox, [72, 100, 540, 110])
})

test('extractPdfLines：命令失败或无输出都返回空数组', async () => {
  assert.deepEqual(await extractPdfLines('paper.pdf', { run: async () => ({ code: 1 }) }), [])
  assert.deepEqual(await extractPdfLines('paper.pdf', { run: async () => ({ code: 0, stdout: '' }) }), [])
  assert.deepEqual(await extractPdfLines('paper.pdf', { run: async () => { throw new Error('boom') } }), [])
  assert.deepEqual(await extractPdfLines('', { run: async () => ({ code: 0, stdout: XML }) }), [])
  assert.deepEqual(await extractPdfLines('paper.pdf', { run: null }), [])
})
