"""Real PDFium→Chromium selection regression: glyph positions, drag text, blue pixels."""
import base64
import ast
import os
import time
import io
import json
import math
import subprocess
import tempfile
from pathlib import Path

import pypdfium2
from PIL import Image
from playwright.sync_api import sync_playwright
from reportlab.pdfgen.canvas import Canvas

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / 'test' / '.selection-e2e'
ARTIFACTS.mkdir(parents=True, exist_ok=True)



def assert_discretionary_hyphen_charbox():
    with tempfile.TemporaryDirectory(prefix='dsh-hyphen-') as tmp:
        path = Path(tmp) / 'hyphen.pdf'
        canvas = Canvas(str(path), pagesize=(612, 792), pageCompression=0)
        canvas.setFont('Times-Roman', 12)
        canvas.drawString(100, 700, 'high-')
        canvas.drawString(100, 680, 'way networks')
        canvas.save()

        pdf = pypdfium2.PdfDocument(str(path))
        page = pdf[0]
        try:
            helper_path = ROOT / 'lib' / 'page-image-helper.py'
            ast_tree = ast.parse(helper_path.read_text(encoding='utf-8'), filename=str(helper_path))
            functions = [node for node in ast_tree.body if isinstance(node, ast.FunctionDef)
                         and node.name in ('_text_page', '_replace')]
            assert len(functions) == 2, 'shipping PDFium extractor missing'
            namespace = {'json': json, 'os': os, 'time': time, 'Path': Path, 'REPLACE_ATTEMPTS': 10}
            exec(compile(ast.Module(body=functions, type_ignores=[]), str(helper_path), 'exec'), namespace)
            output = Path(tmp) / 'cache'
            output.mkdir()
            namespace['_text_page'](page, 1, output, 1)
            data = json.loads((output / '1.text.json').read_text(encoding='utf-8'))
            word = next(word for word in data['words'] if word['text'] == 'high-')
            assert ''.join(char['text'] for char in word['chars']) == 'high-'
            assert word['chars'][-1]['text'] == '-'
            assert word['chars'][-1]['bbox'][0] > word['chars'][-2]['bbox'][0]
            assert abs(word['chars'][-1]['bbox'][2] - word['bbox'][2]) < 1e-6
        finally:
            page.close()
            pdf.close()


def fixture():
    with tempfile.TemporaryDirectory(prefix='dsh-selection-') as tmp:
        width, height = 1000, 400
        path = Path(tmp) / 'fonts.pdf'
        canvas = Canvas(str(path), pagesize=(width, height), pageCompression=0)
        for i, font in enumerate(('Courier', 'Helvetica', 'Times-Roman', 'Helvetica-Bold', 'Times-Italic')):
            canvas.setFont(font, 9)
            canvas.drawString(120, 340 - i * 60, ' '.join(['minimumWIDE'] * 10))
        canvas.save()
        pdf = pypdfium2.PdfDocument(str(path))
        page = pdf[0]
        try:
            # The shipping helper is a stdin/stdout executable (it calls main()
            # unconditionally at module import time). Extract exactly its
            # production _text_page/_replace functions without running main().
            helper_path = ROOT / 'lib' / 'page-image-helper.py'
            ast_tree = ast.parse(helper_path.read_text(encoding='utf-8'), filename=str(helper_path))
            functions = [node for node in ast_tree.body if isinstance(node, ast.FunctionDef)
                         and node.name in ('_text_page', '_replace')]
            assert len(functions) == 2, 'shipping PDFium extractor missing'
            namespace = {'json': json, 'os': os, 'time': time, 'Path': Path, 'REPLACE_ATTEMPTS': 10}
            exec(compile(ast.Module(body=functions, type_ignores=[]), str(helper_path), 'exec'), namespace)
            namespace['_text_page'](page, 1, Path(tmp), 1)
            data = json.loads((Path(tmp) / '1.text.json').read_text(encoding='utf-8'))
            image = page.render(scale=2).to_pil().convert('RGB')
            assert data['schemaVersion'] == 3
            return data, image
        finally:
            page.close()
            pdf.close()


