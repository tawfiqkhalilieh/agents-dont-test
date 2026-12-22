import { normalizeAssertion, checkOutcome } from './assertions.js';
import { preflight, checkInputs } from './preflight.js';
import { resolveTarget, runReplay } from './replay-runtime.js';

const q = JSON.stringify;
export function generate(recording, { preamble = '', afterEvent = () => '' } = {}) {
  const config = preflight({version:1,...recording},null);
  const events = config.ready ? recording.events : [];
  config.dialogs = events.filter(e => e.type === 'dialog');
  const lines = ["import { chromium } from 'playwright';","import * as fs from 'node:fs';",preamble,
    ...[checkInputs,checkOutcome,resolveTarget,runReplay].map(fn => fn.toString()),'',
    'await runReplay(chromium, fs, '+q(config)+', async ({start,context,pages,watch,verifyDialog,resolveURL,env}) => {',
    'let step;'];
  for (const [index,e] of events.entries()) {
    const page = 'pages.get('+q(e.page)+')';
    let scope = page;
    for (const frame of e.frames || []) scope += '.frameLocator('+q(frame)+')';
    const locator = e.alternatives?.length
      ? '(await resolveTarget('+scope+', '+q(e.selector)+', '+q(e.alternatives)+', step))'
      : scope+'.locator('+q(e.selector)+')';
    const secret = 'env['+q(e.env)+']';
    lines.push('', 'step = start('+(index+1)+', '+q(e.type)+', '+q(e.page)+');');
    for (const popup of events.filter(x => x.type === 'popup' && x.trigger === e.id)) {
      lines.push('const popup'+popup.page+' = '+page+".waitForEvent('popup');",
        'popup'+popup.page+'.catch(() => {});');
    }
    const url = 'resolveURL('+q(e.url)+', '+q(e.urlSecrets || [])+')';
    switch (e.type) {
      case 'page': lines.push('watch('+e.page+', await context.newPage());'); break;
      case 'popup': lines.push('watch('+e.page+', await popup'+e.page+');'); break;
      case 'goto': lines.push('await '+page+'.goto('+url+');'); break;
      case 'navigation': lines.push('await '+page+'.waitForURL('+url+');'); break;
      case 'click': lines.push('await '+locator+'.click({ button: '+q(e.button)+' });'); break;
      case 'fill': lines.push('await '+locator+'.fill('+(e.env ? secret : q(e.value))+');'); break;
      case 'select': lines.push('await '+locator+'.selectOption('+(e.env ? e.multiple ? 'JSON.parse('+secret+')' : secret : q(e.values))+');'); break;
      case 'check': lines.push('await '+locator+'.setChecked('+(e.env ? secret+" === 'true'" : q(e.checked))+');'); break;
      case 'upload': lines.push('await '+locator+'.setInputFiles('+secret+');'); break;
      case 'drag': lines.push('await '+locator+'.dragTo('+scope+'.locator('+q(e.destination)+'));'); break;
      case 'dialog': lines.push('await verifyDialog();'); break;
      case 'press': lines.push('await '+locator+'.press('+q(e.key)+');'); break;
      case 'scroll': lines.push('await '+locator+'.evaluate((el, p) => el.scrollTo(p.x, p.y), '+q({x:e.x,y:e.y})+');'); break;
      case 'assert': lines.push('await checkOutcome('+page+', '+scope+', '+q(normalizeAssertion(e))+');'); break;
      case 'close': lines.push('await '+page+'.close();'); break;
      default: throw new Error('Unknown event type');
    }
    const addition = afterEvent(e, index);
    if (addition) lines.push(addition);
  }
  lines.push('});','');
  return lines.join('\n');
}
