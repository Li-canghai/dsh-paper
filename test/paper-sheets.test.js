/**
 * 纸样表：六张纸 × 亮/暗两套变体。
 *
 * 期望值逐条抄自上游 dsh-nocturne `src/core/state.js` 的 `PAPERS` / `LIGHT_INK` / `DARK_INK`
 * （行号写在每组旁边），它们的作用是钉住「装配」这一步没有走样：暗纸自带的墨色覆盖 `DARK_INK`，
 * 亮纸整组就是 `LIGHT_INK`，夜纸亮变体另带 cursor / selection。数值本身不在本文件的断言里重算。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { DARK_INK, LIGHT_INK, PAPER_IDS, PAPER_SHEETS, paperVariant } from '../lib/paper-sheets.js'

const INK_KEYS = ['ink', 'inkMuted', 'inkFaint', 'cursor', 'selection']
const SURFACE_KEYS = ['crinkle', 'felt', 'laid', 'linen', 'mottle', 'age']

// state.js:15–22 LIGHT_INK / DARK_INK
const EXPECTED = {
  cotton: {
    light: { paper: '#eee6d5', ...LIGHT_INK }, // state.js:40
    dark: { paper: '#26231e', ink: '#eee6d8', inkMuted: '#aaa08f', inkFaint: '#796f61', cursor: DARK_INK.cursor, selection: DARK_INK.selection }, // state.js:41
  },
  laid: {
    light: { paper: '#f1e9d6', ...LIGHT_INK }, // state.js:44
    dark: { paper: '#29251d', ink: '#efe6d4', inkMuted: '#ad9f87', inkFaint: '#796d5b', cursor: DARK_INK.cursor, selection: DARK_INK.selection }, // state.js:45
  },
  linen: {
    light: { paper: '#ebe5d8', ...LIGHT_INK }, // state.js:48
    dark: { paper: '#24231f', ink: '#ebe7da', inkMuted: '#a7a191', inkFaint: '#716b5f', cursor: DARK_INK.cursor, selection: DARK_INK.selection }, // state.js:49
  },
  onionskin: {
    light: { paper: '#f2f1ea', ...LIGHT_INK }, // state.js:52
    dark: { paper: '#232325', ink: '#e9e7e2', inkMuted: '#a8a49e', inkFaint: '#74716c', cursor: DARK_INK.cursor, selection: DARK_INK.selection }, // state.js:53
  },
  parchment: {
    light: { paper: '#efdfbd', ...LIGHT_INK }, // state.js:56
    dark: { paper: '#2d2419', ink: '#efe2c8', inkMuted: '#b29c7b', inkFaint: '#7d6b53', cursor: DARK_INK.cursor, selection: DARK_INK.selection }, // state.js:57
  },
  night: {
    // state.js:60 夜纸亮变体自带五行墨色与选区，覆盖 LIGHT_INK。
    light: { paper: '#e9e6f0', ink: '#282435', inkMuted: '#655f78', inkFaint: '#948da5', cursor: '#312b45', selection: 'rgba(112,96,160,.22)' },
    // state.js:61 夜纸暗变体只覆盖 cursor / selection。
    dark: { paper: '#1d1a20', ink: '#e6e1ea', inkMuted: '#9a94a6', inkFaint: '#6f7192', cursor: '#e9e7ff', selection: 'rgba(196,188,255,.20)' },
  },
}

test('PAPER_IDS 是上游 PAPERS 的键序', () => {
  assert.deepEqual(PAPER_IDS, ['cotton', 'laid', 'linen', 'onionskin', 'parchment', 'night'])
  assert.deepEqual(Object.keys(PAPER_SHEETS), PAPER_IDS)
})

test('LIGHT_INK / DARK_INK 与上游逐字一致', () => {
  assert.deepEqual(LIGHT_INK, {
    ink: '#2a2019', inkMuted: '#6b5f52', inkFaint: '#8a7d6b',
    cursor: '#3a2c20', selection: 'rgba(52, 64, 112, 0.2)',
  })
  assert.deepEqual(DARK_INK, {
    ink: '#ece6db', inkMuted: '#aaa193', inkFaint: '#7a7165',
    cursor: '#f2eadb', selection: 'rgba(196, 188, 255, 0.20)',
  })
})

test('12 个变体的 paper 与墨色逐条对上游', () => {
  for (const id of PAPER_IDS) {
    for (const appearance of ['light', 'dark']) {
      const variant = paperVariant(id, appearance)
      const expected = EXPECTED[id][appearance]
      const label = id + '/' + appearance
      assert.equal(variant.id, id, label)
      assert.equal(variant.appearance, appearance, label)
      assert.equal(variant.name, PAPER_SHEETS[id].name, label)
      assert.equal(variant.paper, expected.paper, label + ' paper')
      for (const key of INK_KEYS) assert.equal(variant[key], expected[key], label + ' ' + key)
    }
  }
})

test('抽样：cotton 亮/暗、parchment 亮、night 暗', () => {
  assert.deepEqual(paperVariant('cotton', 'light'), {
    id: 'cotton', name: 'Cotton', appearance: 'light', paper: '#eee6d5',
    surface: { crinkle: .3, felt: 1, laid: 0, linen: 0, mottle: .08, age: 0 },
    ink: '#2a2019', inkMuted: '#6b5f52', inkFaint: '#8a7d6b',
    cursor: '#3a2c20', selection: 'rgba(52, 64, 112, 0.2)',
  })
  assert.deepEqual(paperVariant('cotton', 'dark'), {
    id: 'cotton', name: 'Cotton', appearance: 'dark', paper: '#26231e',
    surface: { crinkle: .3, felt: 1, laid: 0, linen: 0, mottle: .08, age: 0 },
    ink: '#eee6d8', inkMuted: '#aaa08f', inkFaint: '#796f61',
    cursor: '#f2eadb', selection: 'rgba(196, 188, 255, 0.20)',
  })
  assert.deepEqual(paperVariant('parchment', 'light'), {
    id: 'parchment', name: 'Parchment', appearance: 'light', paper: '#efdfbd',
    surface: { crinkle: .25, felt: 0, laid: 0, linen: 0, mottle: 1, age: .75 },
    ink: '#2a2019', inkMuted: '#6b5f52', inkFaint: '#8a7d6b',
    cursor: '#3a2c20', selection: 'rgba(52, 64, 112, 0.2)',
  })
  assert.deepEqual(paperVariant('night', 'dark'), {
    id: 'night', name: 'Night', appearance: 'dark', paper: '#1d1a20',
    surface: { crinkle: .3, felt: 0, laid: 0, linen: 0, mottle: .1, age: 0 },
    ink: '#e6e1ea', inkMuted: '#9a94a6', inkFaint: '#6f7192',
    cursor: '#e9e7ff', selection: 'rgba(196,188,255,.20)',
  })
})

test('surface 参数逐条对上游，且亮暗共用同一份', () => {
  const surface = {
    cotton: { crinkle: .3, felt: 1, laid: 0, linen: 0, mottle: .08, age: 0 },
    laid: { crinkle: .22, felt: 0, laid: 1, linen: 0, mottle: .18, age: 0 },
    linen: { crinkle: .2, felt: 0, laid: 0, linen: 1, mottle: .08, age: 0 },
    onionskin: { crinkle: .08, felt: 0, laid: 0, linen: 0, mottle: .04, age: 0 },
    parchment: { crinkle: .25, felt: 0, laid: 0, linen: 0, mottle: 1, age: .75 },
    night: { crinkle: .3, felt: 0, laid: 0, linen: 0, mottle: .1, age: 0 },
  }
  for (const id of PAPER_IDS) {
    assert.deepEqual(Object.keys(surface[id]).sort(), [...SURFACE_KEYS].sort(), id)
    assert.deepEqual(PAPER_SHEETS[id].surface, surface[id], id)
    for (const appearance of ['light', 'dark']) {
      assert.deepEqual(paperVariant(id, appearance).surface, surface[id], id + '/' + appearance)
    }
  }
})

test('nativeAppearance 只有夜纸是暗', () => {
  assert.deepEqual(PAPER_IDS.filter(id => PAPER_SHEETS[id].nativeAppearance === 'dark'), ['night'])
})

test('未知 id 回退 parchment，原型链上的名字也算未知', () => {
  for (const id of ['', 'Parchment', 'sepia', undefined, null, 0, '__proto__', 'toString', 'constructor', 'hasOwnProperty']) {
    assert.deepEqual(paperVariant(id, 'light'), paperVariant('parchment', 'light'), String(id))
    assert.deepEqual(paperVariant(id, 'dark'), paperVariant('parchment', 'dark'), String(id))
  }
})

test('appearance 只认 dark，其余一律归一为 light', () => {
  for (const appearance of [undefined, null, '', 'light', 'Light', 'DARK', 'dark ', 1, true, {}, []]) {
    assert.equal(paperVariant('cotton', appearance).appearance, 'light', String(appearance))
  }
  assert.equal(paperVariant('cotton', 'dark').appearance, 'dark')
  assert.equal(paperVariant('cotton').paper, '#eee6d5')
})

test('返回的是表里同一个对象（调用方改不到别处）', () => {
  assert.equal(paperVariant('linen', 'dark'), PAPER_SHEETS.linen.variants.dark)
  assert.notEqual(PAPER_SHEETS.linen.variants.light.surface, PAPER_SHEETS.linen.surface)
})

test('浏览器入口里的生成块与模块源码一致（去掉行首 export）', () => {
  const source = readFileSync(new URL('../lib/paper-sheets.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const match = /^[ \t]*\/\/ BEGIN PAPER SHEETS[^\n]*\n([\s\S]*?)^[ \t]*\/\/ END PAPER SHEETS[^\n]*$/m.exec(client)
  assert.ok(match, 'lib/client.js 缺少 BEGIN/END PAPER SHEETS 标记块')
  assert.equal(match[1], source.replace(/^export\s+/gm, '').replace(/\n*$/, '') + '\n')
})

