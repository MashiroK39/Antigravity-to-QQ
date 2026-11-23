import { inspectDesktopDom } from './desktop-dom.js';
import type { DesktopProject } from './types.js';

/** The App's project card exposes its ID, label, and exact new-chat URL. */
function inspectProjects(): DesktopProject[] {
  const shell = document.body.classList.contains('theme-standalone') && document.querySelector('.agy-shell');
  if (!shell) throw new Error('未找到受支持的 Antigravity 项目侧栏。');
  const projects = new Map<string,DesktopProject>();
  for (const header of shell.querySelectorAll('[data-testid="project-header"][data-project-label]')) {
    const section = header.closest('[data-sidebar-section-drop-id]');
    const id = section?.getAttribute('data-sidebar-section-drop-id');
    const name = header.getAttribute('data-project-label')?.trim();
    if (!id || !name || id === 'outside-of-project' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)) continue;
    const links = [...section!.querySelectorAll('a[aria-label="New Conversation in Project"][href]')].filter(link=>{
      const url = new URL(link.getAttribute('href')!,location.href);
      return url.origin === location.origin && url.pathname === '/' && url.searchParams.get('project') === id;
    });
    if (links.length !== 1) continue;
    if (projects.has(id)) throw new Error('项目侧栏存在重复项目标识，请核对桌面。');
    projects.set(id,{id,name});
  }
  return [...projects.values()];
}

export const projectsExpression = () => `(() => { const __name = value => value; return (${inspectProjects.toString()})(); })()`;

export function activeProjectExpression(): string {
  return `(() => {
    const __name = value => value;
    const id = new URLSearchParams(location.search).get('project');
    if (!id || id === 'outside-of-project') return null;
    return (${inspectProjects.toString()})().find(p=>p.id===id) ?? null;
  })()`;
}

/** Validate the selected project's route and composer again immediately before input. */
export function verifyProjectExpression(key: string, expected: DesktopProject | null): string {
  return `(() => {
    const __name = value => value;
    const state = (${inspectDesktopDom.toString()})(true);
    if (!state.supported || state.conversationKey !== ${JSON.stringify(key)}) return false;
    const expected = ${JSON.stringify(expected)};
    const id = new URLSearchParams(location.search).get('project');
    if (!expected) return !id || id === 'outside-of-project';
    return id === expected.id && (${inspectProjects.toString()})().some(p=>p.id===expected.id);
  })()`;
}
