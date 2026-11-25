import type { Nodes } from 'mdast';
import { parseReplyMarkdown, qqMarkdownPieces } from './qq-markdown.js';
import { readReplyTables, type ReplyTable } from './reply-table.js';
import { DEFAULT_REPLY_TEXT_LIMIT, splitReplyText } from './reply-split.js';
import { readHtmlTables } from './html-table.js';
import { expandReplyDisclosures } from './reply-disclosures.js';

export type ReplySegment = { text: string } | { png: Buffer; source: string };
export type ReplyMessage = { segments: ReplySegment[]; text: string };
export type FormulaSpan = { start: number; end: number; tex: string; display: boolean };
type CodeSpan = { start: number; end: number; code: string; language: string };
type TableSpan = { start: number; end: number; table: ReplyTable };
export type ReplySpan = CodeSpan | FormulaSpan | TableSpan;

/** Find Markdown math without treating quoted code, escaped dollars or prices as formulas. */
export function formulaSpans(text: string): FormulaSpan[] {
  const spans: FormulaSpan[] = [];
  const tokens = /\\[([]|\${1,2}|`+|(?<=^|[\n]) {0,3}~{3,}|\\begin\{(?:align\*?|aligned|gather\*?|equation\*?|[pbvBV]?matrix|cases)\}/g;
  const escaped = (at: number) => {
    let slashes = 0;
    while (at > 0 && text[--at] === '\\') slashes++;
    return (slashes & 1) === 1;
  };
  for (let match; (match = tokens.exec(text));) {
    const start = match.index, open = match[0], from = tokens.lastIndex;
    if (escaped(start)) continue;
    const fence = open.trim();
    if (fence.startsWith('`') || fence.startsWith('~')) {
      const newline = text.indexOf('\n', from);
      const fenceLine = fence.length >= 3 && /^ {0,3}$/.test(text.slice(text.lastIndexOf('\n', start - 1) + 1, start)) &&
        (fence[0] === '~' || !text.slice(from, newline < 0 ? text.length : newline).includes(fence[0]));
      if (fenceLine) {
        const close = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*\\r?$', 'gm');
        close.lastIndex = from;
        tokens.lastIndex = close.exec(text) ? close.lastIndex : text.length;
      } else {
        const close = new RegExp('(?<!' + fence[0] + ')' + fence + '(?!' + fence[0] + ')', 'g');
        close.lastIndex = from;
        if (close.exec(text)) tokens.lastIndex = close.lastIndex;
      }
      continue;
    }
    const environment = open.startsWith('\\begin');
    const close = environment ? open.replace('begin', 'end') : open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open;
    if (open === '$' && (!text[from] || /\s/.test(text[from]))) continue;
    let end = text.indexOf(close, from);
    while (end >= 0 && escaped(end)) end = text.indexOf(close, end + close.length);
    if (end < 0) continue;
    const body = text.slice(from, end);
    if (open === '$' && (/\n|\s$/.test(body) || /\d/.test(text[end + 1] || '') ||
        (text[end + 1] === '$' || text[end - 1] === '$'))) continue;
    const after = end + close.length;
    const tex = (environment ? text.slice(start, after) : body).trim();
    if (!tex) continue;
    spans.push({start, end: after, tex, display: environment || open === '$$' || open === '\\['});
    tokens.lastIndex = after;
  }
  return spans;
}

