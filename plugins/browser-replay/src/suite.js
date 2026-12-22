import path from 'node:path';
import { randomUUID,createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdir,readFile,writeFile,copyFile,unlink,mkdtemp,rm } from 'node:fs/promises';
import { parseRecording } from './recording-schema.js';
import { preflight } from './preflight.js';
import { generate } from './generate.js';
import { runProcess } from './process.js';

const root = fileURLToPath(new URL('../../../',import.meta.url));
const write = (file,text) => writeFile(file,text,{mode:0o600});
const escape = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

export function withParameters(input,data={},baseURL) {
  const recording = parseRecording(input);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a dataset object');
  function replace(value) {
    return value.replace(/\{\{([A-Za-z_][\w.-]*)\}\}/g,(_,name) => {
      if (!Object.hasOwn(data,name) || !['string','number','boolean'].includes(typeof data[name]))
        throw new Error('Missing or invalid parameter: '+name);
      return String(data[name]);
    });
  }
  let from,to;
  if (baseURL) {
    to = new URL(baseURL);
    if (!/^https?:$/.test(to.protocol) || to.username || to.password || to.pathname !== '/' || to.search || to.hash)
      throw new Error('Expected an HTTP(S) origin for base URL');
    const first = recording.events.find(e=>e.type==='goto');
    if (first) from = new URL(first.url).origin;
  }
  function rebase(value) {
    if (!from || value.startsWith('/')) return value;
    const url = new URL(value);
    return url.origin === from ? to.origin+url.pathname+url.search+url.hash : value;
  }
  for (const e of recording.events) {
    if (e.url) e.url = rebase(e.url);
    if (typeof e.value === 'string') e.value = replace(e.value);
    if (e.values) e.values = e.values.map(replace);
    if (e.type === 'assert') {
      if (typeof e.text === 'string') e.text = replace(e.text);
      if (typeof e.expected === 'string') e.expected = replace(e.expected);
      if (e.kind === 'url') e.expected = rebase(e.expected);
    }
  }
  return parseRecording(recording);
}

export async function visualCheck(folder,baseline,approve) {
  const actual = path.join(folder,'actual.png');
  if (approve) {
    await mkdir(path.dirname(baseline),{recursive:true,mode:0o700});
    await copyFile(actual,baseline);
    return 'approved';
  }
  try { await copyFile(baseline,path.join(folder,'expected.png')); }
  catch (error) { if (error.code === 'ENOENT') return 'missing'; throw error; }
  return (await readFile(actual)).equals(await readFile(path.join(folder,'expected.png'))) ? 'matched' : 'changed';
}

function formatReports(results) {
  const failures = results.filter(r=>r.status!=='passed').length;
  const xml = results.map(r=>'<testcase name="'+escape(r.name)+'" time="'+r.durationMs/1000+'">'+
    (r.error ? '<failure message="'+escape(r.error)+'"/>' : '')+'</testcase>').join('\n');
  const html = results.map(r => '<section><h2>'+escape(r.name)+' · '+r.status+' · '+r.durationMs+' ms</h2>'+
    (r.error ? '<strong>'+escape(r.error)+'</strong>' : '')+
    r.warnings.map(w=>'<p>'+escape(w)+'</p>').join('')+
    '<ol>'+r.steps.map(s=>'<li>'+escape(s.type)+' · '+s.status+' · '+s.durationMs+' ms'+(s.fallback?' · fallback':'')+'</li>').join('')+'</ol>'+
    [r.image,r.trace,r.visual==='changed' && 'expected.png'].filter(Boolean).map(file=>'<a href="'+r.folder+'/'+file+'">'+file+'</a> ').join('')+'</section>').join('');
  return {
    xml:'<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="Browser Replay" tests="'+results.length+'" failures="'+failures+'">'+xml+'</testsuite>',
    html:'<!doctype html><meta charset="utf-8"><title>Browser Replay</title><style>body{margin:4em auto;max-width:50em;font:16px/1.6 system-ui;color:#233044}section{border-top:1px solid #ddd}strong{color:#b53030}</style><h1>Browser Replay · '+(results.length-failures)+' / '+results.length+' passed</h1>'+html
  };
}

export async function runSuite(cases,{datasets=[{}],baseURL,output='.browser-replay/runs',baselines='.browser-replay/baselines',
  screenshot=false,trace=false,visual=false,approve=false,signal,env=process.env}={}) {
  if (!cases.length || !Array.isArray(datasets) || !datasets.length) throw new Error('Select at least one test and dataset');
  const runId = randomUUID();
  const directory = path.resolve(output,runId);
  await mkdir(directory,{recursive:true,mode:0o700});
  const tasks = cases.flatMap(c => datasets.map((row,index)=>{
    const name = c.name+(datasets.length>1 ? ' #'+(index+1) : '');
    const task = {name,id:c.name,index,steps:[],warnings:[],status:'failed',durationMs:0};
    try {
      const recording = withParameters(c.recording,row,baseURL);
      const {ready,errors,warnings} = preflight(recording,env);
      task.warnings = warnings;
      if (!ready) throw new Error(errors.join(', '));
      return {task,recording};
    } catch (error) {
      task.category='preflight';
      task.error=error.message;
      return {task};
    }
  }));
  // Validate the entire suite before starting any browser.
  const blocked = tasks.some(t=>!t.recording);
  const scratch = await mkdtemp(path.join(root,'.browser-replay-run-'));
  try {
    for (const [index,{task,recording}] of tasks.entries()) {
      if (blocked) {
        if (!task.error) Object.assign(task,{category:'preflight',error:'Blocked by another test during preflight'});
        continue;
      }
      task.folder = String(index+1);
      const folder = path.join(directory,task.folder);
      const file = path.join(scratch,'run.mjs');
      await write(file,generate(recording));
      const result = await runProcess(process.execPath,[file],{signal,timeoutMs:120000,env:{...env,
        REPLAY_REPORT_DIR:folder,REPLAY_SCREENSHOT:screenshot?'1':'0',REPLAY_TRACE:trace?'1':'0',REPLAY_VISUAL:visual||approve?'1':'0'}});
      await unlink(file);
      try { Object.assign(task,JSON.parse(await readFile(path.join(folder,'result.json'),'utf8'))); }
      catch { task.error=result.timedOut?'Replay timed out':'Replay did not produce a report'; task.category='process'; }
      if (result.code !== 0) {
        task.status='failed';
        task.error ||= 'Replay failed';
      }
      if ((visual || approve) && task.status === 'passed') {
        const key = createHash('sha256').update(JSON.stringify([task.id,task.index])).digest('hex');
        task.visual = await visualCheck(folder,path.resolve(baselines,key+'.png'),approve);
        if (['missing','changed'].includes(task.visual))
          Object.assign(task,{status:'failed',category:'visual',error:'Visual baseline '+task.visual});
      }
    }
  } finally { await rm(scratch,{recursive:true,force:true}); }
  const results = tasks.map(t=>t.task);
  const {xml,html} = formatReports(results);
  const summary = {runId,finishedAt:new Date().toISOString(),passed:results.every(t=>t.status==='passed'),results};
  await write(path.join(directory,'report.html'),html);
  await write(path.join(directory,'junit.xml'),xml);
  await write(path.join(directory,'report.json'),JSON.stringify(summary,null,2));
  return {...summary,directory};
}
