// All PDF operators are ASCII. The Chinese line uses the predefined Adobe-GB1 CMap.
const text = (x, y, size, line, font = 'F1') => `BT /${font} ${size} Tf ${x} ${y} Td (${line}) Tj ET`
const title = line => text(62, 712, 23, line, 'F2')
const point = (x, y) => `${x} ${y}`
const rule = (x, y, u, v) => `${point(x, y)} m ${point(u, v)} l S`

function mixed() {
  const chinese = Buffer.from('清晨观测记录显示，果园东侧的杏树花期较长。', 'utf16le').swap16().toString('hex')
  const intro = [title('Orchard Observations'),
    text(62, 667, 14, '1. Field protocol', 'F2'),
    text(62, 636, 13, 'Three observers counted apricots in a small orchard.'),
    text(62, 613, 13, 'The morning survey recorded seventeen trees.'),
    `BT /F3 15 Tf 62 568 Td <${chinese}> Tj ET`,
    text(62, 516, 13, 'A calibration check uses the following linear model:'),
    text(216, 461, 22, 'y = 3x + 7'), text(506, 461, 14, '1'),
    text(62, 406, 13, 'Each observation was checked against a second field notebook.'),
  ]
  const table = [title('2. Harvest inventory'),
    text(62, 662, 13, 'The harvest inventory lists the counts from two visits.'),
    text(112, 604, 13, 'Table 1. Recorded fruit counts by plot and visit.'), '0.8 w']
  for (const x of [90, 234, 378, 522]) table.push(rule(x, 418, x, 578))
  const cells = [['Plot', 'Morning', 'Evening'], ['Cedar', '14', '19'], ['Maple', '27', '31'], ['Willow', '36', '42']]
  cells.forEach((row, i) => {
    table.push(rule(90, 578 - 40 * i, 522, 578 - 40 * i))
    row.forEach((cell, j) => table.push(text(115 + 144 * j, 553 - 40 * i, 14, cell, i ? 'F1' : 'F2')))
  })
  table.push(rule(90, 418, 522, 418), text(62, 372, 13, 'The evening count was higher in every plot.'))
  const figure = [title('3. Canopy measurements'),
    text(62, 661, 13, 'Canopy coverage was measured along three transects.'),
    '1.5 w', rule(115, 600, 115, 340), rule(115, 340, 516, 340)]
  for (const n of [0, 20, 40, 60, 80]) {
    const y = 340 + n * 3
    figure.push(rule(109, y, 115, y), text(85, y - 4, 11, String(n)))
  }
  ;[35, 55, 75].forEach((n, i) => {
    const x = 151 + 130 * i
    figure.push(`q 0.07 0.48 0.42 rg ${x} 341 72 ${n * 3} re f Q`,
      text(x + 27, 352 + n * 3, 13, String(n)), text(x + 30, 315, 13, 'ABC'[i]))
  })
  figure.push(text(100, 262, 13, 'Figure 1. Canopy coverage across transects A, B and C.'),
    text(62, 209, 13, 'The northern transect had the greatest coverage.'))
  return [intro, table, figure].map(lines => lines.join('\n') + '\n')
}

export function orchardPdf(multiple = false) {
  const pages = multiple ? mixed() : [[
    'BT /F1 22 Tf 65 715 Td (Orchard Observations) Tj',
    '/F1 13 Tf 0 -45 Td (Three observers counted apricots in a small orchard.) Tj',
    '0 -22 Td (The morning survey recorded seventeen trees.) Tj',
    '0 -22 Td (The afternoon survey confirmed the same total.) Tj ET',
  ].join('\n') + '\n']
  const ids = pages.map((_, i) => 3 + 2 * i)
  const font = 3 + 2 * pages.length
  const fonts = multiple ? `/F2 ${font + 1} 0 R /F3 ${font + 2} 0 R ` : ''
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${ids.map(id => id + ' 0 R').join(' ')}] /Count ${pages.length} >>`,
    ...pages.flatMap((stream, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R ${fonts}>> >> /Contents ${ids[i] + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    ]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  if (multiple) objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${font + 3} 0 R] >>`,
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>',
  )
  const count = objects.length + 1
  let text = '%PDF-1.4\n', xref = `xref\n0 ${count}\n0000000000 65535 f \n`
  objects.forEach((obj, i) => {
    xref += `${String(text.length).padStart(10, '0')} 00000 n \n`
    text += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  return Buffer.from(`${text}${xref}trailer\n<< /Root 1 0 R /Size ${count} >>\nstartxref\n${text.length}\n%%EOF\n`)
}
