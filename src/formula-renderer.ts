import { mathjax } from '@mathjax/src/js/mathjax.js';
import { TeX } from '@mathjax/src/js/input/tex.js';
import { SVG } from '@mathjax/src/js/output/svg.js';
import { liteAdaptor } from '@mathjax/src/js/adaptors/liteAdaptor.js';
import { RegisterHTMLHandler } from '@mathjax/src/js/handlers/html.js';
import { STATE } from '@mathjax/src/js/core/MathItem.js';
import type { MmlNode, AbstractMmlTokenNode } from '@mathjax/src/js/core/MmlTree/MmlNode.js';
import '@mathjax/src/js/input/tex/ams/AmsConfiguration.js';

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
mathjax.asyncLoad = (name: string) => {
  if (!/^@mathjax\/mathjax-newcm-font\/js\/svg\/dynamic\/[\w-]+\.js$/.test(name)) throw new Error('Unknown math font');
  return import(name);
};
const binary = /^[+−×·÷/=<>≈≠≤≥±∓]$/u;
const boundary = /^[+−=<>≈≠≤≥,]$/u;
const token = (node?: MmlNode) => node?.isToken ? (node as AbstractMmlTokenNode).getText() : '';
const superscripts = '⁰¹²³⁴⁵⁶⁷⁸⁹', subscripts = '₀₁₂₃₄₅₆₇₈₉';
const isRow = (node: MmlNode) => ['math', 'mrow', 'inferredMrow', 'mstyle'].includes(node.kind);
function unwrapped(node: MmlNode): MmlNode {
  while (isRow(node) && node.childNodes.length === 1) node = node.childNodes[0];
  return node;
}
function product(node: MmlNode): boolean {
  if (!isRow(node)) return false;
  let depth = 0;
  for (const child of node.childNodes) {
    const op = token(child);
    if (op === '(') depth++;
    else if (op === ')') { if (--depth < 0) return false; }
    else if (!depth && !['mi','mn','msup','msub'].includes(child.kind) && !['×','·'].includes(op)) return false;
  }
  return depth === 0;
}

/** Only flatten structures whose grouping and symbols can be represented faithfully. */
function linear(node: MmlNode): string | undefined {
  const children = node.childNodes;
  if (node.kind === 'mn' || node.kind === 'mi') return token(node);
  if (node.kind === 'mo') {
    const op = token(node);
    if (binary.test(op)) return ' ' + op + ' ';
    return /^[()[\],.!%]$/u.test(op) ? op : undefined;
  }
  if (node.kind === 'msup' || node.kind === 'msub') {
    const digits = token(children[1]);
    const base = linear(children[0]);
    if (!base || !/^\d+$/.test(digits) || !children[0].isToken) return;
    const table = node.kind === 'msup' ? superscripts : subscripts;
    return base + Array.from(digits, digit => table[Number(digit)]).join('');
  }
  if (node.kind === 'mfrac') {
    if (node.attributes.hasExplicit('linethickness')) return;
    const args = children.map((child, index) => {
      const value = linear(child)?.trim();
      const base = unwrapped(child);
      return value && (base.isToken || (index === 0 && product(base)) ? value : '(' + value + ')');
    });
    return args.every(Boolean) ? args.join(' ÷ ') : undefined;
  }
  if (!isRow(node)) return;
  let result = '';
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    let part = linear(child);
    if (part === undefined) return;
    if (unwrapped(child).kind === 'mfrac') {
      const neighbors = [children[i-1], children[i+1]].filter(Boolean);
      // In 2\frac{1}{3} the horizontal spacing can identify a mixed number.
      if (neighbors.some(n => n.kind === 'mn')) return;
      if (neighbors.some(n => !boundary.test(token(n)))) part = '(' + part + ')';
    }
    result += part;
  }
  return result.trim();
}

function formulaDocument(tex: string) {
  if (tex.length > 4096 || /\\(?:def|gdef|edef|newcommand|renewcommand|let|require|href|url|includegraphics|csname)\b/.test(tex))
    throw new Error('Unsupported formula');
  // A fresh TeX input per formula isolates tags, labels and definitions between replies.
  const input = new TeX({packages: ['base', 'ams'], maxBuffer: 4096, formatError: (_jax: unknown, error: Error) => { throw error; }});
  return mathjax.document('', {InputJax: input, OutputJax: new SVG({fontCache: 'none'})});
}

async function layoutSvg(doc: ReturnType<typeof formulaDocument>, tex: string, display: boolean) {
  const container = await doc.convertPromise(tex, {display, containerWidth: 1600});
  const [svg] = adaptor.tags(container, 'svg');
  if (!svg) throw new Error('Missing formula layout');
  const [x,y,w,h] = String(adaptor.getAttribute(svg, 'viewBox')).split(/\s+/).map(Number);
  if (![x,y,w,h].every(Number.isFinite) || w <= 0 || h <= 0) throw new Error('Invalid formula dimensions');
  return {svg,x,y,w,h};
}

/** Intrinsic inline size, in pixels, for placing typeset math inside a table cell. */
export async function tableFormula(tex: string, fontSize: number) {
  const {svg,w,h} = await layoutSvg(formulaDocument(tex),tex,false);
  const width = Math.ceil(w * fontSize / 1000), height = Math.ceil(h * fontSize / 1000);
  adaptor.setAttribute(svg,'width',width);
  adaptor.setAttribute(svg,'height',height);
  return {svg:adaptor.serializeXML(svg),width,height};
}

export async function formatFormula(tex: string, display: boolean, allowImage: boolean): Promise<string | Buffer> {
  const doc = formulaDocument(tex);
  const plainCommands = /^\\(?:[dt]?frac|times|cdot|div|approx|ne[q]?|le[q]?|ge[q]?|pm|mp|left|right|alpha|beta|gamma|delta|theta|lambda|mu|pi|sigma|phi|omega|[ ,:;!%])$/i;
  if ((tex.match(/\\(?:[a-z]+|.)/gi) ?? []).every(cmd => plainCommands.test(cmd))) {
    const root = doc.convert(tex, {display, end: STATE.COMPILED}) as MmlNode;
    const plain = linear(root)?.replace(/ +/g, ' ').trim();
    if (plain) return plain;
  }
  if (!allowImage) throw new Error('Formula image limit reached');
  const {svg,x,y,w,h} = await layoutSvg(doc,tex,display);
  const pad = 420, width = w + pad*2, height = h + pad*2;
  const scale = Math.min(0.046, 1800/width, 2400/height);
  if (scale < 0.014) throw new Error('Formula too large to read');
  adaptor.setAttribute(svg, 'viewBox', [x-pad,y-pad,width,height].join(' '));
  adaptor.setAttribute(svg, 'width', Math.ceil(width*scale));
  adaptor.setAttribute(svg, 'height', Math.ceil(height*scale));
  const { Resvg } = await import('@resvg/resvg-js');
  return new Resvg(adaptor.serializeXML(svg), {background: 'white', font: {defaultFontFamily: 'Microsoft YaHei'}}).render().asPng();
}
