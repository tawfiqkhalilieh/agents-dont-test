import { readFile,writeFile } from 'node:fs/promises';
import { generate } from './generate.js';
import { preflight } from './preflight.js';
import { parseRecording } from './recording-schema.js';

export async function readRecording(file) {
  const data = await readFile(file,'utf8');
  try { return JSON.parse(data); } catch { throw new Error('Invalid recording JSON'); }
}

export async function exportEvents(base,journal,source,errors=[],requiredEnv=[]) {
  const events = [];
  const names = new Set(requiredEnv);
  for (const event of source) {
    if (event.env) names.add(event.env);
    for (const item of event.urlSecrets || []) names.add(item.env);
    const last = events.at(-1);
    if (['fill','scroll'].includes(event.type) && last?.type === event.type && last.page === event.page &&
        last.selector === event.selector && JSON.stringify(last.frames) === JSON.stringify(event.frames))
      events[events.length-1] = event;
    else events.push(event);
  }
  const recording = {version:1,events,requiredEnv:[...names],errors};
  const readiness = preflight(recording);
  await writeFile(base+'.json',JSON.stringify(recording,null,2),{mode:0o600,flag:'wx'});
  await writeFile(base+'.mjs',generate(recording),{mode:0o600,flag:'wx'});
  return {journal,recording:base+'.json',script:base+'.mjs',events:events.length,requiredEnv:recording.requiredEnv,errors,readiness};
}

export async function recoverJournal(base,journal) {
  const lines = (await readFile(journal,'utf8')).split('\n');
  const events = [];
  let truncated = false;
  for (const [index,line] of lines.entries()) {
    if (!line && index === lines.length-1) break;
    try { events.push(JSON.parse(line)); }
    catch {
      if (index !== lines.length-1) throw new Error('Invalid journal line '+(index+1));
      truncated = true;
    }
  }
  if (!events.length) throw new Error('No complete journal entries');
  const requiredEnv = [...new Set(events.flatMap(e => [e?.env,...(Array.isArray(e?.urlSecrets) ? e.urlSecrets.map(x=>x?.env) : [])]).filter(Boolean))];
  parseRecording({version:1,events,requiredEnv});
  return {...await exportEvents(base,journal,events,[],requiredEnv),truncated};
}
