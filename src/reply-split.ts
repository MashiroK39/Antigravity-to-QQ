export const DEFAULT_REPLY_TEXT_LIMIT = 3000;

/** The first part can share a QQ message with earlier text or images. An empty
 * first part means the next intact unit belongs in a fresh message. */
export function splitReplyText(text:string, limit = DEFAULT_REPLY_TEXT_LIMIT, firstRoom = limit, literals:ReadonlySet<string> = new Set()): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid reply length');
  const chars = Array.from(text);
  if (chars.length <= firstRoom) return [text];
  const offsets = [0];
  for (const char of chars) offsets.push(offsets[offsets.length-1] + char.length);
  const points = new Map(offsets.map((offset,i)=>[offset,i]));
  const protectedEdges = new Int32Array(chars.length+1);
  function protect(start:number,end:number) {
    const a = points.get(start), b = points.get(end);
    if (a === undefined || b === undefined || b-a > limit || b-a < 2) return;
    protectedEdges[a+1]++;
    protectedEdges[b]--;
  }
  for (const match of text.matchAll(/(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"`（）【】「」《》，。！？；、]+/gi)) {
    let url = match[0].replace(/[.,;!]+$/,'');
    let balance = 0;
    for (const char of url) balance += char==='(' ? 1 : char===')' ? -1 : 0;
    while (balance<0 && url.endsWith(')')) { url = url.slice(0,-1); balance++; }
    protect(match.index,match.index+url.length);
  }
  for (const value of literals) {
    if (!value || value.length > limit*2) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value,at+value.length)) protect(at,at+value.length);
  }
  // A command on its own line can contain arbitrary executables, quotes and spaces.
  if (text.includes('\n')) {
    for (const match of text.matchAll(/[^\r\n]+/g)) protect(match.index,match.index+match[0].length);
  }
  // Handle bare commands after an explicit cue as well as Markdown inline code.
  for (const match of text.matchAll(/(?:^|(?:运行|执行|键入|命令)[ \t]*[：:]?[ \t]*)([./\\\w-]+[ \t]+[^\r\n。！？；，]+)/g)) {
    protect(match.index+match[0].length-match[1].length,match.index+match[0].trimEnd().length);
  }
  if (/[\p{Mark}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d]/u.test(text)) {
    for (const g of new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text))
      protect(g.index,g.index+g.segment.length);
  }
  let active = 0;
  for (let i=0;i<protectedEdges.length;i++) {
    active += protectedEdges[i];
    protectedEdges[i] = active;
  }
  const pieces:string[] = [];
  let start = 0, room = firstRoom;
  while (chars.length-start > room) {
    const hard = start+room;
    let cut = start, best = -1;
    for (let i=hard;i>start;i--) {
      if (protectedEdges[i] || (chars[i-1] === '\r' && chars[i] === '\n')) continue;
      const prev = chars[i-1];
      let rank = 0;
      if (prev === '\n') rank = chars[i-2] === '\n' || (chars[i-2] === '\r' && chars[i-3] === '\n') ? 5 : 4;
      else if (/[。！？!?；;]/u.test(prev) || (prev === '.' && /\s/u.test(chars[i]))) rank = 3;
      else if (/\s/u.test(prev)) rank = 2;
      else if (/[，、,:：]/u.test(prev)) rank = 1;
      if (rank > best) { cut = i; best = rank; }
      if (rank === 5) break;
    }
    // Overlapping protected units or an indivisible character sequence longer
    // than the entire budget must still make progress without discarding text.
    if (cut === start && room === limit) cut = hard;
    pieces.push(text.slice(offsets[start],offsets[cut]));
    start = cut;
    room = limit;
  }
  pieces.push(text.slice(offsets[start]));
  return pieces;
}
