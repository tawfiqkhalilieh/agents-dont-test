import { createServer } from 'node:http';
import { readFile,writeFile,mkdir,readdir,rename,realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { readRecording } from '../plugins/browser-replay/src/artifacts.js';
import { runSuite,withParameters } from '../plugins/browser-replay/src/suite.js';
import { parseRecording } from '../plugins/browser-replay/src/recording-schema.js';
import { assertionFields } from '../plugins/browser-replay/src/assertions.js';
import { preflight } from '../plugins/browser-replay/src/preflight.js';

const settings = z.object({
  name:z.string().trim().min(1).max(200),group:z.string().max(80),
  data:z.record(z.union([z.number(),z.string(),z.boolean()])),
  values:z.record(z.string()),
  checks:z.array(z.object({...assertionFields,after:z.number().int().nonnegative(),page:z.number().int().nonnegative()})).max(100)
});

function edited(recording,edit) {
  if (!edit) return recording;
  const events = recording.events.flatMap((e,index)=>{
    const event = e.type==='fill' && !e.env && Object.hasOwn(edit.values,index) ? {...e,value:edit.values[index]} : e;
    return [event,...edit.checks.filter(c=>c.after===index).map(({after,...check})=>({type:'assert',...check}))];
  });
  return parseRecording({...recording,events});
}

async function files(folder,base='') {
  const result = [];
  for (const entry of await readdir(path.join(folder,base),{withFileTypes:true})) {
    if (entry.name.startsWith('.')) continue;
    const id = path.join(base,entry.name);
    if (entry.isDirectory()) result.push(...await files(folder,id));
    if (entry.isFile() && id.endsWith('.json')) result.push(id);
  }
  return result;
}
async function history(runs) {
  const reports = [];
  for (const dir of await readdir(runs,{withFileTypes:true})) {
    if (!dir.isDirectory() || !/^[a-f0-9-]{36}$/.test(dir.name)) continue;
    try {reports.push(await readRecording(path.join(runs,dir.name,'report.json')));}
    catch { /* An active run may have no finished report yet. */ }
  }
  return reports.sort((a,b)=>b.finishedAt.localeCompare(a.finishedAt));
}

export async function dashboard({folder='recordings',state='.browser-replay'}={}) {
  const runs=path.resolve(state,'runs'), library=path.resolve(state,'library.json');
  for (const dir of [folder,runs]) await mkdir(dir,{recursive:true,mode:0o700});
  let entries = {}, busy = false;
  try {entries = await readRecording(library);} catch (error) {if (error.code!=='ENOENT') throw error;}
  async function list() {
    const items=[];
    for (const id of await files(folder)) {
      let recording;
      try {recording=parseRecording(await readRecording(path.join(folder,id)));}
      catch {continue;}
      const edit = entries[id] || {name:path.basename(id,'.json'),group:'',checks:[],values:{},data:{}};
      let readiness;
      try { readiness=preflight(withParameters(edited(recording,edit),edit.data)); }
      catch (error) {readiness={ready:false,errors:[error.message],warnings:[]};}
      items.push({id,recording,edit,readiness});
    }
    return items;
  }
  return createServer(async (req,res)=>{
    const host='127.0.0.1:'+req.socket.localPort;
    const send = (value,status=200,type='application/json')=>{
      res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"});
      res.end(type==='application/json'?JSON.stringify(value):value);
    };
    try {
      if (req.headers.host!==host || req.headers.origin && req.headers.origin!=='http://'+host) return send({},403);
      const url = req.url;
      if (req.method==='GET') {
        const asset = {'/':'index.html','/app.js':'app.js','/app.css':'app.css'}[url];
        if (asset) return send(await readFile(new URL('../dashboard/'+asset,import.meta.url)),200,
          url==='/'?'text/html; charset=utf-8':url.endsWith('js')?'text/javascript':'text/css');
        if (url==='/api/library') return send({items:await list(),reports:await history(runs),busy});
        if (/^\/runs\/[a-f0-9-]{36}\/\d+\/(actual.png|expected.png|failure.png|trace.zip)$/.test(url)) {
          const file=await realpath(path.join(state,url.slice(1)));
          if (!file.startsWith(await realpath(runs)+path.sep)) return send({},403);
          return send(await readFile(file),200,url.endsWith('.png')?'image/png':'application/zip');
        }
        return send({},404);
      }
      if (req.method!=='POST' || req.headers.origin!=='http://'+host || req.headers['content-type']!=='application/json') return send({},403);
      let body='';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body+=chunk;
        if (body.length>1_000_000) return send({},413);
      }
      const input=JSON.parse(body);
      if (busy) return send({error:'A run or save is already in progress.'},409);
      busy=true;
      try {
        const items=await list();
        if (url==='/api/save') {
          const item=items.find(x=>x.id===input.id);
          const edit=settings.parse(input.edit);
          if (!item || edit.checks.some(c=>c.after>=item.recording.events.length)) return send({error:'Unknown recording or step.'},400);
          edited(item.recording,edit);
          const next={...entries,[item.id]:edit};
          await writeFile(library+'.tmp',JSON.stringify(next,null,2),{mode:0o600});
          await rename(library+'.tmp',library);
          entries=next;
          return send({saved:true});
        }
        if (url==='/api/run') {
          const selected=items.filter(item=>input.ids.includes(item.id));
          if (!selected.length || selected.length!==input.ids.length) return send({error:'Invalid selection.'},400);
          if (selected.some(s=>!s.readiness.ready)) return send({error:'Resolve readiness errors before replay.'},400);
          const cases=selected.map(({id,recording,edit})=>({name:id,recording:withParameters(edited(recording,edit),edit.data)}));
          const options=z.object({trace:z.boolean(),screenshot:z.boolean(),visual:z.boolean(),approve:z.boolean()}).parse(input);
          const result=await runSuite(cases,{...options,output:runs,baselines:path.join(state,'baselines')});
          return send({runId:result.runId,passed:result.passed,failedId:result.results.find(r=>r.status==='failed')?.id});
        }
        return send({},404);
      } finally {busy=false;}
    } catch (error) {
      send({error:error instanceof z.ZodError ? 'Check the assertion and parameter fields.' : 'Could not complete the request. Check the recording, parameters and file permissions.'},400);
    }
  });
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const server=await dashboard({folder:process.env.BROWSER_REPLAY_OUTPUT});
  server.listen(Number(process.env.PORT || 4174),'127.0.0.1',()=>console.log('Browser Replay at http://127.0.0.1:'+server.address().port));
}
