import { parseFragment, type DefaultTreeAdapterTypes as Html } from 'parse5';
import type { Nodes } from 'mdast';
import { parseReplyMarkdown } from './qq-markdown.js';

const attr = (node:Html.Element,key:string) => node.attrs.find(a=>a.name===key)?.value;
const children = (node:Html.ParentNode) => node.childNodes.filter((c):c is Html.Element=>'tagName' in c);
export function htmlCheckboxMark(el:Html.Element):string {
  if (el.tagName==='input' && attr(el,'type')?.toLowerCase()==='checkbox') return attr(el,'checked')!==undefined?'☑':'☐';
  if (attr(el,'role')!=='checkbox') return '';
  switch (attr(el,'aria-checked')) {
    case 'true': return '☑';
    case 'false': return '☐';
    case 'mixed': return '◩';
    default: return '';
  }
}
const isList = (el:Html.Element) => el.tagName==='ol' || el.tagName==='ul';
export const privateReplyElement = (el:Html.Element) => ['script','style','template','dialog','footer'].includes(el.tagName) ||
  ['data-thinking','data-tool-call','data-tool-result','data-step-rows'].some(k=>attr(el,k)!==undefined) ||
  attr(el,'data-testid')==='turn-cards-container';

/** Let the regular QQ Markdown formatter lay out the contents of public HTML
 * disclosures and task lists. Positions refer to the supplied reply, so code
 * examples and unrelated markup can be copied verbatim. */
