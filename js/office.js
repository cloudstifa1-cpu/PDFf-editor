// Turn Word (.docx), Excel (.xlsx/.xls/.csv) and PowerPoint (.pptx) files into PDFs. All done on the device.
import { Writer, wrap } from './templates.js';
import { safeText } from './export.js';
import { loadScript } from './ui.js';

export const OFFICE_RE = /\.(docx|xlsx|xlsm|xls|csv|pptx)$/i;
export const OFFICE_ACCEPT = '.docx,.xlsx,.xlsm,.xls,.csv,.pptx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv,application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const isOffice = name => OFFICE_RE.test(name || '');
export const pdfName = name => String(name || 'Document').replace(OFFICE_RE, '') + '.pdf';

const EMU = 12700;                       // EMUs per PDF point
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rgbHex = h => { const n = parseInt(h, 16); return PDFLib.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };
const kids = (el, ns, name) => [...el.childNodes].filter(n => n.namespaceURI === ns && n.localName === name);
const kid = (el, ns, name) => kids(el, ns, name)[0] || null;
const all = (el, ns, name) => [...el.getElementsByTagNameNS(ns, name)];
const attr = (el, ns, name) => el?.getAttributeNS(ns, name) ?? el?.getAttribute(name.includes(':') ? name : 'w:' + name) ?? null;
const xml = s => new DOMParser().parseFromString(s, 'application/xml');

/** Main entry: file bytes + name in, PDF bytes out. */
export async function officeToPdf(bytes, name) {
  const ext = (name.match(OFFICE_RE) || [])[1]?.toLowerCase();
  if (ext === 'docx') return docxToPdf(bytes);
  if (ext === 'pptx') return pptxToPdf(bytes);
  if (ext) return sheetToPdf(bytes, ext);
  throw new Error('Not a Word, Excel or PowerPoint file');
}

async function zipOf(bytes) {
  await loadScript('vendor/office/jszip.js');
  try { return await JSZip.loadAsync(bytes); }
  catch { throw new Error('This file is damaged or is an old format (.doc / .ppt). Save it as .docx / .pptx and try again.'); }
}

async function rels(zip, path) {
  const out = {}, f = zip.file(path); if (!f) return out;
  for (const r of xml(await f.async('string')).getElementsByTagName('Relationship')) out[r.getAttribute('Id')] = r.getAttribute('Target');
  return out;
}
const resolve = (dir, target) => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (dir + '/' + target).split('/'), out = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
};

async function embedPic(doc, zip, path) {
  const f = zip.file(path); if (!f) return null;
  const b = await f.async('uint8array');
  try {
    if (b[0] === 0x89 && b[1] === 0x50) return await doc.embedPng(b);
    if (b[0] === 0xff && b[1] === 0xd8) return await doc.embedJpg(b);
  } catch {}
  return null;                           // other picture types (EMF, SVG…) are skipped
}

/* ---------------- Word ---------------- */

async function docxToPdf(bytes) {
  const zip = await zipOf(bytes);
  const main = zip.file('word/document.xml');
  if (!main) throw new Error('This is not a Word .docx file');
  const dom = xml(await main.async('string')), rl = await rels(zip, 'word/_rels/document.xml.rels');
  const w = await Writer.create([612, 792], 54);
  const body = dom.getElementsByTagNameNS(W, 'body')[0];
  for (const el of body.childNodes) {
    if (el.namespaceURI !== W) continue;
    if (el.localName === 'p') await wordPara(w, zip, rl, el);
    else if (el.localName === 'tbl') wordTable(w, el);
  }
  return w.save();
}

function paraInfo(p) {
  const pPr = kid(p, W, 'pPr');
  const style = (attr(kid(pPr || p, W, 'pStyle'), W, 'val') || '').toLowerCase();
  const jc = attr(kid(pPr || p, W, 'jc'), W, 'val');
  const list = !!(pPr && kid(pPr, W, 'numPr')) || /list|bullet/.test(style);
  const align = jc === 'center' ? 'center' : (jc === 'right' || jc === 'end') ? 'right' : 'left';
  return { style, align, list };
}

