import type { DesktopProject } from './types.js';

export function projectNumber(command: string): number | undefined {
  const match = /^\/(?:project|proj)\s+([1-9][0-9]*)$/.exec(command.trim());
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) ? number : undefined;
}

export function validProject(project: DesktopProject): boolean {
  return !!project && typeof project.id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(project.id) &&
    project.id !== 'outside-of-project' && typeof project.name === 'string' && !!project.name.trim() && project.name.length <= 2000;
}
