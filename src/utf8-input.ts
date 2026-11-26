export class Utf8InputError extends Error {
  readonly reason:'size'|'encoding';
  constructor(reason:'size'|'encoding') {
    super(reason==='size'?'UTF-8 input exceeds the byte limit.':'Input is not valid UTF-8.');
    this.name='Utf8InputError';this.reason=reason;
  }
}

/** Keep byte boundaries out of text decoding; never replace malformed input silently. */
export async function readUtf8Input(source:AsyncIterable<Uint8Array|string>,maxBytes:number):Promise<string> {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0)throw new RangeError('Invalid UTF-8 byte limit');
  const chunks:Buffer[]=[];let length=0;
  for await(const chunk of source){
    length+=typeof chunk==='string'?Buffer.byteLength(chunk):chunk.byteLength;
    if(length>maxBytes)throw new Utf8InputError('size');
    chunks.push(Buffer.from(chunk));
  }
  const bytes=Buffer.concat(chunks,length);
  try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
  catch{throw new Utf8InputError('encoding');}
}
