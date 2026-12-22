// These helpers travel with the exported script, which only needs Playwright.
export async function resolveTarget(scope, selector, alternatives, step) {
  const primary = scope.locator(selector);
  if (!alternatives?.length) return primary;
  const deadline = Date.now() + 15000;
  do {
    const count = selector.includes(":nth-of-type(") ? 0 : await primary.count();
    if (count > 1) throw new Error('Ambiguous locator');
    if (count) return primary;
    let match;
    for (const {by,role,value} of alternatives) {
      const candidate = by === 'css' ? scope.locator(value)
        : by === 'label' ? scope.getByLabel(value,{exact:true})
        : scope.getByRole(role,{name:value,exact:true});
      const size = await candidate.count();
      if (size > 1) throw new Error('Ambiguous fallback');
      if (!size) continue;
      const handle = await candidate.elementHandle({timeout:500});
      if (match && !await match.evaluate((el, other) => el === other, handle))
        throw new Error('Conflicting fallback locators');
      match ??= candidate;
      await handle.dispose();
    }
    if (match) {
      step.fallback = true;
      console.warn('Step '+step.number+': used fallback locator');
      return match;
    }
    await new Promise(resolve => setTimeout(resolve,100));
  } while (Date.now() < deadline);
  throw new Error('Locator timeout');
}

export async function runReplay(chromium, fs, config, perform) {
  const env = process.env;
  const output = env.REPLAY_REPORT_DIR;
  const report = {steps:[],status:'failed',warnings:config.warnings};
  const pages = new Map();
  let browser, context, step, started, tracing = false;
  const begin = Date.now();
  const finish = status => {
    if (step) Object.assign(step,{status,durationMs:Date.now()-started});
  };
  function start(number,type,page) {
    finish('passed');
    step = {number,type,page};
    started = Date.now();
    report.steps.push(step);
    return step;
  }
  function resolveURL(raw, secrets) {
    const url = new URL(raw);
    for (const {key,env:name} of secrets) url.searchParams.set(key,env[name]);
    return url.href;
  }
  const dialogs = [...config.dialogs];
  const handled = [];
  const watch = (id,page) => {
    pages.set(id,page);
    page.on('dialog', async dialog => {
      const next = dialogs.shift();
      if (!next || next.page !== id || next.dialogType !== dialog.type()) {
        handled.push(false);
        await dialog.dismiss().catch(()=>{});
        return;
      }
      handled.push(true);
      await dialog[next.action]().catch(()=>{handled.push(false);});
    });
  };
  async function verifyDialog() {
    const until = Date.now()+5000;
    while (!handled.length && Date.now()<until) await new Promise(r=>setTimeout(r,50));
    if (!handled.shift()) throw new Error('Unexpected or missing dialog');
  }
  try {
    if (output) fs.mkdirSync(output,{recursive:true,mode:0o700});
    const errors = [...config.errors,...checkInputs(config.inputs,env,fs.statSync)];
    if (errors.length) {
      report.errors = errors;
      throw new Error('Preflight failed');
    }
    browser = await chromium.launch({headless:env.HEADLESS !== '0'});
    context = await browser.newContext();
    context.setDefaultTimeout(15000);
    if (output && env.REPLAY_TRACE === '1') {
      await context.tracing.start({screenshots:true,snapshots:true});
      tracing = true;
    }
    await perform({start,context,pages,watch,verifyDialog,resolveURL,env});
    if (handled.length || dialogs.length) throw new Error('Unexpected or missing dialog');
    if (output && env.REPLAY_VISUAL === '1') {
      const page = [...pages.values()].reverse().find(p=>!p.isClosed());
      if (!page) throw new Error('No open page for snapshot');
      await page.screenshot({path:output+'/actual.png',animations:'disabled',fullPage:true});
      report.image = 'actual.png';
    }
    finish('passed');
    report.status = 'passed';
  } catch (error) {
    finish('failed');
    // Playwright errors can contain DOM text, URLs and secrets. Only expose a category.
    const known = error.message.match(/^(Ambiguous locator|Ambiguous fallback|Conflicting fallback locators|Locator timeout|Unexpected or missing dialog|Assertion failed: \w+ after \d+ms|No open page for snapshot)/)?.[0];
    const matcher = error.message.match(/\b(toHaveText|toHaveValue|toHaveURL|toBeVisible|toHaveCount|toContainText|toBeChecked|toBeHidden)\b/)?.[0];
    report.category = report.errors ? 'preflight' : matcher || step?.type === 'assert' ? 'assertion'
      : error.name === 'TimeoutError' ? 'timeout' : step ? 'action' : 'browser';
    report.error = report.errors?.join(', ') || known || matcher || report.category+' failed';
    if (error.comparison && step) {
      step.comparison = error.comparison;
      report.error += ' (expected '+error.comparison.expected+', received '+error.comparison.actual+')';
    }
    const page = pages.get(step?.page);
    if (page && !page.isClosed() && output && env.REPLAY_SCREENSHOT === '1') {
      try { await page.screenshot({path:output+'/failure.png',timeout:3000}); report.image='failure.png'; } catch {}
    }
    console.error((step ? 'Step '+step.number+' ('+step.type+'): ' : '')+report.error);
    process.exitCode = 1;
  } finally {
    if (tracing) {
      try {await context.tracing.stop({path:output+'/trace.zip'}); report.trace='trace.zip';}
      catch {report.warnings.push('Could not save trace');}
    }
    await browser?.close();
    report.durationMs = Date.now()-begin;
    if (output) fs.writeFileSync(output+'/result.json',JSON.stringify(report,null,2),{mode:0o600});
  }
}
