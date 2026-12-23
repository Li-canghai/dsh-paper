/**
 * 纸样：六张纸 × 亮/暗两套变体，浏览器端的唯一来源。
 *
 * 数值逐字取自上游 dsh-nocturne 的 `src/core/state.js`（`PAPERS` / `LIGHT_INK` / `DARK_INK` 与
 * `paperEntry` 的三路展开），不做任何调色：暗纸上自带 `ink` / `inkMuted` / `inkFaint` / `cursor` /
 * `selection` 的覆盖项优先于 `DARK_INK`，其余字段回落到 `DARK_INK` 的同名值；亮纸没有覆盖项，整组就是 `LIGHT_INK`。
 * 上游 dsh-nocturne（MIT，https://github.com/rinDBeans/dsh-nocturne）的纸样与光学配方又移植自
 * Typewriter Nocturne（MIT, © Chaosnap）；版权与许可原文见 THIRD_PARTY_NOTICES.md
 * 的「移植的纸面渲染与纸样」一节。
 *
 * 这份正文会被 `scripts/sync-paper-sheets.mjs` 原样嵌进 `lib/client.js` 的
 * `// BEGIN PAPER SHEETS` 标记块（拼接时去掉行首 `export `），所以它只允许写 ES 模块的顶层
 * `const` / `function`：闭包外没有别的东西可用。
 */

/** 亮纸的 Ink：`LIGHT_INK` 原样。 */
export const LIGHT_INK = {
  ink: '#2a2019',
  inkMuted: '#6b5f52',
  inkFaint: '#8a7d6b',
  cursor: '#3a2c20',
  selection: 'rgba(52, 64, 112, 0.2)',
}

/** 暗纸的 Ink 兜底：`DARK_INK` 原样；暗纸纸样自带的同名键覆盖它。 */
export const DARK_INK = {
  ink: '#ece6db',
  inkMuted: '#aaa193',
  inkFaint: '#7a7165',
  cursor: '#f2eadb',
  selection: 'rgba(196, 188, 255, 0.20)',
}

const inkOf = (base, override = {}) => ({
  ink: override.ink ?? base.ink,
  inkMuted: override.inkMuted ?? base.inkMuted,
  inkFaint: override.inkFaint ?? base.inkFaint,
  cursor: override.cursor ?? base.cursor,
  selection: override.selection ?? base.selection,
})

const sheet = (id, name, nativeAppearance, surface, light, dark = {}) => ({
  id,
  name,
  nativeAppearance,
  surface: { ...surface },
  variants: {
    light: { id, name, appearance: 'light', paper: light.paper, surface: { ...surface }, ...inkOf(LIGHT_INK, light) },
    dark: { id, name, appearance: 'dark', paper: dark.paper, surface: { ...surface }, ...inkOf(DARK_INK, dark) },
  },
})

/** 六张纸，顺序即上游 `PAPERS` 的键序。 */
export const PAPER_SHEETS = {
  cotton: sheet('cotton', 'Cotton', 'light',
    { crinkle: .3, felt: 1, laid: 0, linen: 0, mottle: .08, age: 0 },
    { paper: '#eee6d5' },
    { paper: '#26231e', ink: '#eee6d8', inkMuted: '#aaa08f', inkFaint: '#796f61' }),
  laid: sheet('laid', 'Laid', 'light',
    { crinkle: .22, felt: 0, laid: 1, linen: 0, mottle: .18, age: 0 },
    { paper: '#f1e9d6' },
    { paper: '#29251d', ink: '#efe6d4', inkMuted: '#ad9f87', inkFaint: '#796d5b' }),
  linen: sheet('linen', 'Linen', 'light',
    { crinkle: .2, felt: 0, laid: 0, linen: 1, mottle: .08, age: 0 },
    { paper: '#ebe5d8' },
    { paper: '#24231f', ink: '#ebe7da', inkMuted: '#a7a191', inkFaint: '#716b5f' }),
  onionskin: sheet('onionskin', 'Onionskin', 'light',
    { crinkle: .08, felt: 0, laid: 0, linen: 0, mottle: .04, age: 0 },
    { paper: '#f2f1ea' },
    { paper: '#232325', ink: '#e9e7e2', inkMuted: '#a8a49e', inkFaint: '#74716c' }),
  parchment: sheet('parchment', 'Parchment', 'light',
    { crinkle: .25, felt: 0, laid: 0, linen: 0, mottle: 1, age: .75 },
    { paper: '#efdfbd' },
    { paper: '#2d2419', ink: '#efe2c8', inkMuted: '#b29c7b', inkFaint: '#7d6b53' }),
  // 夜纸是唯一原生为暗的一张：亮变体自带墨色与选区，暗变体也自带 cursor / selection。
  night: sheet('night', 'Night', 'dark',
    { crinkle: .3, felt: 0, laid: 0, linen: 0, mottle: .1, age: 0 },
    { paper: '#e9e6f0', ink: '#282435', inkMuted: '#655f78', inkFaint: '#948da5', cursor: '#312b45', selection: 'rgba(112,96,160,.22)' },
    { paper: '#1d1a20', ink: '#e6e1ea', inkMuted: '#9a94a6', inkFaint: '#6f7192', cursor: '#e9e7ff', selection: 'rgba(196,188,255,.20)' }),
}

/** 纸样 id 的稳定顺序（`PAPER_SHEETS` 的键序）。 */
export const PAPER_IDS = Object.keys(PAPER_SHEETS)

const FALLBACK_PAPER = 'parchment'

/**
 * 取一张纸的某个外观变体。
 *
 * - 未知 id 回退 parchment（与上游 `paperFor` 的 `PAPERS[id] || PAPERS.parchment` 一致；
 *   所以 `'__proto__'` / `'toString'` 这类原型链上的名字同样回退）；
 * - appearance 只认 `'dark'`，其余（含缺省、`'light'`、其它任意值）一律按亮变体走（与上游
 *   `setPaperAppearance` 的 `appearance === 'dark' ? 'dark' : 'light'` 一致）。
 *
 * @param {string} [id] 纸样 id；缺省或未知时用 parchment。
 * @param {'light'|'dark'} [appearance] 外观。
 * @returns {{id: string, name: string, appearance: 'light'|'dark', paper: string, surface: Record<string, number>, ink: string, inkMuted: string, inkFaint: string, cursor: string, selection: string}}
 */
export function paperVariant(id, appearance) {
  const entry = Object.hasOwn(PAPER_SHEETS, id) ? PAPER_SHEETS[id] : PAPER_SHEETS[FALLBACK_PAPER]
  return entry.variants[appearance === 'dark' ? 'dark' : 'light']
}