function runsOf(p) {
  let text = '', bold = 0, chars = 0, size = 0, color = null, breakBefore = false;
  for (const r of all(p, W, 'r')) {
    const rPr = kid(r, W, 'rPr');
    const b = rPr && kid(rPr, W, 'b') && attr(kid(rPr, W, 'b'), W, 'val') !== '0' && attr(kid(rPr, W, 'b'), W, 'val') !== 'false';
    const sz = rPr && attr(kid(rPr, W, 'sz'), W, 'val');
    const c = rPr && attr(kid(rPr, W, 'color'), W, 'val');
    for (const n of r.childNodes) {
      if (n.namespaceURI !== W) continue;
      let t = '';
      if (n.localName === 't') t = n.textContent;
      else if (n.localName === 'tab') t = '    ';
      else if (n.localName === 'br') { if (attr(n, W, 'type') === 'page') { if (!text) breakBefore = true; } else t = '\n'; }
      if (t) { text += t; chars += t.length; if (b) bold += t.length; if (sz && !size) size = sz / 2; if (c && /^[0-9a-f]{6}$/i.test(c) && !color) color = c; }
    }
  }
  return { text, bold: chars > 0 && bold / chars > 0.6, size, color, breakBefore };
}

async function wordPara(w, zip, rl, p) {
  const { style, align, list } = paraInfo(p);
  const r = runsOf(p);
  if (r.breakBefore || all(p, W, 'br').some(b => attr(b, W, 'type') === 'page' && !r.text)) { w.newPage(); }
  // pictures in this paragraph
  for (const blip of all(p, A, 'blip')) {
    const id = blip.getAttributeNS(R, 'embed'); if (!id || !rl[id]) continue;
    const img = await embedPic(w.doc, zip, resolve('word', rl[id])); if (!img) continue;
    const extent = p.getElementsByTagNameNS('http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing', 'extent')[0];
    let iw = extent ? +extent.getAttribute('cx') / EMU : img.width * 0.75, ih = extent ? +extent.getAttribute('cy') / EMU : img.height * 0.75;
    const scale = Math.min(1, w.width / iw, (w.size[1] - w.m * 2) / ih); iw *= scale; ih *= scale;
    w.need(ih + 6); w.y -= ih;
    const x = w.m + (align === 'center' ? (w.width - iw) / 2 : align === 'right' ? w.width - iw : 0);
    w.page.drawImage(img, { x, y: w.y, width: iw, height: ih }); w.y -= 6;
  }
  if (!r.text.trim()) { if (!all(p, A, 'blip').length) w.gap(8); return; }
  const h = /^(title)$/.test(style) ? 24 : /heading1|^1$/.test(style) ? 18 : /heading2/.test(style) ? 15 : /heading[3-9]|subtitle/.test(style) ? 13 : 0;
  const size = h || Math.max(7, Math.min(r.size || 11, 28));
  const opts = { font: h || r.bold ? 'bold' : 'reg', size, align, after: h ? 8 : 6, color: r.color ? rgbHex(r.color) : undefined };
  if (!opts.color) delete opts.color;
  if (h) w.gap(4);
  for (const [i, line] of r.text.split('\n').entries()) {
    if (list) w.text((i ? '   ' : '•  ') + line, { ...opts, indent: 14 });
    else w.text(line, { ...opts, after: i < r.text.split('\n').length - 1 ? 0 : opts.after });
  }
}

function wordTable(w, tbl) {
  const rows = kids(tbl, W, 'tr').map(tr => kids(tr, W, 'tc').map(tc => kids(tc, W, 'p').map(p => runsOf(p).text).join('\n')));
  drawGrid(w, rows, 10, { header: false });
}

