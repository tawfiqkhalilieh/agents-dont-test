import { z } from 'zod';

export const selector = z.string().min(1).max(16384);
export const target = {
  selector,
  alternatives:z.array(z.discriminatedUnion('by',[
    z.object({by:z.literal('css'),value:selector}).strict(),
    z.object({by:z.literal('label'),value:selector}).strict(),
    z.object({by:z.literal('role'),role:z.enum(['button','link','checkbox','radio','textbox','combobox']),value:selector}).strict()
  ])).max(8).optional()
};
const secretFields = {secret:selector.optional(),secretParam:selector.optional()};
export const captureEvent = z.discriminatedUnion('type', [
  z.object({type:z.literal('click'),...target,button:z.enum(['left','middle','right'])}),
  z.object({type:z.literal('fill'),...target,value:z.string().max(1_000_000).optional(),...secretFields}),
  z.object({type:z.literal('select'),...target,values:z.array(z.string()).max(10000).optional(),...secretFields,multiple:z.boolean().optional()}),
  z.object({type:z.literal('check'),...target,checked:z.boolean().optional(),...secretFields}),
  z.object({type:z.literal('upload'),...target}),
  z.object({type:z.literal('drag'),...target,destination:selector}),
  z.object({type:z.literal('press'),...target,key:z.string().max(100)}),
  z.object({type:z.literal('scroll'),...target,x:z.number().finite(),y:z.number().finite()}),
  z.object({type:z.literal('unsupported'),reason:z.string().max(1000)})
]).refine(e => !['fill','select','check'].includes(e.type) ||
  !!e.secret || (e.value ?? e.values ?? e.checked) !== undefined);