def physical_rows(native):
    rows = []
    for word in native['words']:
        if not rows or abs(word['bbox'][1] - rows[-1]['words'][0]['bbox'][1]) > 20:
            rows.append({'words': []})
        rows[-1]['words'].append(dict(word))
    for row in rows:
        for index, word in enumerate(row['words']):
            next_word = row['words'][index + 1] if index + 1 < len(row['words']) else None
            word['gap'] = max(0, next_word['bbox'][0] - word['bbox'][2]) if next_word else 0
            if next_word:
                word['text'] += ' '
        row['top'] = min(word['bbox'][1] for word in row['words'])
        row['bottom'] = max(word['bbox'][3] for word in row['words'])
    return rows


def cropped(rows, image, crop):
    if crop is None:
        return rows, image, 1000, 400
    left, top, right, bottom = crop
    # Exercise the production cropPdfGroups function, not a test-side reimplementation.
    # This ensures bbox, chars, and gap all use the exact same transform as the reader.
    words = [word for row in rows for word in row['words']]
    payload = {
        'page': {'width': 1000, 'height': 400},
        'groups': [{'id': 'fixture', 'bbox': [0, 0, 1000, 1000], 'words': words}],
        'canvas': {'left': left, 'top': top, 'right': right, 'bottom': bottom},
    }
    script = """
import { cropPdfGroups } from './lib/pdf-page.js'
let input = ''
for await (const chunk of process.stdin) input += chunk
const value = JSON.parse(input)
process.stdout.write(JSON.stringify(cropPdfGroups(value.page, value.groups, value.canvas)))
"""
    result = subprocess.run(
        ['node', '--input-type=module', '-e', script],
        cwd=ROOT, input=json.dumps(payload), text=True, capture_output=True, check=True,
    )
    output = json.loads(result.stdout)
    mapped = output['groups'][0]['words']
    converted, cursor = [], 0
    for row in rows:
        count = len(row['words'])
        row_words = mapped[cursor:cursor + count]
        cursor += count
        converted.append({'words': row_words,
                          'top': min(word['bbox'][1] for word in row_words),
                          'bottom': max(word['bbox'][3] for word in row_words)})
    assert cursor == len(mapped)
    w, h = image.size
    image = image.crop((round(left*w), round(top*h), round((1-right)*w), round((1-bottom)*h)))
    return converted, image, output['width'], output['height']


