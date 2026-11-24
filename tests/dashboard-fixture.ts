import {readFileSync} from 'node:fs';
import {posix,resolve} from 'node:path';
import ts from 'typescript';

/** JSDOM has no native module loader. Compile the actual module graph, never a copy of the application. */
export function dashboardHtml():string {
  const html=readFileSync(process.env.AGY_QQ_DASHBOARD_HTML||'public/index.html','utf8');
  const modules=new Map<string,string>();
  function collect(id:string):void {
    if(modules.has(id))return;
    if(!/^\/js\/[a-z0-9/-]+\.js$/.test(id)||id.includes('..'))throw Error('Unexpected dashboard module: '+id);
    const source=readFileSync(resolve('public',id.slice(1)),'utf8');
    const parsed=ts.createSourceFile(id,source,ts.ScriptTarget.ES2023,true,ts.ScriptKind.JS);
    modules.set(id,'');
    for(const statement of parsed.statements)if(ts.isImportDeclaration(statement)){
      const specifier=(statement.moduleSpecifier as ts.StringLiteral).text;
      if(!specifier.startsWith('./')&&!specifier.startsWith('../'))throw Error('Dashboard modules must use local imports');
      collect(posix.normalize(posix.join(posix.dirname(id),specifier)));
    }
    modules.set(id,ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2023},fileName:id}).outputText);
  }
  collect('/js/app.js');
  const factories=[...modules].map(([id,source])=>JSON.stringify(id)+':function(module,exports,require){\n'+source+'\n}').join(',\n');
  const loader=`(()=>{const factories={${factories}},cache={};function load(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;factories[id](module,module.exports,specifier=>load(new URL(specifier,'http://dashboard'+id).pathname));return module.exports;}window.__dashboard=load('/js/app.js').dashboard;})();`;
  const css=readFileSync('public/css/dashboard.css','utf8');
  return html.replace('<link rel="stylesheet" href="/css/dashboard.css">',()=>'<style>'+css+'</style>')
    .replace(/<script type="module" src="\/js\/app.js">\s*<\/script>/,()=>'<script>'+loader.replace(/<\/script/gi,'<\\/script')+'</script>');
}
