import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const modules=[
  'app','core/api','core/dom','core/notice','i18n/index','i18n/messages',
  'features/access','features/backup','features/desktop','features/generation',
  'features/groups','features/history','features/media','features/navigation',
  'features/notifications','features/personas','features/qq','features/sessions',
];

/** A fixed asset allowlist; load one coherent UI version for the lifetime of the server. */
export function loadDashboardAssets(root=resolve('public')) {
  const files=[
    ['/', 'index.html','text/html; charset=utf-8'],
    ['/css/dashboard.css','css/dashboard.css','text/css; charset=utf-8'],
    ...modules.map(name=>['/js/'+name+'.js','js/'+name+'.js','text/javascript; charset=utf-8']),
  ];
  return new Map(files.map(([path,file,contentType])=>[path,{contentType,bytes:readFileSync(resolve(root,file))}]));
}