# Construct the same browser text DOM/classes as the real PDF reader. Critically,
# its per-character advances come from the actual client module factory, and
# its CSS is injected from lib/client.js, not copied into this test.
MOUNT = r"""({source,css,rows,pdfWidth,pdfHeight,png,zoom})=>{
 document.head.innerHTML='';document.body.innerHTML='';
 const style=document.createElement('style');style.textContent=css+'\nbody{margin:0;background:white}';document.head.append(style);
 window.__ModuleLoader__={load(m){window.__paperModule=m}};
 (0,eval)(source);
 const client=window.__paperModule.factory(n=>n==='react'?{createElement(){return null}}:{MarkdownText(){return null},apply(ctx){ctx.inject(['slots','modelDirectories'],scope=>scope.slots.register({},()=>null))}});
 if(typeof client.pdfGlyphAdvances!=='function')throw Error('missing production native glyph helper');
 const frame=document.createElement('div');frame.className='paper-pdf-page';frame.style.width=(pdfWidth*zoom)+'px';document.body.append(frame);
 const img=document.createElement('img');img.className='paper-pdf-image';img.src='data:image/png;base64,'+png;img.draggable=false;frame.append(img);
 const text=document.createElement('div');text.className='paper-pdf-text';
 Object.assign(text.style,{width:pdfWidth+'px',height:pdfHeight+'px'});text.style.setProperty('--paper-pdf-scale',String(zoom));frame.append(text);
 const block=document.createElement('div');block.className='paper-pdf-block';
 Object.assign(block.style,{left:'0',top:'0',width:pdfWidth+'px',height:pdfHeight+'px'});text.append(block);
 const ctx=document.createElement('canvas').getContext('2d'), records=[];
 for(let rowIndex=0;rowIndex<rows.length;rowIndex++){
  const row=rows[rowIndex],words=row.words;
  const size=Math.max(1,(row.bottom-row.top)*pdfHeight/1000);
  const rowWidth=(words.at(-1).bbox[2]-words[0].bbox[0])*pdfWidth/1000;
  const inset=Math.min(size,rowWidth)/2;
  const before=rowIndex?Math.max(0,row.top-rows[rowIndex-1].bottom)*pdfHeight/2000:0;
  const after=rowIndex+1<rows.length?Math.max(0,rows[rowIndex+1].top-row.bottom)*pdfHeight/2000:0;
  const band=size+before+after;
  const line=document.createElement('span');line.className='paper-pdf-line';
  Object.assign(line.style,{left:(words[0].bbox[0]*pdfWidth/1000-inset)+'px',
   top:(row.top*pdfHeight/1000-before)+'px',width:(rowWidth+2*inset)+'px',height:band+'px',
   lineHeight:band+'px',fontSize:size+'px',paddingLeft:inset+'px',paddingRight:inset+'px'});block.append(line);
  for(let wi=0;wi<words.length;wi++){
   const word=words[wi],width=(word.bbox[2]-word.bbox[0])*pdfWidth/1000,gap=word.gap*pdfWidth/1000;
   const glyphs=client.pdfGlyphAdvances(word,pdfWidth/1000);
   if(!glyphs)throw Error('actual PDF fell back to approximate word layout: '+JSON.stringify(word));
   const span=document.createElement('span');span.className='paper-pdf-word';
   Object.assign(span.style,{width:(width+gap)+'px',height:band+'px',lineHeight:size+'px',fontSize:size+'px',
    letterSpacing:'normal',wordSpacing:'normal',boxSizing:'border-box',paddingTop:before+'px',
    marginLeft:wi?Math.min(0,word.bbox[0]-words[wi-1].bbox[2])*pdfWidth/1000+'px':'0px'});line.append(span);
   ctx.font=size+'px serif';const nodes=[];
   for(const glyph of glyphs){const node=document.createElement('span');node.className='paper-pdf-char';
    node.textContent=glyph.text;node.style.letterSpacing=(glyph.advance-ctx.measureText(node.textContent).width)+'px';
    span.append(node);nodes.push(node)}
   records.push({word,nodes,rowIndex,wi});
  }
 }
 window.__pdfSelectionRecords=records;
 return records.length;
}"""

GEOMETRY = r"""()=>window.__pdfSelectionRecords.flatMap(({word,nodes})=>
 word.chars.map((char,i)=>{const range=document.createRange();range.setStart(nodes[i].firstChild,0);range.collapse(true);
 return {actual:range.getBoundingClientRect().left, pdf:char.bbox[0]}}))"""

SELECT = r"""({row,firstWord,firstChar,lastWord,lastChar})=>{
 const records=window.__pdfSelectionRecords.filter(x=>x.rowIndex===row);
 const first=records[firstWord].nodes[firstChar].firstChild;
 const last=records[lastWord].nodes[lastChar].firstChild;
 const range=document.createRange();range.setStart(first,0);range.setEnd(last,last.length);
 const s=getSelection();s.removeAllRanges();s.addRange(range);
 const a=records[firstWord].nodes[firstChar].getBoundingClientRect();
 const b=records[lastWord].nodes[lastChar].getBoundingClientRect();
 return {text:s.toString(),left:a.left,right:b.right,top:a.top,bottom:a.bottom};
}"""


def is_blue(color):
    r,g,b = color[:3]
    return b-r >= 18 and b-g >= 5


def assert_solid(image, rect, label):
    y = round((rect['top'] + rect['bottom']) / 2)
    first, last = math.ceil(rect['left'])+2, math.floor(rect['right'])-2
    gaps = [x for x in range(first,last) if not is_blue(image.getpixel((x,y)))]
    assert not gaps, f'{label}: blue selection has blank pixels from {min(gaps)} to {max(gaps)} at y={y}'
    return last-first


