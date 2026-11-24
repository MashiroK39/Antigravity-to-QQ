/** Window-local DOM is independent, but application defaults can be shared across windows. */
export class SubmissionGate {
  private tails=new Map<string,Promise<void>>();
  async acquire(key:string,signal?:AbortSignal):Promise<()=>void>{
    signal?.throwIfAborted();
    const previous=this.tails.get(key)??Promise.resolve();let unlock!:()=>void;
    const current=new Promise<void>(done=>{unlock=done;});this.tails.set(key,current);
    let released=false;
    const release=()=>{if(released)return;released=true;unlock();if(this.tails.get(key)===current)this.tails.delete(key);};
    let abort!:()=>void;
    const cancelled=new Promise<never>((_done,reject)=>{abort=()=>reject(signal?.reason??new Error('Submission cancelled'));signal?.addEventListener('abort',abort,{once:true});});
    try{await Promise.race([previous,cancelled]);signal?.throwIfAborted();return release;}
    catch(error){void previous.then(release);throw error;}
    finally{signal?.removeEventListener('abort',abort);}
  }
}
