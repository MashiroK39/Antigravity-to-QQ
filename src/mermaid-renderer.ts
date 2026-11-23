import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import type mermaid from 'mermaid';
import { MermaidBrowserPool } from './mermaid-browser.js';

const origin = 'https://diagram.invalid';
const bundle = fileURLToPath(import.meta.resolve('mermaid/dist/mermaid.min.js'));
const documentHtml = '<!doctype html><meta charset="utf-8"><style>' +
  'body{margin:0;background:white}main{display:inline-block;padding:12px;background:white}main img{display:block}' +
  '</style><main></main><script src="/mermaid.js"></script>';

async function launchRenderer(): Promise<Browser> {
  const channels = process.platform === 'win32' ? ['msedge','chrome',undefined] : [undefined,'chrome','msedge'];
  for (const channel of channels) {
    try { return await chromium.launch({channel,headless:true,chromiumSandbox:true,timeout:8000}); }
    catch { /* Try the next installed browser. All profiles are temporary. */ }
  }
  throw new Error('Mermaid renderer needs an installed Edge, Chrome or Playwright Chromium');
}

const renderer = new MermaidBrowserPool(launchRenderer);
export function closeMermaidRenderer(): Promise<void> { return renderer.close(); }

export async function renderMermaid(source:string, maxPages:number, maxBytes:number):Promise<Buffer[]> {
  if (maxPages < 1 || maxBytes < 1 || !source.trim() || source.length > 30_000) throw new Error('Mermaid image limit reached');
  return renderer.run(async context => {
    // These are the only two resources available to the renderer. Diagram text
    // is passed as a value, separate from the page and its trusted script.
    await context.route('**/*',async route=>{
      const url = route.request().url();
      if (url === origin+'/') return route.fulfill({contentType:'text/html',body:documentHtml,headers:{
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'",
      }});
      if (url === origin+'/mermaid.js') return route.fulfill({contentType:'application/javascript',path:bundle});
      await route.abort();
    });
    const page = await context.newPage();
    await page.goto(origin+'/',{timeout:10_000});
    const size = await page.evaluate(async text=>{
      const api = (window as Window & {mermaid?:typeof mermaid}).mermaid;
      if (!api) throw new Error('Missing local Mermaid library');
      api.initialize({
        startOnLoad:false,securityLevel:'strict',suppressErrorRendering:true,theme:'default',
        fontFamily:'Microsoft YaHei, Segoe UI, sans-serif',maxEdges:500,maxTextSize:30_000,
      });
      const {svg} = await api.render('qqDiagram',text);
      const root = new DOMParser().parseFromString(svg,'image/svg+xml').documentElement;
      if (!(root instanceof SVGSVGElement)) throw new Error('Invalid Mermaid SVG');
      for (const image of root.querySelectorAll('image,img')) {
        const href = image.getAttribute('href') || image.getAttribute('xlink:href') || image.getAttribute('src');
        if (href && !href.startsWith('#') && !href.startsWith('data:image/')) throw new Error('Diagram needs an external image');
      }
      const {width,height} = root.viewBox.baseVal;
      if (![width,height].every(v=>Number.isFinite(v) && v>0)) throw new Error('Invalid diagram dimensions');
      const scale = Math.min(1,1536/width,2048/height);
      if (scale<0.5) throw new Error('Diagram too large to read');
      const w = Math.ceil(width*scale), h = Math.ceil(height*scale);
      root.setAttribute('width',String(w));
      root.setAttribute('height',String(h));
      root.style.maxWidth = 'none';
      const img = new Image(w,h);
      img.src = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)],{type:'image/svg+xml'}));
      document.querySelector('main')!.replaceChildren(img);
      await img.decode();
      return {width:w+24,height:h+24};
    },source);
    await page.setViewportSize(size);
    const png = await page.locator('main').screenshot({type:'png',timeout:5000});
    if (png.length > maxBytes) throw new Error('Mermaid image size limit reached');
    return [png];
  });
}