export function replySpans(text: string, desktopText = false): ReplySpan[] {
  const formulas = formulaSpans(text);
  const spans: ReplySpan[] = [...formulas];
  const maybeTable = /\||<table[\s>]|(?:^|\n) {0,3}(?::-+|-+:)/i.test(text);
  if (!maybeTable && !/(?:`{3}|~{3}|(?:^|\n)(?: {4}|\t)|(?:^|\n) *>)/.test(text) &&
      !(spans.length && /https?:|www\.|[\[<`]/i.test(text))) return spans;
  const literal: Array<{start:number;end:number}> = [];
  let lastHtmlTableEnd = 0;
  function visit(node: Nodes) {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === 'code') {
      // Native DOM code blocks are explicitly fenced by the extractor. Its
      // indented display lists are not Markdown's four-space code syntax.
      if(!desktopText||/^ {0,3}(?:`{3,}|~{3,})/.test(text.slice(start,end)))
        spans.push({start,end,code:node.value,language:node.lang || ''});
    } else if (['inlineCode','html','definition','image','imageReference'].includes(node.type)) {
      literal.push({start,end});
      if (node.type==='html' && start>=lastHtmlTableEnd && /<table[\s>]/i.test(node.value)) {
        let stop = end;
        // CommonMark ends an HTML block at a blank line; the table may continue below it.
        if (!/<\/table\s*>/i.test(node.value)) {
          const close = /<\/table\s*>/ig;
          close.lastIndex = end;
          if (close.exec(text)) stop = close.lastIndex;
        }
        const tables = readHtmlTables(text.slice(start,stop),start,formulaSpans);
        spans.push(...tables);
        lastHtmlTableEnd = tables.at(-1)?.end ?? end;
      }
    } else if (node.type === 'link' || node.type === 'linkReference') {
      const afterLabel = node.children.at(-1)?.position?.end.offset;
      literal.push({start: text[start] === '[' && afterLabel !== undefined ? afterLabel : start, end});
    }
    if ('children' in node) node.children.forEach(visit);
  }
  const insideLiteral = (offset: number) => literal.some(range => range.start <= offset && offset < range.end);
  try {
    const tree = parseReplyMarkdown(text);
    visit(tree);
    if (maybeTable) spans.push(...readReplyTables(text,tree,(start,end) =>
      formulaSpans(text.slice(start,end)).filter(span => !insideLiteral(start+span.start))));
  } catch { return formulas; }
  // Indented TeX may look like Markdown code, and program strings may look like math.
  // The outer block owns its complete source range.
  spans.sort((a,b) => a.start-b.start || b.end-a.end);
  let end = 0;
  return spans.filter(span => {
    if (span.start < end) return false;
    if ('tex' in span && insideLiteral(span.start)) return false;
    end = span.end;
    return true;
  });
}

export async function formatReply(text: string, desktopText = false, literals?:Set<string>): Promise<ReplySegment[]> {
  if (!desktopText) text = expandReplyDisclosures(text);
  const segments: ReplySegment[] = [];
  let pending = '', renderedBytes = 0, images = 0;
  for (const span of qqMarkdownPieces(text,replySpans(text,desktopText),desktopText,literals)) {
    if (typeof span === 'string') { pending += span; continue; }
    const source = text.slice(span.start, span.end);
    try {
      const pagesLeft = 16 - images, bytesLeft = 8 * 1024 * 1024 - renderedBytes;
      let rendered: string | Buffer[];
      if ('table' in span) {
        const { renderTable } = await import('./table-renderer.js');
        rendered = await renderTable(span.table,pagesLeft,bytesLeft);
      } else if ('code' in span) {
        if (span.language.toLowerCase() === 'mermaid') {
          const { renderMermaid } = await import('./mermaid-renderer.js');
          rendered = await renderMermaid(span.code,pagesLeft,bytesLeft);
        } else {
          const { renderCode } = await import('./code-renderer.js');
          rendered = await renderCode(span.code, span.language, pagesLeft, bytesLeft);
        }
      } else {
        const { formatFormula } = await import('./formula-renderer.js');
        const formula = await formatFormula(span.tex, span.display, pagesLeft > 0 && bytesLeft > 0);
        rendered = typeof formula === 'string' ? formula : [formula];
      }
      if (typeof rendered === 'string') pending += rendered;
      else {
        if (pending) segments.push({text: pending});
        // Store the original block once even when the image spans several QQ messages.
        rendered.forEach((png,i) => segments.push({png, source: i === 0 ? source : ''}));
        pending = '';
        images += rendered.length;
        renderedBytes += rendered.reduce((total,png) => total + png.length, 0);
      }
    } catch {
      pending += source;
    }
  }
  if (pending) segments.push({text: pending});
  // QQ already gives block images their own visual space. Keep a single line
  // break at existing text/image boundaries, without inventing breaks for inline math.
  return segments.map((segment,index)=>{
    if(!('text' in segment))return segment;
    let value=segment.text;
    if(index>0&&'png' in segments[index-1])value=value.replace(/^(?:[ \t]*\r?\n)+/,'\n');
    if(index+1<segments.length&&'png' in segments[index+1])value=value.replace(/(?:\r?\n[ \t]*)+$/,'\n');
    return {text:value};
  });
}

/** Keep an image at its position in the reply, even when QQ needs several messages. */
export function packReply(segments: ReplySegment[], maxText = DEFAULT_REPLY_TEXT_LIMIT, literals?:ReadonlySet<string>): ReplyMessage[] {
  const groups: ReplySegment[][] = [];
  let group: ReplySegment[] = [], length = 0, images = 0;
  const flush = () => {
    if (group.length) groups.push(group);
    group = []; length = 0; images = 0;
  };
  for (const segment of segments) {
    if ('png' in segment) {
      if (images === 4) flush();
      group.push(segment); images++;
    } else {
      const parts = splitReplyText(segment.text,maxText,maxText-length,literals);
      for (const [index,text] of parts.entries()) {
        if (index) flush();
        if (text) group.push({text});
        length += Array.from(text).length;
      }
    }
  }
  flush();
  return groups.map((segments, index) => {
    if (groups.length > 1) {
      const prefix = '(' + (index + 1) + '/' + groups.length + ')\n';
      if ('text' in segments[0]) segments[0].text = prefix + segments[0].text;
      else segments.unshift({text: prefix});
    }
    return {segments, text: segments.map(s => 'text' in s ? s.text : s.source).join('')};
  });
}

export async function packFormattedReply(text:string, desktopText = false, maxText = DEFAULT_REPLY_TEXT_LIMIT) {
  const literals = new Set<string>();
  const segments = await formatReply(text,desktopText,literals);
  return packReply(segments,maxText,literals);
}