/** Draws a table of text with wrapped cells, starting new pages as needed. */
function drawGrid(w, rows, size, { header = false, widths = null } = {}) {
  const n = Math.max(1, ...rows.map(r => r.length));
  const cw = widths || Array(n).fill(w.width / n);
  const f = w.f.reg, fb = w.f.bold, pad = 3, lead = size * 1.25;
  const black = PDFLib.rgb(0, 0, 0), grey = PDFLib.rgb(0.55, 0.55, 0.55), shade = PDFLib.rgb(0.9, 0.92, 0.96);
  const lay = (row, bold) => cw.map((cwid, i) => {
    const font = bold ? fb : f;
    return String(row[i] ?? '').split('\n').flatMap(t => wrap(safeText(font, t, w.cache), font, size, Math.max(10, cwid - pad * 2)));
  });
  const drawRow = (row, bold) => {
    const cells = lay(row, bold), h = Math.max(1, ...cells.map(c => c.length)) * lead + pad * 2;
    if (w.y - h < w.m) { w.newPage(); if (header && rows[0] && row !== rows[0]) drawRow(rows[0], true); }
    let x = w.m;
    cells.forEach((lines, i) => {
      if (bold) w.page.drawRectangle({ x, y: w.y - h, width: cw[i], height: h, color: shade });
      w.page.drawRectangle({ x, y: w.y - h, width: cw[i], height: h, borderColor: grey, borderWidth: 0.6 });
      lines.forEach((ln, k) => ln && w.page.drawText(ln, { x: x + pad, y: w.y - pad - size - k * lead + 1, size, font: bold ? fb : f, color: black }));
      x += cw[i];
    });
    w.y -= h;
  };
  rows.forEach((row, i) => drawRow(row, header && i === 0));
  w.gap(10);
}

/* ---------------- Excel / CSV ---------------- */

async function sheetToPdf(bytes, ext) {
  await loadScript('vendor/office/xlsx.js');
  let book;
  try { book = XLSX.read(bytes, { type: 'array', ...(ext === 'csv' ? { raw: false } : {}) }); }
  catch { throw new Error('Could not read this spreadsheet'); }
  const w = await Writer.create([792, 612], 36);           // landscape
  let first = true;
  for (const sheetName of book.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { header: 1, raw: false, blankrows: false, defval: '' })
      .map(r => r.map(v => String(v ?? '')));
    if (!rows.some(r => r.some(v => v.trim()))) continue;
    if (!first) w.newPage(); first = false;
    if (book.SheetNames.length > 1 || ext !== 'csv') w.text(sheetName, { font: 'bold', size: 14, after: 8 });
    const size = 9, n = Math.max(...rows.map(r => r.length));
    // trim empty columns on the right
    let used = n; while (used > 1 && rows.every(r => !(r[used - 1] || '').trim())) used--;
    const width = i => Math.min(200, Math.max(30, ...rows.slice(0, 300).map(r => w.f.reg.widthOfTextAtSize(safeText(w.f.reg, (r[i] || '').split('\n')[0], w.cache), size) + 8)));
    const widths = Array.from({ length: used }, (_, i) => width(i));
    // split wide sheets into column groups that fit the page
    const groups = []; let g = [], sum = 0;
    widths.forEach((cw, i) => { if (g.length && sum + cw > w.width) { groups.push(g); g = []; sum = 0; } g.push(i); sum += cw; });
    groups.push(g);
    groups.forEach((cols, gi) => {
      if (gi) { w.newPage(); w.text(`${sheetName} (columns ${cols[0] + 1}–${cols[cols.length - 1] + 1})`, { font: 'bold', size: 12, after: 6 }); }
      const cw = cols.map(i => widths[i]), tot = cw.reduce((a, b) => a + b, 0);
      const stretch = tot < w.width * 0.6 ? 1 : w.width / tot > 1 ? w.width / tot : 1;
      drawGrid(w, rows.map(r => cols.map(i => r[i] || '')), size, { header: true, widths: cw.map(x => x * stretch) });
    });
  }
  if (first) w.text('(This spreadsheet is empty.)');
  return w.save();
}

/* ---------------- PowerPoint ---------------- */

