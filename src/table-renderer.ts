import { renderAsync } from '@resvg/resvg-js';
import stringWidth from 'string-width';
import type { CellPart, ReplyTable } from './reply-table.js';
import type { tableFormula } from './formula-renderer.js';

const fontSize = 26, charWidth = 15, lineHeight = 37;
const padding = 16, margin = 12, maxWidth = 1560, maxHeight = 1700;
const graphemes = new Intl.Segmenter(undefined,{granularity:'grapheme'});
const xml = (text:string) => text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
type MathImage = Awaited<ReturnType<typeof tableFormula>>;
type Run = {text:string; width:number} | (MathImage & {scale?:number});
type Line = {runs:Run[]; width:number; height:number};
type Cell = {col:number; width:number; lines:Line[]};
type Row = {cells:Cell[]; height:number; header:boolean};

function textRuns(text:string): Run[] {
  return Array.from(graphemes.segment(text),({segment}) => ({
    text:segment, width:segment === '\n' ? 0 : charWidth * stringWidth(segment),
  }));
}

function wrap(runs:Run[], width:number): Line[] {
  const lines: Line[] = [];
  let line: Line = {runs:[],width:0,height:lineHeight};
  function newline() {
    lines.push(line);
    line = {runs:[],width:0,height:lineHeight};
  }
  for (const run of runs) {
    if ('text' in run && run.text === '\n') { newline(); continue; }
    const size = Math.min(run.width,width);
    if (line.width && line.width + size > width) newline();
    const last = line.runs.at(-1);
    if ('svg' in run) {
      const scale = size/run.width;
      line.runs.push({...run,width:size,height:run.height*scale,scale});
      line.height = Math.max(line.height,Math.ceil(run.height*scale)+6);
    } else if (last && 'text' in last) {
      last.text += run.text;
      last.width += size;
    } else line.runs.push({...run});
    line.width += size;
  }
  newline();
  return lines;
}

