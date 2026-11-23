import { common, createLowlight } from 'lowlight';
import type { Nodes } from 'hast';
import stringWidth from 'string-width';
import { renderAsync } from '@resvg/resvg-js';

const highlighter = createLowlight(common);
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const columns = 56, rowsPerPage = 30;
const ink = '#182538';
const palette: Record<string,string> = {
  keyword: '#7634a0', literal: '#844096', type: '#005f79', built_in: '#005f79',
  title: '#184fa0', string: '#196043', regexp: '#196043', comment: '#546676',
  number: '#a03c17', attr: '#164f86', meta: '#854521', variable: '#7c3947',
};
type Run = {text:string; color:string};
type Glyph = Run & {width:number};
type Row = {label:string; inset:number; glyphs:Glyph[]; width:number};

function highlight(code: string, language: string): Run[] {
  if (!highlighter.registered(language)) return [{text:code,color:ink}];
  const runs: Run[] = [];
  function visit(node: Nodes, color: string) {
    if (node.type === 'text') runs.push({text:node.value,color});
    if (node.type === 'element' && Array.isArray(node.properties.className)) {
      for (const name of node.properties.className) {
        const key = String(name).replace(/^hljs-/, '');
        if (Object.hasOwn(palette,key)) { color = palette[key]; break; }
      }
    }
    if ('children' in node) for (const child of node.children) visit(child,color);
  }
  try { visit(highlighter.highlight(language,code),ink); }
  catch { return [{text:code,color:ink}]; }
  return runs.map(run=>run.text).join('') === code ? runs : [{text:code,color:ink}];
}

function layout(code: string, language: string): Row[] {
  const lines: Glyph[][] = [[]];
  let column = 0;
  for (const run of highlight(code,language)) {
    for (const {segment} of graphemes.segment(run.text)) {
      if (segment === '\n') { lines.push([]); column = 0; continue; }
      const text = segment === '\t' ? ' '.repeat(4 - column % 4) : segment;
      const width = /^[ -~]+$/.test(text) ? text.length : stringWidth(text);
      lines[lines.length-1].push({text,width,color:run.color});
      column += width;
    }
  }
  const rows: Row[] = [];
  for (const [index,line] of lines.entries()) {
    const indent = line.findIndex(glyph => glyph.text.trim());
    let start = 0;
    do {
      const inset = start === 0 ? 0 : Math.min(12, Math.max(0,indent) + 2);
      let width = inset, end = start, breakAt = start, breakWidth = width;
      while (end < line.length && width + line[end].width <= columns) {
        width += line[end].width;
        if (!line[end++].text.trim() && width >= columns - 12) { breakAt = end; breakWidth = width; }
      }
      if (end < line.length && breakAt > start) { end = breakAt; width = breakWidth; }
      rows.push({label:start === 0 ? String(index+1) : '↳', inset, glyphs:line.slice(start,end), width});
      start = end;
    } while (start < line.length);
  }
  return rows;
}

const escapeXml = (text: string) => text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const cell = 16.8, left = 82, rowHeight = 42;
function pageSvg(rows: Row[], width: number, label: string, page: number, total: number): string {
  const height = 84 + rows.length * rowHeight;
  const lines = rows.map((row,i) => {
    const y = 90 + i * rowHeight;
    let fragments = '', color = '', value = '', column = row.inset, start = column;
    function flush() {
      if (value.trim()) fragments += `<text x="${left + start*cell}" y="${y}" fill="${color}">${escapeXml(value)}</text>`;
      value = '';
    }
    for (const glyph of row.glyphs) {
      if (glyph.color !== color) { flush(); start = column; color = glyph.color; }
      value += glyph.text;
      column += glyph.width;
    }
    flush();
    return `<text x="59" y="${y}" text-anchor="end" fill="#657583" font-size="21">${row.label}</text>${fragments}`;
  }).join('');
  const counter = total > 1 ? `<text x="${width-24}" y="38" text-anchor="end">${page} / ${total}</text>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" xml:space="preserve">
    <rect width="100%" height="100%" fill="#fafbfd"/><rect width="100%" height="55" fill="#e9eff5"/>
    <g font-family="Cascadia Mono, Consolas, DejaVu Sans Mono, Microsoft YaHei, monospace" font-size="23" fill="#354d63">
      <text x="24" y="38">${escapeXml(label)}</text>${counter}</g>
    <path d="M70 55V${height}" stroke="#e0e6ed"/>
    <g font-family="Cascadia Mono, Consolas, DejaVu Sans Mono, Microsoft YaHei, monospace" font-size="28">${lines}</g></svg>`;
}

export async function renderCode(code: string, language: string, maxPages: number, maxBytes: number): Promise<Buffer[]> {
  if (!code.trim() || code.length > 40_000 || maxPages < 1 || maxBytes < 1 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(code)) throw new Error('Unsupported code block');
  const label = /^[\w#+.-]{1,32}$/.test(language) ? language : '代码';
  const rows = layout(code.replace(/\r\n?/g,'\n'),language.toLowerCase());
  const total = Math.ceil(rows.length/rowsPerPage);
  if (total > maxPages) throw new Error('Code image limit reached');
  const width = Math.ceil(left + 24 + Math.max(24,label.length + 8,...rows.map(row=>row.width))*cell);
  const pages: Buffer[] = [];
  let bytes = 0;
  for (let i = 0; i < total; i++) {
    const page = rows.slice(i*rowsPerPage,(i+1)*rowsPerPage);
    const svg = pageSvg(page,width,label,i+1,total);
    const png = (await renderAsync(svg,{font:{defaultFontFamily:'Consolas'}})).asPng();
    bytes += png.length;
    if (bytes > maxBytes) throw new Error('Code image size limit reached');
    pages.push(png);
  }
  return pages;
}
