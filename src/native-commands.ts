export type NativeCommand = 'compact' | 'schedule';

/** Match only the two desktop commands exposed through QQ. */
export function nativeCommand(text: string): NativeCommand | undefined {
  const command = text.trim();
  if (command === '/compact') return 'compact';
  if (/^\/schedule\s+\S[\s\S]*$/.test(command)) return 'schedule';
  return undefined;
}
