import { parseArgs } from 'node:util';
import { readRecording } from '../plugins/browser-replay/src/artifacts.js';
import { runSuite } from '../plugins/browser-replay/src/suite.js';
import { handleTermination } from './termination.js';

const termination = handleTermination();
try {
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    data:{type:'string'},'base-url':{type:'string'},output:{type:'string'},baselines:{type:'string'},
    trace:{type:'boolean'},screenshot:{type:'boolean'},visual:{type:'boolean'},'approve-baseline':{type:'boolean'}
  }});
  if (!positionals.length) throw new Error('Usage: npm run replay -- test.json [more.json] [--data rows.json] [--base-url origin]');
  const cases = await Promise.all(positionals.map(async name=>({name,recording:await readRecording(name)})));
  const data = values.data && await readRecording(values.data);
  const run = await runSuite(cases,{...values,signal:termination.signal,baseURL:values['base-url'],approve:values['approve-baseline'],
    datasets:values.data ? Array.isArray(data) ? data : [data] : undefined});
  for (const test of run.results) {
    console.log(test.name,test.status,test.durationMs+' ms');
    for (const warning of test.warnings) console.warn(warning);
    for (const step of test.steps) console.log(' ',step.number,step.type,step.status,step.durationMs+' ms',step.fallback?'(fallback)':'');
    if (test.error) console.error(test.error);
  }
  console.log('Reports:',run.directory);
  if (!run.passed) process.exitCode=1;
} catch (error) {
  console.error(error.message);
  process.exitCode=1;
} finally { termination.dispose(); }