function pageSvg(rows:Row[], widths:number[], align:ReplyTable['align']): string {
  const width = widths.reduce((a,b)=>a+b) + 2*margin;
  const leftEdges = [margin];
  for (const w of widths) leftEdges.push(leftEdges[leftEdges.length-1]+w);
  const heights = new Map<Cell,number>();
  for (const row of rows) for (const cell of row.cells) heights.set(cell,(heights.get(cell) ?? 0)+row.height);
  const formulas = new Map<string,string>();
  let top = margin, body = '';
  for (const [i,row] of rows.entries()) {
    const fill = row.header ? '#e7eef4' : i%2 ? '#ffffff' : '#f7f9fc';
    for (const cell of row.cells) {
      const height = heights.get(cell);
      if (height === undefined) continue;
      heights.delete(cell); // One rectangle for the entire visible portion on this page.
      const {col,width:w,lines} = cell, x = leftEdges[col];
      body += `<rect x="${x}" y="${top}" width="${w}" height="${height}" fill="${fill}" stroke="#c3d0da"/>`;
      let y = top + (height-lines.reduce((n,l)=>n+l.height,0))/2;
      for (const line of lines) {
        let left = x + padding;
        if (align[col] === 'center') left = x + (w-line.width)/2;
        if (align[col] === 'right') left = x + w-padding-line.width;
        for (const run of line.runs) {
          if ('svg' in run) {
            let id = formulas.get(run.svg);
            if (!id) { id = 'm'+formulas.size; formulas.set(run.svg,id); }
            const topOfMath = y + (line.height-run.height)/2;
            body += `<use xlink:href="#${id}" transform="translate(${left} ${topOfMath}) scale(${run.scale ?? 1})"/>`;
          } else {
            const baseline = y + line.height/2 + fontSize*0.34;
            body += `<text x="${left}" y="${baseline}" font-weight="${row.header?600:400}">${xml(run.text)}</text>`;
          }
          left += run.width;
        }
        y += line.height;
      }
    }
    top += row.height;
  }
  const defs = Array.from(formulas,([svg,id])=>`<g id="${id}">${svg}</g>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${top+margin}" xml:space="preserve">
    <defs>${defs}</defs><rect width="100%" height="100%" fill="white"/>
    <g fill="#192b3c" font-size="${fontSize}" font-family="Consolas, DejaVu Sans Mono, Microsoft YaHei, sans-serif">${body}</g></svg>`;
}

export async function renderTable(table:ReplyTable, maxPages:number, maxBytes:number): Promise<Buffer[]> {
  const {rows,align} = table;
  const cols = rows.reduce((n,row)=>Math.max(n,row.length),0);
  if (!cols || cols > 24 || cols*rows.length > 4000 || maxPages < 1 || maxBytes < 1 ||
      JSON.stringify(rows).length > 100_000) throw new Error('Table image limit reached');
  const math = new Map<string,MathImage | null>();
  async function runs(parts:CellPart[]) {
    const result:Run[] = [];
    for (const part of parts) {
      if (typeof part === 'string') { result.push(...textRuns(part)); continue; }
      if (!math.has(part.tex)) {
        if (math.size >= 200) throw new Error('Table formula limit reached');
        const {tableFormula} = await import('./formula-renderer.js');
        let image:MathImage | null = null;
        try { image = await tableFormula(part.tex,fontSize); } catch { /* Keep unsupported TeX in its cell. */ }
        math.set(part.tex,image);
      }
      const image = math.get(part.tex);
      if (image) result.push(image);
      else result.push(...textRuns(part.tex));
    }
    return result;
  }
  const widths = Array<number>(cols).fill(64);
  const owners = rows.map(()=>Array<boolean>(cols).fill(false));
  const spans = new Map((table.merges ?? []).map(m=>[m.row*cols+m.col,m]));
  const anchors:{row:number;col:number;rowSpan:number;colSpan:number;runs:Run[];natural:number}[] = [];
  for (const [r,row] of rows.entries()) {
    for (let c=0;c<cols;c++) {
      if (owners[r][c]) continue;
      const span = spans.get(r*cols+c);
      const rowSpan = span?.rowSpan ?? 1, colSpan = span?.colSpan ?? 1;
      for (let i=r;i<r+rowSpan;i++) owners[i].fill(true,c,c+colSpan);
      const cell = await runs(row[c] ?? []);
      let lineWidth = 0, natural = 0;
      for (const run of cell) {
        if ('text' in run && run.text === '\n') lineWidth = 0;
        else lineWidth += run.width;
        natural = Math.max(natural,lineWidth+2*padding);
      }
      if (colSpan===1) widths[c] = Math.max(widths[c],Math.min(620,natural));
      anchors.push({row:r,col:c,rowSpan,colSpan,runs:cell,natural});
    }
  }
  for (const {col,colSpan,natural} of anchors) {
    if (colSpan===1) continue;
    const current = widths.slice(col,col+colSpan).reduce((sum,w)=>sum+w,0);
    const extra = Math.ceil((Math.min(620*colSpan,natural)-current)/colSpan);
    if (extra>0) for (let c=col;c<col+colSpan;c++) widths[c] += extra;
  }
  // Cap the widest columns first, keeping short labels at their natural size.
  const available = maxWidth - 2*margin;
  let lo = 0, hi = Math.max(...widths);
  while (lo < hi) {
    const cap = Math.ceil((lo+hi)/2);
    if (widths.reduce((sum,w)=>sum+Math.min(w,cap),0) <= available) lo = cap;
    else hi = cap-1;
  }
  const columns = widths.map(w=>Math.min(w,lo));
  const headerCount = table.headerRows ?? 1;
  const laidOut:Row[] = rows.map((_,i)=>({cells:[],height:lineHeight+2*padding,header:i<headerCount}));
  for (const a of anchors) {
    const width = columns.slice(a.col,a.col+a.colSpan).reduce((sum,w)=>sum+w,0);
    const lines = wrap(a.runs,width-2*padding);
    const cell:Cell = {col:a.col,width,lines};
    const minHeight = 2*padding+lines.reduce((sum,line)=>sum+line.height,0);
    for (let r=a.row;r<a.row+a.rowSpan;r++) {
      laidOut[r].cells.push(cell);
      // Even a one-row continuation on another page must fit the repeated label.
      laidOut[r].height = Math.max(laidOut[r].height,minHeight);
    }
  }
  const headers = laidOut.slice(0,headerCount);
  const pageStart = 2*margin+headers.reduce((n,row)=>n+row.height,0);
  if (pageStart > maxHeight) throw new Error('Table header too tall');
  const pages:Row[][] = [[...headers]];
  let height = pageStart;
  for (const row of laidOut.slice(headerCount)) {
    if (row.height + pageStart > maxHeight) throw new Error('Table row too tall');
    if (height + row.height > maxHeight) {
      if (pages.length === maxPages) throw new Error('Table page limit reached');
      pages.push([...headers]);
      height = pageStart;
    }
    pages[pages.length-1].push(row);
    height += row.height;
  }
  const images:Buffer[] = [];
  let bytes = 0;
  for (const page of pages) {
    const svg = pageSvg(page,columns,align);
    const png = (await renderAsync(svg,{font:{defaultFontFamily:'Microsoft YaHei'}})).asPng();
    bytes += png.length;
    if (bytes > maxBytes) throw new Error('Table image size limit reached');
    images.push(png);
  }
  return images;
}
