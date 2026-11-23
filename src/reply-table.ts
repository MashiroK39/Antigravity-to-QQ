import { randomUUID } from 'node:crypto';
import type { Nodes, Root, Table } from 'mdast';
import { parseReplyMarkdown } from './qq-markdown.js';
import type { FormulaSpan } from './reply-math.js';

export type CellPart = string | {tex:string};
export type CellSpan = {row:number; col:number; rowSpan:number; colSpan:number};
export type ReplyTable = {
  rows: CellPart[][][]; align: NonNullable<Table['align']>;
  merges?: CellSpan[]; headerRows?: number;
};

function tableNodes(tree: Root) {
  const tables: Table[] = [], links = new Map<string,string>();
  function visit(node: Nodes) {
    if (node.type === 'table') tables.push(node);
    else if (node.type === 'definition' && !links.has(node.identifier)) links.set(node.identifier,node.url);
    else if ('children' in node) node.children.forEach(visit);
  }
  visit(tree);
  return {tables,links};
}

/** Protect TeX before Markdown consumes its escapes or interprets operators as emphasis. */
export function readReplyTables(source: string, tree: Root, cellFormulas: (start:number,end:number)=>FormulaSpan[]) {
  const {tables,links} = tableNodes(tree);
  if (!tables.length) return [];
  const prefix = '\uE000' + randomUUID() + ':';
  const token = new RegExp(prefix + '(\\d+)\uE001','g');
  const protectedMath: string[] = [];
  let from = 0, masked = '';
  for (const table of tables) for (const row of table.children) for (const cell of row.children) {
    const start = cell.position!.start.offset!, end = cell.position!.end.offset!;
    for (const span of cellFormulas(start,end)) {
      masked += source.slice(from,start+span.start) + prefix + protectedMath.length + '\uE001';
      protectedMath.push(span.tex.replace(/\\\|/g,'|'));
      from = start+span.end;
    }
  }
  const parsed = protectedMath.length ? tableNodes(parseReplyMarkdown(masked + source.slice(from))).tables : tables;
  if (parsed.length !== tables.length) throw new Error('Table structure changed');

  function inline(node: Nodes): string {
    if (node.type === 'text' || node.type === 'inlineCode') return node.value;
    if (node.type === 'html') return /^<br\s*\/?>$/i.test(node.value) ? '\n' : node.value;
    if (node.type === 'break') return '\n';
    if (node.type === 'footnoteReference') return '['+(node.label ?? node.identifier)+']';
    const label = 'children' in node ? node.children.map(inline).join('') : 'alt' in node ? node.alt || '' : '';
    const url = 'url' in node ? node.url : 'identifier' in node ? links.get(node.identifier) : '';
    return url && label && label !== url && 'mailto:'+label !== url ? label+'（'+url+'）' : label || url || '';
  }
  function parts(value: string): CellPart[] {
    const result: CellPart[] = [];
    let from = 0;
    for (const match of value.matchAll(token)) {
      if (match.index > from) result.push(value.slice(from,match.index));
      result.push({tex:protectedMath[Number(match[1])]});
      from = match.index + match[0].length;
    }
    if (from < value.length) result.push(value.slice(from));
    return result;
  }
  return parsed.map((node,i) => ({
    start: tables[i].position!.start.offset!, end: tables[i].position!.end.offset!,
    table: {align:node.align ?? [], rows:node.children.map(row => row.children.map(cell => parts(inline(cell))))},
  }));
}
