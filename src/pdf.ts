import { BRAND } from './brand.ts';
// A small PDF writer (no packages): US Letter pages, Helvetica and Helvetica-Bold (the PDF standard fonts, so nothing
// is embedded), text with measured widths, filled rectangles and lines. Enough for branded reports with tables and
// bar charts. Text is Windows-1252 (WinAnsi); characters outside it become "?".

const W_REG = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const W_BOLD = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
const CP1252: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };

/** The bytes a string becomes in WinAnsi. */
function codes(s: string): number[] {
  const out: number[] = [];
  for (const ch of s.normalize('NFC')) {
    const c = ch.codePointAt(0)!;
    if (c >= 32 && c <= 126) out.push(c);
    else if (CP1252[ch]) out.push(CP1252[ch]);
    else if (c >= 0xa0 && c <= 0xff) out.push(c);
    else if (ch === '▲') out.push(0x2b); else if (ch === '▼') out.push(0x2d);
    else if (c === 9 || c === 10 || c === 13) out.push(32);
    else out.push(0x3f);
  }
  return out;
}
const width1 = (c: number, bold: boolean) => (c >= 32 && c <= 126 ? (bold ? W_BOLD : W_REG)[c - 32] : c === 0x95 ? 350 : c === 0x97 ? 1000 : c === 0x85 ? 1000 : 556);
export function textWidth(s: string, size: number, bold = false) { return codes(s).reduce((a, c) => a + width1(c, bold), 0) * size / 1000; }
/** Splits text into lines no wider than `max` points. */
export function wrap(s: string, size: number, max: number, bold = false): string[] {
  const out: string[] = [];
  for (const para of String(s).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) <= max || !line) line = next; else { out.push(line); line = word; }
      while (textWidth(line, size, bold) > max && line.length > 1) {        // a single word longer than the line
        let cut = line.length - 1; while (cut > 1 && textWidth(line.slice(0, cut), size, bold) > max) cut--;
        out.push(line.slice(0, cut)); line = line.slice(cut);
      }
    }
    out.push(line);
  }
  return out;
}
const lit = (s: string) => '(' + codes(s).map(c => c === 0x28 || c === 0x29 || c === 0x5c ? '\\' + String.fromCharCode(c) : c < 128 ? String.fromCharCode(c) : '\\' + c.toString(8).padStart(3, '0')).join('') + ')';
export function rgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) ?? ['', '33', '33', '33'];
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
}
const n = (x: number) => (Math.round(x * 100) / 100).toString();
const col = (c: [number, number, number]) => c.map(v => n(v)).join(' ');

export const PAGE = { w: 612, h: 792 };

/** A document; coordinates are from the top-left in points (the writer flips them). */
export class Pdf {
  private pages: string[][] = [];
  private cur: string[] = [];
  title: string;
  constructor(title = 'Report') { this.title = title; this.addPage(); }
  addPage() { this.cur = []; this.pages.push(this.cur); }
  get pageCount() { return this.pages.length; }
  text(x: number, y: number, s: string, o: { size?: number; bold?: boolean; color?: string; align?: 'left' | 'right' | 'center' } = {}) {
    const size = o.size ?? 10, bold = !!o.bold;
    const w = o.align && o.align !== 'left' ? textWidth(s, size, bold) : 0;
    const x0 = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x;
    this.cur.push(`BT /${bold ? 'F2' : 'F1'} ${n(size)} Tf ${col(rgb(o.color ?? '#222222'))} rg ${n(x0)} ${n(PAGE.h - y)} Td ${lit(s)} Tj ET`);
  }
  rect(x: number, y: number, w: number, h: number, color: string) {
    if (w <= 0 || h <= 0) return;
    this.cur.push(`${col(rgb(color))} rg ${n(x)} ${n(PAGE.h - y - h)} ${n(w)} ${n(h)} re f`);
  }
  line(x1: number, y1: number, x2: number, y2: number, color = '#dddddd', width = 0.5) {
    this.cur.push(`${col(rgb(color))} RG ${n(width)} w ${n(x1)} ${n(PAGE.h - y1)} m ${n(x2)} ${n(PAGE.h - y2)} l S`);
  }
  /** The finished file. */
  bytes(): Buffer {
    const objs: string[] = [];
    const add = (s: string) => { objs.push(s); return objs.length; };
    const catalog = add(''), pagesObj = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids: number[] = [];
    for (const p of this.pages) {
      const content = p.join('\n');
      const c = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`));
    }
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    const info = add(`<< /Title ${lit(this.title)} /Producer (${BRAND}) >>`);
    let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
    const offsets: number[] = [];
    objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = Buffer.byteLength(out, 'latin1');
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, 'latin1');
  }
}
