import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isVideo,makeRef,hydrate,rewrite,hash,loadPreparedBytes} from '../core.mjs';
import {prepareVideoContext} from '../attachments.mjs';
test('video detection',()=>{ assert.ok(isVideo('clip.MP4')); assert.ok(!isVideo('image.png')); });
// Ported 2026-12-21 to the running build's contract (PATCHES.md, section A): hydrate() verifies the size and the
// streamed sha256 and returns the digest - the bytes come from loadPreparedBytes(). The 0.2.0 line returned the bytes.
test('changed and missing files fail closed',async()=>{
 const d=await mkdtemp(join(tmpdir(),'pi-video-test-'));const p=join(d,'clip.mp4');
 try{
  await writeFile(p,'abc');const ref=await makeRef(p);
  assert.equal(ref.size,3);
  assert.equal(await hydrate(ref),ref.sha256);                          // the digest, after size and hash were verified
  assert.equal(ref.sha256,'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');   // sha256('abc')
  await writeFile(p,'xyz');
  await assert.rejects(hydrate(ref),/changed/);                         // same size, other content: only the hash catches this
  await writeFile(p,'abcd');
  await assert.rejects(hydrate(ref),/changed/);                         // other size
  await writeFile(p,'abc');
  assert.equal(await hydrate(ref),ref.sha256);                          // restored: accepted again
  await rm(p);
  await assert.rejects(hydrate(ref));                                   // missing
 }finally{await rm(d,{recursive:true,force:true});}
});
// Ported 2026-12-21: this build's default wire format is video_url (the Strata serve); input_video (llama.cpp) stays
// available by passing the format, which is what index.ts does with the discovered capability. Both are asserted, and
// the video content is merged into the user turn that follows the tool group (no consecutive user messages).
test('native video follows whole tool-result group; payload not mutated',async()=>{
 const p={messages:[{role:'assistant',tool_calls:[{id:'a'},{id:'b'}]},{role:'tool',tool_call_id:'a',content:'video'},{role:'tool',tool_call_id:'b',content:'text'},{role:'user',content:'continue'}]};
 const ref={version:1,path:'/clip.mp4',sha256:'abc'};
 const marked=prepareVideoContext([{role:'toolResult',toolCallId:'original',toolName:'read',content:[],details:{piVideo:ref}}]);
 p.messages[1].content+='\n'+marked.messages[0].content[0].text;
 const before=structuredClone(p);
 for (const [format, expectedType, expectedData] of [
  [undefined,      'video_url',   'data:video/mp4;base64,dmlkZW8='],   // the default
  ['video_url',    'video_url',   'data:video/mp4;base64,dmlkZW8='],
  ['input_video',  'input_video', 'dmlkZW8='],
 ]){
  const result=await rewrite(p,marked.refs,async()=>Buffer.from('video'),format);
  assert.equal(result.messages.length,4);
  assert.equal(result.messages[0].role,'assistant');
  assert.equal(result.messages[1].role,'tool');assert.equal(result.messages[2].role,'tool');
  const content=result.messages[3].content;
  assert.equal(result.messages[3].role,'user');
  assert.equal(content[0].type,'text');                                 // the description precedes the video
  assert.equal(content[1].type,expectedType);
  assert.equal(format==='input_video'?content[1].input_video.data:content[1].video_url.url,expectedData);
  assert.deepEqual(content[2],{type:'text',text:'continue'});           // the user's own turn follows the video
  assert.deepEqual(p,before);
 }
const withoutRefs=await rewrite(p,new Map(),()=>assert.fail());
assert.equal(withoutRefs.messages.length,p.messages.length);
assert.ok(!JSON.stringify(withoutRefs).includes('[pi-video-ref:'));
});
// Added 2026-12-21 with the fix in loadPreparedBytes(): a prepared file that is still valid must not be sent when the
// source changed or vanished after the read - the source is validated on every path, the fast one included.
test('prepared bytes are refused when the source changed or vanished',async()=>{
 const d=await mkdtemp(join(tmpdir(),'pi-video-test-'));const p=join(d,'clip.mp4');const prepared=join(d,'prepared.mp4');
 const previous=process.env.PI_VIDEO_CACHE_DIR;process.env.PI_VIDEO_CACHE_DIR=join(d,'cache');
 try{
  await writeFile(p,'abc');const ref=await makeRef(p);const bytes=Buffer.from('prepared bytes');
  await writeFile(prepared,bytes);ref.preparedPath=prepared;ref.preparedSha256=hash(bytes);
  assert.equal((await loadPreparedBytes(ref)).toString(),bytes.toString());   // unchanged source: the prepared bytes
  await writeFile(p,'abd');                                                  // same size, other content
  await assert.rejects(loadPreparedBytes(ref),/changed/);
  await writeFile(p,'abcd');                                                 // other size
  await assert.rejects(loadPreparedBytes(ref),/changed/);
  await rm(p);
  await assert.rejects(loadPreparedBytes(ref));                              // missing
 }finally{if(previous===undefined)delete process.env.PI_VIDEO_CACHE_DIR;else process.env.PI_VIDEO_CACHE_DIR=previous;await rm(d,{recursive:true,force:true});}
});
// Added 2026-12-21 with the fix in rewrite(): a video's rank follows its most recent read. Five distinct videos,
// then the first one read again in a later turn: the re-read is the newest, so it is attached (and, as before, so is
// its earlier occurrence), while the oldest video is what falls off. Before the fix the re-read kept its first rank
// and was omitted every time, although the text told the model to read again.
test('a video read again is the newest again',async()=>{
 const previous=process.env.PI_VIDEO_MAX_ATTACHED;delete process.env.PI_VIDEO_MAX_ATTACHED;
 const key=c=>c.repeat(64), mk=c=>({version:1,path:`/clips/${c}.mp4`,size:4,sha256:hash(Buffer.from(c.repeat(4)))});
 const refs=new Map(['a','b','c','d','e'].map(c=>[key(c),mk(c)]));
 const tool=c=>({role:'tool',tool_call_id:'c_'+c,content:`Read video.\n[pi-video-ref:${key(c)}]`});
 const call=c=>({id:'c_'+c,type:'function',function:{name:'read',arguments:'{}'}});
 const p={messages:[{role:'user',content:'go'},{role:'assistant',content:null,tool_calls:['a','b','c','d','e'].map(call)},...['a','b','c','d','e'].map(tool),{role:'user',content:'read a again'},{role:'assistant',content:null,tool_calls:[call('a')]},tool('a')]};
 const before=structuredClone(p);
 const load=async ref=>Buffer.from(ref.path.slice(7,8).repeat(4));
 const s=JSON.stringify(await rewrite(p,refs,load,'video_url'));
 assert.equal((s.match(/data:video\/mp4;base64/g)||[]).length,5);                 // c, d, e and a at both of its reads
 assert.equal((s.match(/YWFhYQ==/g)||[]).length,2);                                 // a, at each of its two reads
 assert.ok(s.includes('/clips/b.mp4 omitted to stay within the 4-video'));          // the oldest is what drops
 assert.ok(!s.includes('/clips/a.mp4 omitted'));                                    // the re-read is not omitted
 assert.deepEqual(p,before);
 process.env.PI_VIDEO_MAX_ATTACHED='0';                                             // 0 = unlimited
 const all=JSON.stringify(await rewrite(p,refs,load,'video_url'));
 assert.equal((all.match(/data:video\/mp4;base64/g)||[]).length,6);
 assert.equal((all.match(/omitted/g)||[]).length,0);
 if(previous===undefined)delete process.env.PI_VIDEO_MAX_ATTACHED;else process.env.PI_VIDEO_MAX_ATTACHED=previous;
});
