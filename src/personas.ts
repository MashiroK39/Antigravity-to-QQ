export const MAX_PERSONA_PROFILES = 100;
export class PersonaError extends Error {}

export function normalizePersona(value: unknown): string {
  if (typeof value !== 'string' || value.length > 20_000) throw new Error('人设应为不超过 20,000 字符的文本');
  return value.trim();
}

export function personaId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value))
    throw new PersonaError('人设 ID 格式无效');
  return value;
}

export function personaFields(name: unknown, content: unknown): { name: string; content: string } {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw new PersonaError('人设名称须为 1–60 字符，不能包含控制字符');
  const text = normalizePersona(content);
  if (!text) throw new PersonaError('人设内容不能为空');
  return { name: name.trim(), content: text };
}