async function pptxToPdf(bytes) {
  const zip = await zipOf(bytes);
  const pres = zip.file('ppt/presentation.xml');
  if (!pres) throw new Error('This is not a PowerPoint .pptx file');
  const pdom = xml(await pres.async('string')), prl = await rels(zip, 'ppt/_rels/presentation.xml.rels');
  const sz = pdom.getElementsByTagName('p:sldSz')[0];
  const PW = sz ? +sz.getAttribute('cx') / EMU : 720, PH = sz ? +sz.getAttribute('cy') / EMU : 405;
  const ids = [...pdom.getElementsByTagName('p:sldId')].map(s => s.getAttributeNS(R, 'id') || s.getAttribute('r:id'));
  const doc = await PDFLib.PDFDocument.create();
  const F = { reg: await doc.embedFont(PDFLib.StandardFonts.Helvetica), bold: await doc.embedFont(PDFLib.StandardFonts.HelveticaBold) };
  const cache = new Map();
  for (const id of ids) {
    const path = resolve('ppt', prl[id] || ''); const f = zip.file(path); if (!f) continue;
    const dom = xml(await f.async('string'));
    const srl = await rels(zip, path.replace(/([^/]+)$/, '_rels/$1.rels'));
    const page = doc.addPage([PW, PH]);
    page.drawRectangle({ x: 0, y: 0, width: PW, height: PH, color: PDFLib.rgb(1, 1, 1) });
    let autoY = PH - 30;                  // for boxes whose position comes from the layout
    const place = el => {
      const off = el.getElementsByTagNameNS(A, 'off')[0], ext = el.getElementsByTagNameNS(A, 'ext')[0];
      if (!off || !ext) return null;
      return { x: +off.getAttribute('x') / EMU, y: +off.getAttribute('y') / EMU, w: +ext.getAttribute('cx') / EMU, h: +ext.getAttribute('cy') / EMU };
    };
    // pictures first, so text sits on top
    for (const pic of dom.getElementsByTagName('p:pic')) {
      const blip = pic.getElementsByTagNameNS(A, 'blip')[0]; const rid = blip?.getAttributeNS(R, 'embed');
      const box = place(pic); if (!rid || !srl[rid] || !box) continue;
      const img = await embedPic(doc, zip, resolve(path.replace(/\/[^/]+$/, ''), srl[rid])); if (!img) continue;
      page.drawImage(img, { x: box.x, y: PH - box.y - box.h, width: box.w, height: box.h });
    }
    for (const sp of dom.getElementsByTagName('p:sp')) {
      const tx = sp.getElementsByTagName('p:txBody')[0]; if (!tx) continue;
      const ph = sp.getElementsByTagName('p:ph')[0]?.getAttribute('type') || '';
      const isTitle = /title/i.test(ph);
      let box = place(sp);
      if (!box) { box = { x: 36, y: PH - autoY, w: PW - 72, h: isTitle ? 60 : PH - (PH - autoY) - 20 }; }
      let y = PH - box.y - 4;
      for (const p of tx.getElementsByTagNameNS(A, 'p')) {
        const rs = [...p.getElementsByTagNameNS(A, 'r')];
        const text = rs.map(r => r.getElementsByTagNameNS(A, 't')[0]?.textContent || '').join('');
        const rPr = p.getElementsByTagNameNS(A, 'rPr')[0] || p.getElementsByTagNameNS(A, 'endParaRPr')[0];
        const size = Math.max(6, Math.min(72, rPr?.getAttribute('sz') ? +rPr.getAttribute('sz') / 100 : isTitle ? 32 : 18));
        if (!text.trim()) { y -= size * 0.6; continue; }
        const font = rPr?.getAttribute('b') === '1' || isTitle ? F.bold : F.reg;
        const algn = p.getElementsByTagNameNS(A, 'pPr')[0]?.getAttribute('algn');
        const fill = rPr?.getElementsByTagNameNS(A, 'srgbClr')[0]?.getAttribute('val');
        const color = fill && /^[0-9a-f]{6}$/i.test(fill) ? rgbHex(fill) : PDFLib.rgb(0, 0, 0);
        const bullet = !isTitle && (p.getElementsByTagNameNS(A, 'pPr')[0]?.getAttribute('lvl') || ph === 'body') ? '• ' : '';
        for (const ln of wrap(safeText(font, bullet + text, cache), font, size, Math.max(20, box.w - 8))) {
          y -= size * 1.15;
          if (y < 4) break;
          const tw = font.widthOfTextAtSize(ln, size);
          const x = box.x + 4 + (algn === 'ctr' ? (box.w - 8 - tw) / 2 : algn === 'r' ? box.w - 8 - tw : 0);
          if (ln) page.drawText(ln, { x, y, size, font, color });
        }
        y -= size * 0.3;
      }
      autoY = Math.min(autoY, y - 10);
    }
  }
  if (!doc.getPageCount()) doc.addPage([PW, PH]);
  return doc.save();
}