def main():
    assert_discretionary_hyphen_charbox()
    # A local run must not dirty the repository with generated screenshot files.
    subprocess.run(['git', 'check-ignore', '--quiet', 'test/.selection-e2e/probe.png'],
                   cwd=ROOT, check=True)
    native, image = fixture()
    rows = physical_rows(native)
    assert len(rows) == 5 and all(len(row['words'])==10 for row in rows)
    source = (ROOT / 'lib' / 'client.js').read_text(encoding='utf8')
    backtick = chr(96)
    css = source.split('const css = '+backtick,1)[1].split('\n'+backtick,1)[0]
    assert '.paper-pdf-char::selection' in css
    assert 'pdfGlyphAdvances(word, activePdf.width / 1000)' in source
    results = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width':1600,'height':1100},device_scale_factor=1)
        for zoom, crop in ((1,None),(1.25,None),(2,None),(1.5,(.1,.03,.0753,.02))):
            samples, raster, width, height = cropped(rows,image,crop)
            data = io.BytesIO()
            raster.save(data, format='PNG')
            page.evaluate(MOUNT, {'source':source,'css':css,'rows':samples,'pdfWidth':width,
                'pdfHeight':height,'png':base64.b64encode(data.getvalue()).decode(),'zoom':zoom})
            positions = page.evaluate(GEOMETRY)
            delta = max(abs(row['actual']-row['pdf']*width*zoom/1000) for row in positions)
            assert delta < .5, f'zoom={zoom}, crop={crop}: character coordinate error {delta:.3f}px'
            end = len(samples[0]['words'][-1]['chars'])-1
            whole = page.evaluate(SELECT, {'row':0,'firstWord':0,'firstChar':0,'lastWord':len(samples[0]['words'])-1,'lastChar':end})
            expected = ''.join(w['text'] for w in samples[0]['words'])
            assert whole['text']==expected, (whole['text'],expected)
            shot=page.screenshot()
            pixels=Image.open(io.BytesIO(shot)).convert('RGB')
            count=assert_solid(pixels,whole,f'whole zoom={zoom}, crop={crop}')
            (ARTIFACTS / f'zoom-{zoom}-crop-{bool(crop)}.png').write_bytes(shot)
            # True pointer drag must select what the image shows, not only a programmatic Range.
            page.mouse.move(whole['left']+1,(whole['top']+whole['bottom'])/2)
            page.mouse.down()
            page.mouse.move(whole['right']-1,(whole['top']+whole['bottom'])/2,steps=12)
            page.mouse.up()
            assert page.evaluate('() => getSelection().toString()')==expected
            partial=page.evaluate(SELECT,{'row':0,'firstWord':0,'firstChar':2,'lastWord':2,'lastChar':3})
            wanted=samples[0]['words'][0]['text'][2:]+samples[0]['words'][1]['text']+samples[0]['words'][2]['text'][:4]
            assert partial['text']==wanted
            partial_pixels=Image.open(io.BytesIO(page.screenshot())).convert('RGB')
            assert_solid(partial_pixels,partial,f'partial zoom={zoom}, crop={crop}')
            y=round((partial['top']+partial['bottom'])/2)
            for x in range(max(0,math.floor(partial['left'])-8), math.floor(partial['left'])-2):
                assert not is_blue(partial_pixels.getpixel((x,y))),f'selection starts too early: {x}'
            for x in range(math.ceil(partial['right'])+2,math.ceil(partial['right'])+8):
                assert not is_blue(partial_pixels.getpixel((x,y))),f'selection ends too late: {x}'
            # Repeat the real rendered-blue check for each physical PDF font row,
            # including rows with leading added above/below them.
            for line_index in range(1, len(samples)):
                line = samples[line_index]
                end_index = len(line['words'][-1]['chars']) - 1
                rect = page.evaluate(SELECT, {'row':line_index,'firstWord':0,'firstChar':0,
                                              'lastWord':len(line['words'])-1,'lastChar':end_index})
                assert rect['text']==''.join(word['text'] for word in line['words'])
                image_row = Image.open(io.BytesIO(page.screenshot())).convert('RGB')
                assert_solid(image_row,rect,f'font-row={line_index}, zoom={zoom}, crop={crop}')
            results.append({'zoom':zoom,'crop':bool(crop),'characters_checked':len(positions),
                            'rows_blue_verified':len(samples),
                            'max_error_px':round(delta,4),'consecutive_blue_pixels':count})
        browser.close()
    print(json.dumps({'status':'PASS','runs':results},ensure_ascii=False))


if __name__ == '__main__':
    main()
