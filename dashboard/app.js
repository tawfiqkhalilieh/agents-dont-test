const $ = id=>document.getElementById(id);
const selected = new Set();
let items=[], reports=[], current, tab='steps', running=false;
const kinds=['text','contains','url','count','value','visible','hidden','checked','enabled'];
function node(tag,text,cls) {
  const el=document.createElement(tag);
  el.textContent=text ?? '';
  if (cls) el.className=cls;
  return el;
}
function notify(message) { $('notice').textContent=message; }
async function api(url,data) {
  const res=await fetch('/api/'+url,data?{method:'POST',body:JSON.stringify(data),headers:{'Content-Type':'application/json'}}:{});
  const result=await res.json();
  if (!res.ok) throw new Error(result.error || 'Unable to complete request.');
  return result;
}
function show(next) {
  tab=next;
  for (const btn of document.querySelectorAll('nav button')) {
    btn.classList.toggle('active',btn.dataset.tab===tab);
    $(btn.dataset.tab).hidden=btn.dataset.tab!==tab;
  }
}
function controls() {
  $('suite').textContent='Run selected ('+selected.size+')';
  $('suite').disabled=running || !selected.size;
  $('run').disabled=$('approve').disabled=running || !current?.readiness.ready;
  $('refresh').disabled=running;
}
function library() {
  const search=$('search').value.toLowerCase();
  $('library').replaceChildren();
  let group;
  const sorted=[...items].sort((a,b)=>a.edit.group.localeCompare(b.edit.group));
  for (const item of sorted) {
    const {name}=item.edit;
    if (![name,item.edit.group,item.id].join(' ').toLowerCase().includes(search)) continue;
    if (item.edit.group!==group) {
      group=item.edit.group;
      $('library').append(node('small',group||'Ungrouped'));
    }
    const row=node('div','','entry'+(item===current?' active':''));
    const box=node('input');
    box.type='checkbox';
    box.setAttribute('aria-label','Select '+name);
    box.checked=selected.has(item.id);
    box.onchange=()=>{if (box.checked) selected.add(item.id); else selected.delete(item.id); controls();};
    const button=node('button',name);
    button.title=name;
    button.onclick=()=>{current=item;show('steps');render();};
    row.append(box,button);
    $('library').append(row);
  }
  controls();
}
function addCheck(check={}) {
  const row=node('div','','check');
  const events=current.recording.events;
  const after=node('select'),kind=node('select'),selector=node('input'),expected=node('input');
  function field(title,el) {
    const label=node('label',title);
    label.append(el);row.append(label);
  }
  events.forEach((e,i)=>after.add(new Option((i+1)+' · '+e.type+' · tab '+e.page,String(i))));
  after.value=check.after ?? events.length-1;
  for (const k of kinds) kind.add(new Option(k,k));
  kind.value=check.kind || 'text';
  selector.value=check.selector || '';
  expected.value=check.expected ?? '';
  field('After step',after);field('Check',kind);field('Selector',selector);field('Expected',expected);
  kind.onchange=()=>{
    selector.disabled=kind.value==='url';
    selector.required=!selector.disabled;
    expected.disabled=['visible','hidden'].includes(kind.value);
    expected.placeholder=['enabled','checked'].includes(kind.value)?'true or false':'';
  };
  kind.onchange();
  row.read=()=>{
    const value={kind:kind.value,after:Number(after.value),page:events[after.value].page};
    if (!selector.disabled) value.selector=selector.value;
    if (!expected.disabled) {
      if (['enabled','checked'].includes(kind.value) && !['true','false'].includes(expected.value)) throw new Error('Enter true or false.');
      value.expected=['enabled','checked'].includes(kind.value)?expected.value==='true':kind.value==='count'?Number(expected.value):expected.value;
    }
    return value;
  };
  const remove=node('button','Remove');
  remove.type='button';remove.onclick=()=>row.remove();row.append(remove);
  $('checks').append(row);
}
function step(num,type,content) {
  const el=node('div','','step');
  el.append(node('small',String(num).padStart(2,'0')),node('b',type),node('code',content));
  return el;
}
function render() {
  library();
  $('empty').hidden=!!current;
  $('detail').hidden=!current;
  if (!current) return;
  const {id,edit,recording,readiness}=current;
  const history=reports.flatMap(r=>r.results.filter(result=>result.id===id).map(result=>({...result,run:r})));
  const passed=history.filter(h=>h.status==='passed').length;
  const failures=new Map();
  $('history').replaceChildren();
  if (!history.length) $('history').append(node('p','Run this test to see results here.'));
  for (const h of history) {
    const panel=node('details');
    const summary=node('summary',h.status.toUpperCase()+'  ·  '+new Date(h.run.finishedAt).toLocaleString()+'  ·  '+h.durationMs+' ms',h.status);
    panel.append(summary);
    if (h.error) panel.append(node('p',h.error,'failed'));
    for (const s of h.steps) {
      if (s.status==='failed') failures.set(s.number,(failures.get(s.number)||0)+1);
      panel.append(step(s.number,s.type,s.status+' · '+s.durationMs+' ms'+(s.fallback?' · fallback':'')));
    }
    const base='/runs/'+h.run.runId+'/'+h.folder+'/';
    for (const file of [h.visual==='changed' && 'expected.png',h.image,h.trace].filter(Boolean)) {
      const link=node('a',file);link.href=base+file;link.download=file;panel.append(link);
      if (file.endsWith('.png')) {
        const image=node('img');image.loading='lazy';image.alt=file;image.src=link.href;panel.append(image);
      }
    }
    $('history').append(panel);
  }
  $('title').textContent=$('name').value=edit.name;
  $('path').textContent=id;
  $('group').textContent=edit.group || 'Local recording';
  $('collection').value=edit.group;
  $('data').value=JSON.stringify(edit.data,null,2);
  $('checks').replaceChildren();
  edit.checks.forEach(addCheck);
  $('fields').replaceChildren();
  $('steps').replaceChildren();
  let number=0;
  function display(e) {
    const count=failures.get(++number);
    const label=e.selector || (e.url && new URL(e.url).origin+new URL(e.url).pathname) || 'Tab '+e.page;
    $('steps').append(step(number,e.type,(e.kind?e.kind+' · ':'')+label+(e.env?' · '+e.env:'')+(count?' · '+count+' failures':'')));
  }
  recording.events.forEach((e,i)=>{
    display(e);
    for (const check of edit.checks.filter(c=>c.after===i)) display({...check,type:'assert'});
    if (e.type==='fill' && !e.env) {
      const label=node('label','Step '+(i+1)+' · '+e.selector);
      const field=node('input');field.value=edit.values[i] ?? e.value;
      field.dataset.index=i;label.append(field);$('fields').append(label);
    }
  });
  $('metrics').replaceChildren();
  const checks=recording.events.filter(e=>e.type==='assert').length+edit.checks.length;
  for (const [key,value] of [['Steps',number],['Checks',checks],['Runs',history.length],['Pass rate',history.length?Math.round(passed/history.length*100)+'%':'—']]) {
    const box=node('div');box.append(node('small',key),node('strong',value));$('metrics').append(box);
  }
  const mixed=passed>0 && passed<history.length;
  $('readiness').textContent=[...readiness.errors,...readiness.warnings,...(mixed?['Mixed results across runs. Review the failing steps.']:[])].join(' · ');
  show(tab);
}
async function refresh() {
  try {
    const result=await api('library');
    items=result.items;reports=result.reports;
    current=items.find(i=>i.id===current?.id) || items[0];
    for (const id of selected) if (!items.some(i=>i.id===id)) selected.delete(id);
    render();
  } catch (error) {notify(error.message);}
}
$('editForm').onsubmit=async event=>{
  event.preventDefault();
  try {
    const values={};
    for (const input of $('fields').querySelectorAll('input')) values[input.dataset.index]=input.value;
    const edit={name:$('name').value,group:$('collection').value,data:JSON.parse($('data').value),values,
      checks:[...$('checks').children].map(row=>row.read())};
    await api('save',{id:current.id,edit});
    notify('Dashboard changes saved.');
    show('steps');await refresh();
  } catch (error) {notify(error.message);}
};
async function run(ids,approve=false) {
  if (approve && !confirm('Replay this test and replace its baseline with the final page screenshot?')) return;
  running=true;controls();notify('Running '+ids.length+' test(s)…');
  try {
    const result=await api('run',{ids,approve,visual:$('visual').checked,screenshot:$('screenshot').checked,trace:$('trace').checked});
    notify(result.passed?'All selected tests passed.':'Run failed. Review the test history.');
    current=items.find(i=>i.id===(result.failedId || ids[0]));
    show('history');await refresh();
  } catch (error) {notify(error.message);}
  finally {running=false;controls();}
}
$('refresh').onclick=refresh;
$('add').onclick=()=>addCheck();
$('suite').onclick=()=>run([...selected]);
$('run').onclick=()=>run([current.id]);
$('approve').onclick=()=>run([current.id],true);
$('search').oninput=library;
for (const button of document.querySelectorAll('nav button')) button.onclick=()=>show(button.dataset.tab);
await refresh();