export function expandReplyDisclosures(source:string):string {
  if (!/<details\b|<[^<>]*\bcheckbox\b/i.test(source)) return source;
  const tags:string[] = [];
  const cells:{start:number;end:number}[] = [];
  let from = 0;
  const mask = (s:string) => s.replace(/</g,' ');
  function htmlOnly(node:Nodes) {
    if (node.type==='tableCell') cells.push({start:node.position!.start.offset!,end:node.position!.end.offset!});
    if (node.type==='html') {
      const start = node.position!.start.offset!, end = node.position!.end.offset!;
      tags.push(mask(source.slice(from,start)),source.slice(start,end));
      from = end;
    } else if ('children' in node) node.children.forEach(htmlOnly);
  }
  htmlOnly(parseReplyMarkdown(source));
  if (!tags.length) return source;
  tags.push(mask(source.slice(from)));
  let html = tags.join('');
  // An HTML block can contain Markdown fences before its first blank line.
  // Protect those literal ranges even when CommonMark grouped them with the tags.
  if (/[`~]/.test(html)) {
    const chunks:string[] = [];
    let offset = 0;
    function protect(node:Nodes) {
      const start = node.position!.start.offset!, end = node.position!.end.offset!;
      if (node.type==='inlineCode' || (node.type==='code' && /^\s*(?:`{3,}|~{3,})/.test(source.slice(start,end)))) {
        chunks.push(html.slice(offset,start),mask(html.slice(start,end)));
        offset=end;
      } else if ('children' in node) node.children.forEach(protect);
    }
    protect(parseReplyMarkdown(mask(html)));
    html = chunks.join('')+html.slice(offset);
  }
  const fragment = parseFragment(html,{sourceCodeLocationInfo:true});
  const raw = (n:Html.ChildNode) => n.sourceCodeLocation ? source.slice(n.sourceCodeLocation.startOffset,n.sourceCodeLocation.endOffset) : '';
  const literal = (n:Html.ChildNode):string => 'value' in n ? n.value : 'childNodes' in n ? n.childNodes.map(literal).join('') : '';
  const containsBoxes = new Set<Html.Element>();
  function markLists(parent:Html.ParentNode):boolean {
    let found=false;
    for (const el of children(parent)) {
      if (['pre','code','table'].includes(el.tagName) || privateReplyElement(el)) continue;
      const hasBox = !!htmlCheckboxMark(el) || markLists(el);
      if (hasBox && isList(el)) containsBoxes.add(el);
      found ||= hasBox;
    }
    return found;
  }
  markLists(fragment);

  function render(n:Html.ChildNode):string {
    if ('value' in n) return raw(n);
    if (!('tagName' in n) || privateReplyElement(n)) return '';
    if (n.tagName==='table') return '\n\n'+raw(n)+'\n\n';
    if (n.tagName==='code' || n.tagName==='pre') {
      const value = literal(n);
      const block = n.tagName==='pre';
      let length = block ? 3 : 1;
      for (const match of value.matchAll(/`+/g)) length=Math.max(length,match[0].length+1);
      const fence = '`'.repeat(length);
      if (!block) return fence+' '+value+' '+fence;
      const lang = attr(children(n).find(c=>c.tagName==='code') ?? n,'class')?.match(/\blanguage-([\w.+#-]+)/)?.[1] ?? '';
      return '\n\n'+fence+lang+'\n'+value.replace(/\n$/,'')+'\n'+fence+'\n\n';
    }
    if (n.tagName==='details') {
      const title = children(n).find(c=>c.tagName==='summary');
      const label = title?.childNodes.map(render).join('').trim() || '详细说明';
      const body = n.childNodes.filter(c=>c!==title).map(render).join('')
        .replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g,'');
      return '\n\n【'+label+'】'+(body?'\n\n'+body:'')+'\n\n';
    }
    if (isList(n)) {
      let number = Number(attr(n,'start') || 1);
      const items = children(n).filter(c=>c.tagName==='li').map(li=>{
        if (attr(li,'value') !== undefined) number=Number(attr(li,'value'));
        const prefix = n.tagName==='ol' ? (number++)+'. ' : '- ';
        const body = li.childNodes.map(render).join('').trim();
        return prefix+body.replace(/\n(?=[^\n])/g,'\n'+' '.repeat(prefix.length));
      });
      return '\n'+items.join('\n')+'\n';
    }
    const mark = htmlCheckboxMark(n);
    if (mark) {
      let label = n.childNodes.filter(c=>!('tagName' in c && (c.tagName==='svg' || attr(c,'aria-hidden')==='true'))).map(render).join('').trim();
      if (!label && n.parentNode && !n.parentNode.childNodes.map(literal).join('').trim()) label=attr(n,'aria-label') || '';
      const next = source[n.sourceCodeLocation?.endOffset ?? source.length];
      return mark+(label?' '+label:next && !/\s/.test(next)?' ':'');
    }
    if (n.tagName==='button') return '';
    if (n.tagName==='img') {
      const label = attr(n,'alt') || '', url = attr(n,'src') || '';
      return label && url ? label+'（'+url+'）' : label || url;
    }
    const body = n.childNodes.map(render).join('');
    if (n.tagName==='br') return '\n';
    if (n.tagName==='p' || n.tagName==='div') return '\n'+body.trim()+'\n';
    if (n.tagName==='a' && attr(n,'href')) return body+'（'+attr(n,'href')+'）';
    return body;
  }
  let result = '', end = 0, afterBlock = false;
  function append(value:string, block=false) {
    if (!value) return;
    if (result && (block || afterBlock)) {
      const before = result.endsWith('\n\n') || result.endsWith('\r\n\r\n') ? 2 : Number(result.endsWith('\n'));
      const after = /^(?:\r?\n){2}/.test(value) ? 2 : Number(/^\r?\n/.test(value));
      result += '\n'.repeat(Math.max(0,2-before-after));
    }
    result += value;
    afterBlock = block;
  }
  function replace(parent:Html.ParentNode) {
    for (const el of children(parent)) {
      if (['code','pre','table'].includes(el.tagName)) continue;
      const loc = el.sourceCodeLocation;
      const block = el.tagName==='details' || containsBoxes.has(el);
      if (loc && (block || htmlCheckboxMark(el) || privateReplyElement(el))) {
        append(source.slice(end,loc.startOffset));
        const value = render(el);
        const content = block ? value.replace(/^\n+|\n+$/g,'') : value;
        const inCell = cells.some(c=>c.start<=loc.startOffset && loc.endOffset<=c.end);
        append(inCell ? content.replace(/\r?\n+/g,'<br>') : content,block && !inCell);
        end = loc.endOffset;
      } else replace(el);
    }
  }
  replace(fragment);
  append(source.slice(end));
  return result;
}
