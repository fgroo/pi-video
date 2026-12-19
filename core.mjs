import {referenceForTool, cleanToolMessage, cleanVideoMarkers} from './attachments.mjs';
import {videoBlock} from './capabilities.mjs';
import {findFfmpeg} from './ffmpeg.mjs';
import {readFile,stat,mkdir,rename,rm} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
// Animated images ride the video path too: they carry motion, and the builtin
// image decoder would flatten them to a single frame.
export const isVideo=p=>/\.(mp4|mov|m4v|webm|mkv|avi|gif|apng)$/i.test(p);
// GIF/APNG carry alpha, which yuv420p has no room for; irregular GIF delays need
// a fixed output rate or the engine samples the timeline badly.
const ANIMATED_IMAGE=/\.(gif|apng)$/i;
export const hash=b=>createHash('sha256').update(b).digest('hex');
// Stream-hash without loading the whole file into RAM: video sources can be many GiB,
// and the oversize path is exactly where the biggest files land.
async function hashFile(path,signal){
 const h=createHash('sha256');
 await new Promise((res,rej)=>{const rs=createReadStream(path,{signal});rs.on('data',c=>h.update(c));rs.on('error',rej);rs.on('end',res);});
 return h.digest('hex');
}
export const filePath=(p,cwd)=>resolve(cwd,p==='~'?homedir():p.startsWith('~/')?join(homedir(),p.slice(2)):p);
export const MAX_SOURCE_BYTES = 256 * 1024 * 1024;
// Oversized sources are auto-compressed so every video file type works;
// 720p/crf28 usually lands far under the limit while staying watchable.
export const OVERSIZE_SCALE = 720;
export async function makeRef(path,signal){
 signal?.throwIfAborted();
 const s=await stat(path);
 if(!s.isFile())throw Error('Video must be a regular file.');
 if(s.size>MAX_SOURCE_BYTES){
  // Auto-batch: compress instead of rejecting. Cache under the source hash.
  const cache=join(tmpdir(),'pi-video-v1');await mkdir(cache,{recursive:true});
  const sha=await hashFile(path,signal);
  const target=join(cache,sha+'-auto.mp4');
  try{const ts=await stat(target);return {version:1,path:target,size:ts.size,sha256:await hashFile(target),auto:true};}catch{}
  const ffmpeg=await findFfmpeg();
  const pending=join(cache,randomUUID()+'.mp4');
  try{
   const args=['-nostdin','-v','error','-y','-i',path,'-map','0:v:0','-an','-vf',`scale=${OVERSIZE_SCALE}:-2:force_divisible_by=2,setsar=1`,'-c:v','libx264','-preset','veryfast','-crf','28','-pix_fmt','yuv420p','-movflags','+faststart',pending];
   await exec(ffmpeg,args,{signal,maxBuffer:1024*1024});
   const out=await stat(pending);
   if(out.size>MAX_SOURCE_BYTES){await rm(pending,{force:true});throw Error(`Video still over ${MAX_SOURCE_BYTES>>20} MiB after compression (${out.size} bytes).`);}
   await rename(pending,target);
   const ts=await stat(target);
   return {version:1,path:target,size:ts.size,sha256:await hashFile(target),auto:true};
  }finally{await rm(pending,{force:true});}
 }
 return {version:1,path,size:s.size,sha256:await hashFile(path,signal)};
}
export async function hydrate(ref,signal){
 const s=await stat(ref.path);
 if(s.size!==ref.size)throw Error('Video changed since read; read it again.');
 const b=await readFile(ref.path,{signal});
 if(hash(b)!==ref.sha256)throw Error('Video changed since read; read it again.');
 return b;
}
export async function prepare(ref,signal){
 await hydrate(ref,signal);
 const cache=join(tmpdir(),'pi-video-v1');await mkdir(cache,{recursive:true});
 const raw=Number.parseInt(process.env.PI_VIDEO_MAX_EDGE??'',10);
 const edge=Number.isFinite(raw)&&raw>0?raw:640;
 const animated=ANIMATED_IMAGE.test(ref.path);
 const scale=`scale=${edge}:${edge}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
 // Drop alpha onto black for h264. The edge box fits the source within the edge
 // preserving aspect; sources smaller than the box are enlarged into it (matches
 // upstream stock scale behavior — the edge is a ceiling on the long edge, not a floor).
 const vf=animated?`${scale},format=yuv420p,setsar=1`:`${scale},setsar=1`;
 const target=join(cache,ref.sha256+'-'+edge+(animated?'-a':'')+'.mp4');
 try{await stat(target);return target;}catch{}
 const pending=join(cache,randomUUID()+'.mp4');
 try{
  const args=['-nostdin','-v','error','-y','-i',ref.path,'-map','0:v:0','-an','-vf',vf];
  if(animated)args.push('-r','20');
  args.push('-c:v','libx264','-preset','veryfast','-crf','20','-pix_fmt','yuv420p','-map_metadata','-1','-metadata:s:v:0','rotate=0','-movflags','+faststart',pending);
  await exec(await findFfmpeg(),args,{signal,maxBuffer:1024*1024});
  await hydrate(ref,signal);
  await rename(pending,target);return target;
 }finally{await rm(pending,{force:true});}
}
export async function rewrite(payload,refs,load,format='input_video'){
 if(!Array.isArray(payload?.messages))return cleanVideoMarkers(payload);
 const messages=[];
 for(let i=0;i<payload.messages.length;i++){
  const m=payload.messages[i];messages.push(cleanToolMessage(m));
  if(m.role!=='tool')continue;
  const group=[m];
  while(payload.messages[i+1]?.role==='tool'){group.push(payload.messages[++i]);messages.push(cleanToolMessage(group.at(-1)));}
  const content=[];const seen=new Set();
  for(const t of group){
   const ref=referenceForTool(t,refs);if(!ref || seen.has(ref.sha256))continue;
   seen.add(ref.sha256);
   content.push({type:'text',text:`Video read from ${ref.path}. Visual content only; audio is not supplied.`});
   content.push(videoBlock(await load(ref),format));
  }
  if(content.length)messages.push({role:'user',content});
 }
 return cleanVideoMarkers({...payload,messages});
}
