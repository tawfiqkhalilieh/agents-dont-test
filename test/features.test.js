import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile,writeFile,mkdtemp,rm,appendFile } from 'node:fs/promises';
import path from 'node:path';
import { Recorder } from '../plugins/browser-replay/src/recorder.js';
import { generate } from '../plugins/browser-replay/src/generate.js';
import { runProcess } from '../plugins/browser-replay/src/process.js';
import { preflight } from '../plugins/browser-replay/src/preflight.js';
import { runSuite } from '../plugins/browser-replay/src/suite.js';
import { snapshotDOM } from '../plugins/browser-replay/src/observe.js';
import { generate as legacy } from '../plugins/browser-replay/src/legacy-generate.js';

async function fixture(t) {
  const dir = await mkdtemp(path.resolve('.test-recordings-'));
  const f = {dir,hits:[],html:`<label for="person">First name</label><input name="person" id="person">
    <button data-testid="submit" onclick="setTimeout(()=>document.querySelector('p').innerText='Saved',150)">Submit</button>
    <p>Saving</p><input type="checkbox" id="agree" checked>
    <select data-replay-secret id="choice"><option>First</option><option>private-choice</option></select>
    <input id="custom"><input id="file" type="file"><button id="ask" onclick="if(confirm('Ready?'))document.title='Yes'">Ask</button>`};
  const server = createServer((req,res)=>{
    f.hits.push(req.url);
    res.setHeader('Content-Type','text/html');
    res.end(f.html);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  f.url = 'http://127.0.0.1:'+server.address().port+'/';
  f.r = new Recorder(dir);
  f.start = async options => {
    await f.r.start({url:f.url,...options});
    return f.r.context.pages()[0];
  };
  f.run = (script,env={})=>runProcess(process.execPath,[script],{env:{...process.env,...env}});
  t.after(async ()=>{
    if (f.r.active) await f.r.stop();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  return f;
}

test('legacy export remains recognizable',async ()=>{
  const recording = JSON.parse(await readFile('examples/enrichment/session.json'));
  assert.equal(legacy(recording),await readFile('examples/enrichment/raw.mjs','utf8'));
});

test('preflight stops before any request, including late blockers',async t=>{
  const f = await fixture(t);
  const recording = {version:1,events:[{type:'page',page:0},{type:'goto',page:0,url:f.url},
    {type:'fill',page:0,selector:'#person',env:'UNSET_REPLAY_TEST'},{type:'unsupported',reason:'manual'}],requiredEnv:['UNSET_REPLAY_TEST']};
  const file = path.join(f.dir,'run.mjs');
  assert.equal(preflight(recording).errors.length,2);
  assert.equal(preflight(recording).warnings.length,1);
  for (const count of [4,3]) {
    recording.events.length=count;
    await writeFile(file,generate(recording));
    const run=await f.run(file);
    assert.notEqual(run.code,0);
    assert.match(run.stderr,/UNSET_REPLAY_TEST/);
    assert.deepEqual(f.hits,[]);
  }
});

test('assertions retry in recording and export, locators recover or reject ambiguity',async t=>{
  const f=await fixture(t);
  const page=await f.start();
  await page.locator('#person').fill('Amy');
  await page.locator('button').first().click();
  const checks=[
    ['text','p','Saved'],['contains','p','ave'],['url',undefined,'/'],['visible','p'],['hidden','#missing'],
    ['value','#person','Amy'],['count','button',2],['checked','#agree',true],['enabled','#person',true]
  ];
  for (const [kind,selector,expected] of checks) await f.r.assertOutcome({page:0,kind,selector,expected});
  await assert.rejects(f.r.assertOutcome({page:0,kind:'text',selector:'p',expected:'wrong',timeoutMs:25}),/Assertion failed/);
  const output=await f.r.stop();
  assert(output.readiness.ready);
  f.html=f.html.replace('data-testid="submit"','class="moved"');
  const run=await f.run(output.script);
  assert.equal(run.code,0,run.stderr);
  assert.match(run.stderr,/fallback/);
  f.html+='<button>Submit</button>';
  const fail=await f.run(output.script);
  assert.notEqual(fail.code,0);
  assert.match(fail.stderr,/Ambiguous fallback/);
});

test('private fields, dropdowns and paused interactions stay out of exports and observations',async t=>{
  const f=await fixture(t);
  const page=await f.start({url:f.url+'?ticket=private-url',sensitiveParams:['ticket'],sensitiveFields:['custom'],tabs:[0],domains:['127.0.0.1']});
  await page.locator('#choice').selectOption('private-choice');
  await page.locator('#custom').fill('private-text');
  await assert.rejects(f.r.assertOutcome({page:0,kind:'value',selector:'#custom',expected:'private-text'}),/sensitive/);
  assert.doesNotMatch(JSON.stringify(await page.evaluate(snapshotDOM,['custom'])),/private-/);
  await f.r.pause();
  await page.locator('#person').fill('private-paused');
  f.r.resume();
  const other = await f.r.context.newPage();
  await other.goto(f.url);
  await other.locator('#person').fill('private-tab');
  const output=await f.r.stop();
  assert.equal(output.requiredEnv.length,3);
  for (const file of [output.journal,output.recording,output.script]) assert.doesNotMatch(await readFile(file,'utf8'),/private-/);
  await appendFile(output.journal,'{"type":');
  const recovered=await f.r.recover(output.journal);
  assert(recovered.truncated);
  assert.deepEqual(recovered.requiredEnv,output.requiredEnv);
  assert.equal(recovered.events,output.events);
  const replay=await f.run(recovered.script,{REPLAY_URL_SECRET_1:'private-url',REPLAY_SECRET_2:'private-choice',REPLAY_SECRET_3:'private-text'});
  assert.equal(replay.code,0,replay.stderr);
});

test('suite runs datasets, rebases URLs, reports failures and compares approved screenshots',async t=>{
  const f=await fixture(t);
  const recording={version:1,events:[{type:'page',page:0},{type:'goto',page:0,url:'http://example.invalid/'},
    {type:'fill',page:0,selector:'#person',value:'{{name}}'},
    {type:'assert',page:0,selector:'#person',kind:'value',expected:'{{name}}',timeoutMs:100}]};
  const cases=[{name:'<example>',recording}];
  const options={baseURL:f.url,output:f.dir,baselines:path.join(f.dir,'approved'),datasets:[{name:'Grace'},{name:'Ada'}]};
  const invalid=await runSuite(cases,{...options,datasets:[{},...options.datasets]});
  assert(!invalid.passed);
  assert.equal(f.hits.length,0);
  const ok=await runSuite(cases,{...options,approve:true});
  assert(ok.passed,JSON.stringify(ok));
  assert.match(await readFile(path.join(ok.directory,'junit.xml'),'utf8'),/tests="2"/);
  assert.match(await readFile(path.join(ok.directory,'report.html'),'utf8'),/&lt;example&gt;/);
  options.datasets.length=1;
  assert((await runSuite(cases,{...options,visual:true})).passed);
  f.html+='<h1>Changed</h1>';
  const change=await runSuite(cases,{...options,visual:true});
  assert.equal(change.results[0].category,'visual');
  recording.events.at(-1).expected='wrong';
  const failed=await runSuite(cases,{...options,screenshot:true,trace:true});
  assert.equal(failed.results[0].category,'assertion');
  assert.equal(failed.results[0].image,'failure.png');
  assert.equal(failed.results[0].trace,'trace.zip');
  assert.doesNotMatch(JSON.stringify(failed),/Grace/);
});

test('fixture uploads, explicit dialog decisions, and delayed navigation replay once',async t=>{
  const f=await fixture(t);
  f.html+='<button id="go" onclick="setTimeout(()=>location.href=\'/done\',2100)">Continue</button>';
  const page=await f.start({fileUploads:true,dialogPolicy:'accept'});
  const file=path.join(f.dir,'upload.txt');
  await writeFile(file,'private-file-data');
  await page.locator('#file').setInputFiles(file);
  await page.locator('#ask').click();
  assert.equal(await page.title(),'Yes');
  await page.locator('#go').click();
  await page.waitForURL('**/done');
  const output=await f.r.stop();
  const {events}=JSON.parse(await readFile(output.recording));
  assert.equal(events.at(-1).type,'navigation');
  assert(events.some(e=>e.type==='dialog'));
  assert(events.some(e=>e.type==='upload'));
  const run=await f.run(output.script,{REPLAY_FILE_1:file});
  assert.equal(run.code,0,run.stderr);
  assert.equal(f.hits.filter(x=>x==='/done').length,2);
});

test('dashboard saves independent edits and displays test history in Chromium',async t=>{
  const {dashboard}=await import('../scripts/dashboard.js');
  const {chromium}=await import('playwright');
  const f=await fixture(t);
  const page=await f.start();
  await page.locator('#person').fill('Amy');
  await page.locator('button').first().click();
  const files=await f.r.stop();
  const original=await readFile(files.recording,'utf8');
  const server=await dashboard({folder:f.dir,state:path.join(f.dir,'.library')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/';
  const browser=await chromium.launch();
  t.after(async()=>{await browser.close();await new Promise(resolve=>server.close(resolve));});
  const ui=await browser.newPage();
  const errors=[];
  ui.on('pageerror',e=>errors.push(e.message));
  ui.setDefaultTimeout(8000);
  await ui.goto(url);
  assert.equal((await ui.request.post(url+'api/run',{data:{ids:[files.recording]}})).status(),403);
  await ui.getByText('Edit test').click();
  await ui.locator('#name').fill('Submit contact form');
  await ui.locator('#collection').fill('Checkout');
  await ui.locator('#fields input').fill('{{first}}');
  await ui.locator('#data').fill('{"first":"Amy"}');
  await ui.locator('#add').click();
  await ui.getByLabel('Selector',{exact:true}).fill('p');
  await ui.getByLabel('Expected',{exact:true}).fill('Saved');
  await ui.getByText('Save changes').click();
  await ui.getByRole('heading',{name:'Submit contact form'}).waitFor();
  await ui.locator('#run').click();
  await ui.getByText('All selected tests passed.').waitFor();
  await ui.locator('#history summary.passed').click();
  assert.match(await ui.locator('#history').innerText(),/Assert/i);
  await ui.getByRole('button',{name:'Steps',exact:true}).click();
  await ui.setViewportSize({width:375,height:760});
  assert(await ui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  assert.equal(await readFile(files.recording,'utf8'),original);
});

test('captures an HTML drag and drop and replays it on a fresh page',async t=>{
  const f=await fixture(t);
  f.html='<div id="from" draggable="true">Source</div><div id="to" ondragover="event.preventDefault()" ondrop="this.innerText=123">Drop</div>';
  const page=await f.start();
  await page.locator('#from').dragTo(page.locator('#to'));
  await f.r.assertText(0,'#to','123');
  const output=await f.r.stop();
  assert(f.r.events.some(e=>e.type==='drag'));
  const run=await f.run(output.script);
  assert.equal(run.code,0,run.stderr);
});

test('submitted sensitive selects are also redacted in query strings and failure reports',async t=>{
  const f=await fixture(t);
  f.html='<form action="/results"><select data-replay-secret name="area"><option>A</option><option>private-area</option></select><button>Go</button></form>';
  const page=await f.start();
  await page.locator('select').selectOption('private-area');
  await page.locator('button').click();
  await page.waitForURL('**/results?**');
  const output=await f.r.stop();
  for (const file of [output.script,output.journal,output.recording])
    assert.doesNotMatch(await readFile(file,'utf8'),/private-area/);
  f.html='<select name="area"><option>A</option><option>private-area</option></select><button>Go</button><button>Go</button>';
  const replay=await f.run(output.script,{REPLAY_SECRET_1:'private-area',REPLAY_URL_SECRET_2:'private-area',REPLAY_REPORT_DIR:f.dir});
  assert.notEqual(replay.code,0);
  assert.match(replay.stderr,/Ambiguous/);
  assert.doesNotMatch(replay.stderr+await readFile(path.join(f.dir,'result.json'),'utf8'),/private-area/);
});

test('a direct navigation immediately after a click remains a goto',async t=>{
  const f=await fixture(t);
  const page=await f.start();
  await page.locator('button').first().click();
  await page.goto(f.url+'next');
  await f.r.stop();
  assert.equal(f.r.events.at(-1).type,'goto');
});

test('CLI runs a saved suite, returns nonzero and names a failing count without page content',async t=>{
  const f=await fixture(t);
  const file=path.join(f.dir,'test.json');
  const events=[{type:'page',page:0},{type:'goto',page:0,url:f.url},
    {type:'assert',page:0,selector:'button',kind:'count',expected:12,timeoutMs:50}];
  await writeFile(file,JSON.stringify({version:1,events}));
  const result=await runProcess(process.execPath,['scripts/replay.js',file,'--output',f.dir]);
  assert.equal(result.code,1);
  assert.match(result.stderr,/expected 12, received 2/);
  assert.doesNotMatch(result.stderr,/private-choice/);
  assert.match(result.stdout,/3 assert failed/);
});
