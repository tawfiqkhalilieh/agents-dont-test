import { z } from 'zod';
import { target, selector } from './schema.js';
import { assertionFields, normalizeAssertion } from './assertions.js';

const id = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(200);
const common = {page:id,id:id.optional(),time:z.number().finite().optional(),frames:z.array(selector).max(30).optional()};
const event = (type,fields = {}) => z.object({...common,type:z.literal(type),...fields}).strict();
const location = {url:z.string().url().max(65536).regex(/^https?:\/\//i),urlSecrets:z.array(z.object({key:z.string(),env:envName}).strict()).max(100).optional()};
const recordingSchema = z.object({
  version:z.literal(1),
  events:z.array(z.discriminatedUnion('type',[
    event('page',{sensitiveFields:z.array(selector).optional(),sensitiveParams:z.array(selector).optional()}),event('popup',{opener:id,trigger:id}),
    event('goto',location),event('navigation',location),
    event('click',{...target,button:z.enum(['left','middle','right'])}),
    event('fill',{...target,value:z.string().max(1_000_000).optional(),env:envName.optional(),secretParam:selector.optional()}),
    event('select',{...target,values:z.array(z.string()).max(10000).optional(),env:envName.optional(),secretParam:selector.optional(),multiple:z.boolean().optional()}),
    event('check',{...target,checked:z.boolean().optional(),env:envName.optional(),secretParam:selector.optional()}),
    event('upload',{...target,env:z.string().regex(/^REPLAY_FILE_[0-9]+$/)}),
    event('drag',{...target,destination:selector}),
    event('dialog',{action:z.enum(['accept','dismiss']),dialogType:z.enum(['alert','confirm','prompt','beforeunload'])}),
    event('press',{...target,key:z.string().max(100)}),
    event('scroll',{...target,x:z.number().finite(),y:z.number().finite()}),
    event('assert',{...assertionFields,kind:assertionFields.kind.optional(),text:z.string().max(1_000_000).optional()}),event('close'),
    event('unsupported',{page:id.optional(),reason:z.string()})
  ])).max(2000),
  requiredEnv:z.array(envName).max(2000).default([]),
  errors:z.array(z.string()).max(2000).default([])
}).strict();

export function parseRecording(input) {
  const parsed = recordingSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // Do not echo potentially sensitive input values in diagnostics.
    throw new Error(`Invalid recording at ${issue.path.join('.') || 'root'}: ${issue.code}`);
  }
  const recording = parsed.data;
  const seen = new Set(), pages = new Set(), events = new Map();
  const declaredEnv = new Set(recording.requiredEnv);
  for (const e of recording.events) {
    if (e.id !== undefined && events.has(e.id)) throw new Error('Invalid recording: duplicate event ID');
    if (e.type === 'page' || e.type === 'popup') {
      if (seen.has(e.page)) throw new Error('Invalid recording: duplicate page ID');
      if (e.type === 'popup') {
        const trigger = events.get(e.trigger);
        if (!pages.has(e.opener) || !trigger || trigger.page !== e.opener || !['click','press'].includes(trigger.type)) throw new Error('Invalid recording: popup has no preceding opener action');
      }
      seen.add(e.page); pages.add(e.page);
    } else if (e.type !== 'unsupported' && !pages.has(e.page)) throw new Error('Invalid recording: action references an unopened or closed page');
    const field = {fill:'value',select:'values',check:'checked'}[e.type];
    if (e.secretParam && !e.env) throw new Error('Invalid recording: secret field without variable');
    if (field && (e[field] !== undefined) === (e.env !== undefined))
      throw new Error('Invalid recording: '+e.type+' requires exactly one value or secret variable');
    if (e.url && (new URL(e.url).username || new URL(e.url).password)) throw new Error('Invalid recording: embedded URL credentials');
    if (e.type === 'assert') {
      if (!e.kind && (!e.selector || e.text === undefined || e.expected !== undefined) || e.kind && e.text !== undefined)
        throw new Error('Invalid recording: assertion fields');
      normalizeAssertion(e);
    }
    if (e.frames?.length && ['navigation','goto'].includes(e.type)) throw new Error('Invalid recording: frame navigation');
    for (const name of [e.env,...(e.urlSecrets || []).map(item => item.env)].filter(Boolean)) {
      if (!declaredEnv.has(name)) throw new Error('Invalid recording: undeclared secret variable');
    }
    if (e.type === 'close') pages.delete(e.page);
    if (e.id !== undefined) events.set(e.id,e);
  }
  return recording;
}
