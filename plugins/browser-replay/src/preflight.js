import { statSync } from 'node:fs';
import { parseRecording } from './recording-schema.js';

// This function is also embedded in exported scripts.
export function checkInputs(inputs, env, statSync) {
  const errors = [];
  for (const {name, type, multiple} of inputs) {
    const value = env[name];
    if (typeof value !== 'string') {
      errors.push('Missing environment variable: '+name);
      continue;
    }
    try {
      if (type === 'upload' && !statSync(value).isFile()) throw new Error();
      if (type === 'check' && !['true','false'].includes(value)) throw new Error();
      if (type === 'select' && multiple) {
        const options = JSON.parse(value);
        if (!Array.isArray(options) || options.some(x => typeof x !== 'string')) throw new Error();
      }
    } catch { errors.push('Invalid '+type+' input: '+name); }
  }
  return [...new Set(errors)];
}

export function preflight(input, env = process.env) {
  const errors = [], warnings = [], inputs = [];
  let recording;
  try { recording = parseRecording(input); }
  catch (error) { return {ready:false,errors:[error.message],warnings,inputs}; }
  if (recording.errors.length) errors.push('Recording contains capture errors');
  if (!recording.events.some(e => e.type === 'assert')) warnings.push('No explicit outcome assertions');
  for (const name of recording.requiredEnv) inputs.push({name});
  for (const [i,e] of recording.events.entries()) {
    if (e.type === 'unsupported') errors.push('Manual step required at step '+(i+1));
    if (e.env && e.type !== 'fill') inputs.push({name:e.env,type:e.type,multiple:e.multiple});
    if (e.selector?.includes(':nth-of-type(')) warnings.push('Positional selector at step '+(i+1));
  }
  const blockers = [...errors,...(env ? checkInputs(inputs,env,statSync) : [])];
  return {ready:!blockers.length,errors:blockers,warnings,inputs};
}
