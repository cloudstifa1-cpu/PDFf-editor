"""Word / Excel / PowerPoint → PDF test. Run from the repo root:  python3 tests/test_office.py
Opens each sample file through the app's Open button and checks the PDF it makes."""
import asyncio, os, subprocess, sys, time
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8798
FIX = lambda n: os.path.join(ROOT, 'tests', 'fixtures', n)

READ = """async () => {
  const { S } = await import('/js/app.js');
  let text = '';
  for (let i = 1; i <= S.pdf.numPages; i++) {
    const tc = await (await S.pdf.getPage(i)).getTextContent();
    text += tc.items.map(t => t.str).join(' ') + '\\n';
  }
  const p1 = await S.pdf.getPage(1), ops = await p1.getOperatorList();
  return { name: S.name, pages: S.pdf.numPages, text, dirty: S.dirty,
           images: ops.fnArray.filter(f => f === 85 || f === 86).length };
}"""

async def main():
    srv = subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT)], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    fails = []
    def check(name, ok, info=''):
        print(('PASS ' if ok else 'FAIL ') + name, info)
        if not ok: fails.append(name)
    try:
        async with async_playwright() as p:
            b = await p.chromium.launch()
            ctx = await b.new_context(viewport={'width': 380, 'height': 800}, has_touch=True, is_mobile=True)
            pg = await ctx.new_page()
            errs = []
            pg.on('pageerror', lambda e: errs.append(str(e)))
            pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
            await pg.goto(f'http://localhost:{PORT}/')

            accept = await pg.get_attribute('#filePdf', 'accept')
            check('file list shows Word, Excel and PowerPoint files', all(x in accept for x in ('.docx', '.xlsx', '.pptx', '.csv', 'wordprocessingml')))

            async def open_file(n):
                await pg.evaluate("() => import('/js/app.js').then(m => { m.S.dirty = false; document.querySelector('#toast').textContent = ''; })")
                await pg.set_input_files('#filePdf', FIX(n))
                await pg.wait_for_function(f"() => document.querySelector('#toast').textContent.includes('Made a PDF from {n}')", timeout=20000)
                await pg.wait_for_selector('.page canvas')
                return await pg.evaluate(READ)

            r = await open_file('sample.docx')
            check('Word: opens as PDF with .pdf name', r['name'] == 'sample.pdf', r['name'])
            check('Word: heading, paragraph, bold, bullet kept', all(s in r['text'] for s in ('Raven Test Report', 'First paragraph', 'Bold line here', '•', 'Bullet one')))
            check('Word: table cells kept', all(s in r['text'] for s in ('Name', 'Amount', 'Widget', '42')))
            check('Word: page break makes page 2', r['pages'] == 2 and 'Second page text' in r['text'].split('\n')[1], f"{r['pages']} pages")
            check('Word: picture kept', r['images'] >= 1, f"{r['images']} images")
            check('Word: marked unsaved so Save is offered', r['dirty'] is True)

            r = await open_file('sample.xlsx')
            check('Excel: sheet names and cells kept', all(s in r['text'] for s in ('Budget', 'Item', 'Cost', 'Paper', '12.5', 'Ink', 'printer')))
            check('Excel: wide sheet split over pages, all 30 columns present', all(f'Column{i}' in r['text'] for i in (1, 15, 30)) and r['pages'] >= 3, f"{r['pages']} pages")
            check('Excel: header row repeated on each column page', r['text'].count('Column') >= 30)

            r = await open_file('sample.csv')
            check('CSV: cells kept', all(s in r['text'] for s in ('City', 'Tulsa', '413000', 'Norman')))

            r = await open_file('sample.pptx')
            check('PowerPoint: one page per slide', r['pages'] == 2, f"{r['pages']} pages")
            check('PowerPoint: title and text kept', all(s in r['text'] for s in ('Slide One Title', 'Point about apps', 'Second slide words')))
            w = await pg.evaluate("() => import('/js/app.js').then(async m => { const v = (await m.S.pdf.getPage(1)).getViewport({scale:1}); return v.width > v.height; })")
            check('PowerPoint: pages are landscape like slides', w)

            # a broken file shows a message instead of crashing
            bad = FIX('broken.docx')
            open(bad, 'wb').write(b'not really a word file')
            try:
                await pg.set_input_files('#filePdf', bad)
                await pg.wait_for_function("() => [...document.querySelectorAll('.toast,#toast')].some(t => /Could not open/.test(t.textContent))", timeout=10000)
                check('broken file shows a clear message', True)
            except Exception as e:
                check('broken file shows a clear message', False, str(e)[:120])
            finally:
                os.remove(bad)

            check('no page errors', not errs, '; '.join(errs)[:300])
            await b.close()
    finally:
        srv.terminate()
    print('ALL PASSED' if not fails else f'{len(fails)} FAILED')
    sys.exit(1 if fails else 0)

asyncio.run(main())
