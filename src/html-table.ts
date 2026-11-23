import { parseFragment, type DefaultTreeAdapterTypes as Html } from 'parse5';
import type { CellPart, CellSpan, ReplyTable } from './reply-table.js';
import type { FormulaSpan } from './reply-math.js';
import { htmlCheckboxMark, privateReplyElement } from './reply-disclosures.js';

const elements = (parent:Html.ParentNode) => parent.childNodes.filter((n):n is Html.Element=>'tagName' in n);
const attr = (el:Html.Element,key:string) => el.attrs.find(a=>a.name===key)?.value;
type ScanMath = (text:string)=>FormulaSpan[];

function cellParts(cell:Html.Element, scanMath:ScanMath): CellPart[] {
  const out:CellPart[] = [];
  function append(text:string) {
    if (!text) return;
    const last = out.at(-1);
    if (typeof last === 'string') out[out.length-1] = last+text;
    else out.push(text);
  }
  function visit(node:Html.ChildNode, literal:boolean) {
    if ('value' in node) {
      const text = literal ? node.value : node.value.replace(/\s+/g,' ');
      let from = 0;
      if (!literal) for (const f of scanMath(text)) {
        append(text.slice(from,f.start)); out.push({tex:f.tex}); from = f.end;
      }
      append(text.slice(from));
    } else if ('tagName' in node) {
      const mark = htmlCheckboxMark(node);
      if (privateReplyElement(node) || (node.tagName==='button' && !mark)) return;
      if (mark) append(mark+' ');
      if (node.tagName==='details') {
        const title=elements(node).find(el=>el.tagName==='summary');
        append('【');
        if (title) visit(title,literal); else append('详细说明');
        append('】\n');
        for (const child of node.childNodes) if (child!==title) visit(child,literal);
        append('\n');
        return;
      }
      if (node.tagName === 'br') { append('\n'); return; }
      if (node.tagName === 'img') append(attr(node,'alt') || '');
      const link = node.tagName === 'a' ? attr(node,'href') : '';
      if (link && /^https?:\/\//i.test(link)) {
        const label = cellParts(node,scanMath);
        for (const part of label) { if (typeof part==='string') append(part); else out.push(part); }
        if (!label.length) append(link);
        else if (label.length!==1 || label[0]!==link) append('（'+link+'）');
      } else for (const child of node.childNodes) visit(child,literal || node.tagName==='code' || node.tagName==='pre');
      if (node.tagName === 'p' || node.tagName === 'div' || node.tagName === 'li') append('\n');
    }
  }
  for (const child of cell.childNodes) visit(child,false);
  if (typeof out[0] === 'string') out[0] = out[0].trimStart();
  const last = out.at(-1);
  if (typeof last === 'string') out[out.length-1] = last.trimEnd();
  return out.filter(part=>part !== '');
}

function layout(table:Html.Element, scanMath:ScanMath): ReplyTable | undefined {
  const children = elements(table);
  const sections = ['thead','tbody','tfoot'].flatMap(tag=>children.filter(el=>el.tagName===tag));
  const groups = sections.map(section=>elements(section).filter(el=>el.tagName==='tr'));
  const count = groups.reduce((sum,group)=>sum+group.length,0);
  if (!count || count>4000) return;
  const rows:ReplyTable['rows'] = [], align:ReplyTable['align'] = [], merges:CellSpan[] = [];
  const until:number[] = []; // First row in which each column becomes free.
  let headerRows = 0;
  for (const [groupIndex,group] of groups.entries()) {
    for (const [index,tr] of group.entries()) {
      const row = rows.length, values:CellPart[][] = [];
      const cells = elements(tr).filter(el=>el.tagName==='td' || el.tagName==='th');
      if (headerRows === row && (sections[groupIndex].tagName==='thead' ||
          (cells.length && cells.every(el=>el.tagName==='th')))) headerRows++;
      let col = 0;
      for (const cell of cells) {
        while (until[col] > row) col++;
        const integer = (key:string) => {
          const raw = attr(cell,key)?.trim();
          return raw && /^\d+$/.test(raw) ? Number(raw) : 1;
        };
        const colSpan = Math.max(1,integer('colspan'));
        const rowSpan = Math.min(integer('rowspan') || group.length,group.length-index);
        if (col+colSpan>24 || (col+colSpan)*count>4000) return;
        for (let c=col;c<col+colSpan;c++) {
          if (until[c]>row) return; // Invalid overlapping HTML must not shift another cell's value.
          until[c] = row+rowSpan;
        }
        values[col] = cellParts(cell,scanMath);
        const alignment = attr(cell,'align') || attr(cell,'style')?.match(/text-align:\s*(center|right|left)/i)?.[1];
        if (!align[col] && (alignment==='center' || alignment==='right' || alignment==='left')) align[col] = alignment;
        if (colSpan>1 || rowSpan>1) merges.push({row,col,colSpan,rowSpan});
        col += colSpan;
      }
      rows.push(Array.from({length:until.length},(_,c)=>values[c] ?? []));
    }
  }
  if (!until.length) return;
  // An inferred header in a tbody may be merged with a data row. Keep that group in the body.
  for (const m of merges) if (m.row<headerRows && m.row+m.rowSpan>headerRows) headerRows = m.row;
  const caption = children.find(el=>el.tagName==='caption');
  if (caption) {
    for (const m of merges) m.row++;
    merges.unshift({row:0,col:0,rowSpan:1,colSpan:until.length});
    rows.unshift([cellParts(caption,scanMath)]);
    headerRows++;
  }
  return {rows,align,merges,headerRows};
}

/** Parse inert markup, retaining source offsets for mixed Markdown and delivery receipts. */
export function readHtmlTables(html:string, offset:number, scanMath:ScanMath) {
  const found:{start:number;end:number;table:ReplyTable}[] = [];
  const fragment = parseFragment(html,{sourceCodeLocationInfo:true});
  function findTables(parent:Html.ParentNode) {
    for (const el of elements(parent)) {
      if (el.tagName==='table') {
        const loc = el.sourceCodeLocation;
        if (!loc?.endTag) continue;
        const table = layout(el,scanMath);
        if (table) found.push({start:offset+loc.startOffset,end:offset+loc.endOffset,table});
      } else if (!['script','style','pre','code','template'].includes(el.tagName)) findTables(el);
    }
  }
  findTables(fragment);
  return found;
}
