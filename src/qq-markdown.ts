import { randomUUID } from 'node:crypto';
import type { Definition, Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { ReplySpan } from './reply-math.js';

type Piece = string | ReplySpan;
const options = {extensions: [gfm({singleTilde:false})], mdastExtensions: [gfmFromMarkdown()]};
export const parseReplyMarkdown = (source:string) => fromMarkdown(source,options);

function originalPieces(source: string, spans: ReplySpan[]): Piece[] {
  const pieces: Piece[] = [];
  let from = 0;
  for (const span of spans) {
    pieces.push(source.slice(from,span.start),span);
    from = span.end;
  }
  pieces.push(source.slice(from));
  return pieces;
}

/** A single Markdown document lets emphasis, links and lists contain rendered formulas. */
export function qqMarkdownPieces(source: string, spans: ReplySpan[], desktopText: boolean, literals?:Set<string>): Piece[] {
  const original = originalPieces(source,spans);
  if (desktopText) {
    // The DOM extractor fences inline code containing TeX so the math scanner skips it.
    // Remove just those padded fences; all other DOM prose is already display text.
    return original.map(piece => typeof piece === 'string' ? piece.replace(/(?<!`)(`+) ([^\n]*?) \1(?!`)/g,
      (raw, _fence, body:string) => {
        if (!/[$\s]|\\[([]|\\begin\{/.test(body)) return raw;
        literals?.add(body);
        return body;
      }).replace(/\r\n/g,'\n').replace(/\n(?:[ \t]*\n){2,}/g,'\n\n') : piece);
  }
  if (!source.trim() || (!spans.length && !/[\\`*_#~[<>&|!:\n-]|^\s*\d+[.)]\s/.test(source))) return original;
  const prefix = '\uE000' + randomUUID() + ':';
  const marker = (index: number) => prefix + index + '\uE001';
  const blockAt = new Map<number,number>();
  let masked = '', index = 0;
  for (const piece of original) {
    if (typeof piece === 'string') { masked += piece; continue; }
    if ('code' in piece || ('table' in piece && source[piece.start] !== '<')) {
      blockAt.set(masked.length,index);
      masked += source.slice(piece.start,piece.end);
    } else masked += marker(index);
    index++;
  }
  try {
    const tree = parseReplyMarkdown(masked);
    const definitions = new Map<string,Definition>();
    function collect(node: Nodes) {
      if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier,node);
      if ('children' in node) node.children.forEach(collect);
    }
    collect(tree);
    function blocks(nodes: Nodes[]): string {
      let result = '', previousEnd: number | undefined;
      for (const node of nodes) {
        const value = render(node);
        if (!value) continue;
        const start = node.position!.start.offset!;
        if (previousEnd !== undefined) {
          const gap = masked.slice(previousEnd,start).match(/\r\n?|\n/g);
          result += gap?.length&&gap.length>1?'\n\n':'\n';
        }
        result += value;
        previousEnd = node.position!.end.offset!;
      }
      return result;
    }
    function link(label: string, url: string) {
      if (!label || label === url || 'mailto:' + label === url) return label || url;
      return url ? label + '（' + url + '）' : label;
    }
    function render(node: Nodes): string {
      switch (node.type) {
        case 'root': case 'listItem': return blocks(node.children);
        case 'footnoteDefinition': return '[' + (node.label ?? node.identifier) + '] ' + blocks(node.children);
        case 'inlineCode': literals?.add(node.value); return node.value;
        case 'text': case 'html': return node.value;
        case 'break': return '\n';
        case 'thematicBreak': return '────';
        case 'code': case 'table': {
          const id = blockAt.get(node.position!.start.offset!);
          if (id !== undefined) return marker(id);
          return node.type === 'code' ? node.value : node.children.map(render).join('\n');
        }
        case 'definition': return '';
        case 'delete': return node.children.map(render).join('') + '（已划去）';
        case 'list': return node.children.map((item,i) => {
          const check = item.checked == null ? '' : item.checked ? '☑ ' : '☐ ';
          const body = render(item).replace(/\n(?=[^\n])/g,'\n  ');
          const task = !!check || /^[☐☑◩](?:\s|$)/.test(body);
          const bullet = node.ordered ? String((node.start ?? 1)+i) + '. ' : task ? '' : '• ';
          return bullet + check + body;
        }).join(node.spread ? '\n\n' : '\n');
        case 'blockquote': return blocks(node.children).replace(/^/gm,'│ ');
        case 'link': return link(node.children.map(render).join(''),node.url);
        case 'image': return link(node.alt || '',node.url);
        case 'linkReference': return link(node.children.map(render).join(''),definitions.get(node.identifier)?.url || '');
        case 'imageReference': return link(node.alt || '',definitions.get(node.identifier)?.url || '');
        case 'footnoteReference': return '[' + (node.label ?? node.identifier) + ']';
        case 'tableRow': return node.children.map(render).join(' ｜ ');
        default: return 'children' in node ? node.children.map(render).join('') : '';
      }
    }
    const plain = render(tree);
    if (!plain.trim()) return original;
    const pieces: Piece[] = [];
    let from = 0;
    for (const [i,span] of spans.entries()) {
      const token = marker(i), at = plain.indexOf(prefix,from);
      if (at < 0 || !plain.startsWith(token,at)) return original;
      pieces.push(plain.slice(from,at),span);
      from = at + token.length;
    }
    if (plain.indexOf(prefix,from) !== -1) return original;
    pieces.push(plain.slice(from));
    return pieces;
  } catch {
    return original;
  }
}
