import { chromium } from 'playwright';
import { randomUUID } from 'node:crypto';
import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { installCapture } from './capture.js';
import { exportEvents, recoverJournal } from './artifacts.js';
import { checkOutcome, normalizeAssertion } from './assertions.js';
import { captureEvent } from './schema.js';

export class Recorder {
  constructor(outputDir = path.resolve('recordings')) {
    this.outputDir = outputDir;
    this.events = [];
    this.pages = new Map();
    this.errors = [];
    this.queue = Promise.resolve();
    this.pending = new Set();
    this.active = false;
    this.phase = 'idle';
    this.secrets = new Map();
    this.listeners = [];
  }
  on(emitter, event, callback) {
    emitter.on(event, callback);
    this.listeners.push(() => emitter.off(event, callback));
  }
  track(promise) {
    this.pending.add(promise);
    promise.catch(error => this.errors.push('A browser capture operation failed')).finally(() => this.pending.delete(promise));
  }
  safeURL(raw) {
    const url = new URL(raw);
    const urlSecrets = [];
    for (const key of [...new Set(url.searchParams.keys())]) {
      if (!/password|secret|token|api.?key|authorization|code/i.test(key) && !this.sensitiveParams.includes(key.toLowerCase())) continue;
      const identity = `url:${url.origin}${url.pathname}:${key}`;
      if (!this.secrets.has(identity)) this.secrets.set(identity, `REPLAY_URL_SECRET_${this.secrets.size + 1}`);
      const env = this.secrets.get(identity);
      url.searchParams.set(key, 'REDACTED');
      urlSecrets.push({key, env});
    }
    if (url.username || url.password) {
      url.username = ''; url.password = '';
      this.errors.push('URL credentials were removed; configure authentication before replay.');
    }
    return {url:url.href, urlSecrets};
  }
  append(event) {
    if (!this.active || this.paused) return;
    const entry = { ...event, id: this.events.length, time: Date.now() };
    this.events.push(entry);
    const journal = this.journal;
    this.queue = this.queue.then(() => appendFile(journal, JSON.stringify(entry) + '\n', {mode: 0o600}));
    this.queue.catch(error => { if (!this.errors.includes(error.message)) this.errors.push(error.message); });
    return entry;
  }
  async start({ name = 'session', endpoint, url, headless = true, sensitiveFields = [], sensitiveParams = [], domains = [], tabs, fileUploads = false, dialogPolicy } = {}) {
    if (this.phase !== 'idle') throw new Error('A recording is already active or changing state');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(name)) throw new Error('Name must contain 1–80 letters, digits, underscores or hyphens');
    this.phase = 'starting';
    this.paused = false;
    this.sensitiveParams = [...sensitiveParams,...sensitiveFields].map(k=>k.toLowerCase());
    this.domains = domains.map(d=>d.toLowerCase());
    this.tabs = tabs;
    this.dialogPolicy = dialogPolicy;
    this.urls = new Map();
    try {
      this.events = []; this.pages.clear(); this.errors = []; this.secrets.clear(); this.queue = Promise.resolve();
      await mkdir(this.outputDir, {recursive:true, mode:0o700});
      this.base = path.join(this.outputDir, `${name}-${randomUUID()}`);
      this.journal = `${this.base}.jsonl`;
      this.owned = !endpoint;
      this.browser = endpoint ? await chromium.connectOverCDP(endpoint) : await chromium.launch({ headless });
      this.context = endpoint ? this.browser.contexts()[0] : await this.browser.newContext();
      if (!this.context) throw new Error('The connected browser has no default context');
      this.active = true;
      const binding = `__replay_${randomUUID().replaceAll('-', '')}`;
      const marker = binding + '_installed';
      this.options = {binding, marker, sensitiveFields, fileUploads};
      this.captureQueue = Promise.resolve();
      await this.context.exposeBinding(binding, (source, event) => {
        // CDP clients can finish their action before its binding reaches this client.
        // Drain those events through the abort barrier unless capture was paused.
        if (!this.active || this.paused || !this.allowed(source.page, source.frame)) return;
        const capture = this.captureQueue.then(() => this.capture(source, event));
        this.captureQueue = capture.catch(() => {});
        this.track(capture);
        return capture;
      });
      await this.context.addInitScript(installCapture, this.options);
      this.on(this.context, 'page', page => this.track(this.attachPage(page)));
      for (const page of this.context.pages()) await this.attachPage(page);
      if (!this.context.pages().length) await this.context.newPage();
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      if (url) {
        const first = this.context.pages()[tabs?.[0] ?? 0];
        if (!first) throw new Error('Selected tab does not exist');
        if (!this.domainAllowed(url)) throw new Error('Start URL outside recording domains');
        try {await first.goto(url);} catch {throw new Error('Start URL could not be opened');}
      }
      this.phase = 'recording';
      return this.status();
    } catch (error) {
      this.active = false;
      for (const remove of this.listeners.splice(0)) remove();
      if (this.browser) await this.browser.close().catch(() => {});
      this.browser = null;
      await Promise.allSettled([...this.pending]);
      await this.queue.catch(() => {});
      this.phase = 'idle';
      throw error;
    }
  }
  domainAllowed(url) {
    return !this.domains.length || this.domains.includes(new URL(url).hostname.toLowerCase());
  }
  allowed(page, frame) {
    return this.pages.has(page) && (!this.tabs || this.tabs.includes(this.pages.get(page))) &&
      this.domainAllowed(page.url()) && (!frame || this.domainAllowed(frame.url()));
  }
  navigate(page, triggered) {
    if (!this.allowed(page) || this.phase === 'paused' || !/^https?:/.test(page.url())) return;
    const id = this.pages.get(page);
    this.append({type:triggered ? 'navigation' : 'goto', page:id, ...this.safeURL(page.url())});
    this.urls.set(page,page.url());
  }
  async attachPage(page) {
    if (this.pages.has(page)) return;
    const id = this.pages.size;
    this.pages.set(page,id);
    if (this.tabs && !this.tabs.includes(id)) return;
    let ready = false, requested = false, documentRequest = false;
    this.on(page,'request',request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentRequest = true;
    });
    this.on(page,'framenavigated',frame => {
      if (!ready || frame !== page.mainFrame()) return;
      const last = this.events.findLast(e => e.page === id && !['scroll','assert'].includes(e.type));
      const triggered = last && ['click','press','check','select','fill','dialog','upload','drag'].includes(last.type);
      const sameDocument = !documentRequest && this.urls.has(page);
      this.navigate(page,requested || (triggered && sameDocument));
      requested = false; documentRequest = false;
    });
    this.on(page,'close',() => {
      if (ready) this.append({type:'close',page:id});
    });
    this.on(page,'dialog',dialog => {
      if (!this.allowed(page) || this.phase === 'paused') {
        if (this.owned) this.track(dialog.dismiss());
        return;
      }
      if (!this.dialogPolicy) {
        this.append({type:'unsupported',page:id,reason:'Dialog requires an explicit handler.'});
        if (this.owned) this.track(dialog.dismiss());
        return;
      }
      this.append({type:'dialog',page:id,dialogType:dialog.type(),action:this.dialogPolicy});
      this.track(dialog[this.dialogPolicy]());
    });
    const opener = await page.opener();
    const openerId = this.pages.get(opener);
    const trigger = this.events.findLast(e => e.page === openerId && ['click','press'].includes(e.type));
    const popup = openerId !== undefined && trigger;
    if (popup) this.append({type:'popup',page:id,opener:openerId,trigger:trigger.id});
    else this.append({type:'page',page:id,
      ...(this.options.sensitiveFields.length && {sensitiveFields:this.options.sensitiveFields}),
      ...(this.sensitiveParams.length && {sensitiveParams:[...this.sensitiveParams]})});
    ready = true;
    this.navigate(page,!!popup);
    // Renderer-initiated submissions, redirects and script navigations can take
    // arbitrarily long. A direct browser navigation has no renderer request.
    try {
      const session = await this.context.newCDPSession(page);
      this.listeners.push(() => this.track(session.detach().catch(()=>{})));
      await session.send('Page.enable');
      const {frameTree} = await session.send('Page.getFrameTree');
      this.on(session,'Page.frameRequestedNavigation',event => {
        if (event.frameId === frameTree.frame.id && event.disposition === 'currentTab') requested = true;
      });
    } catch { /* A short-lived popup can close before CDP attaches. */ }
    for (const frame of page.frames()) await frame.evaluate(installCapture, this.options).catch(() => {});
  }
  async capture({page, frame}, input) {
    if (!this.active) return;
    // Pages are untrusted: only accept the supported capture event shapes.
    const parsed = captureEvent.safeParse(input);
    if (!parsed.success) { this.errors.push('Invalid event received from a page'); return; }
    input = parsed.data;
    const frames = [];
    try {
      for (let current = frame; current.parentFrame(); current = current.parentFrame()) {
        const element = await current.frameElement();
        const css = await element.evaluate(el => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          if (el.name) return `iframe[name="${CSS.escape(el.name)}"]`;
          return `:is(iframe, frame):nth-of-type(${[...el.parentElement.children].filter(x => x.tagName === el.tagName).indexOf(el)+1})`;
        });
        frames.unshift(css);
      }
    } catch {
      this.append({type:'unsupported', page:this.pages.get(page), reason:'Frame detached before its action could be captured.'});
      return;
    }
    const event = { ...input, page:this.pages.get(page), frames };
    if (event.type === 'upload') {
      if (!this.options.fileUploads) { this.errors.push('File uploads are disabled'); return; }
      event.env = 'REPLAY_FILE_'+(this.secrets.size+1);
      this.secrets.set(event.env,event.env);
    }
    if (event.secretParam && !event.secret) delete event.secretParam;
    if (event.secret) {
      if (event.secretParam && !this.sensitiveParams.includes(event.secretParam.toLowerCase()))
        this.sensitiveParams.push(event.secretParam.toLowerCase());
      const key = JSON.stringify([event.page, frames, event.secret, event.type]);
      if (!this.secrets.has(key)) this.secrets.set(key, `REPLAY_SECRET_${this.secrets.size+1}`);
      event.env = this.secrets.get(key);
      delete event.secret; delete event.value; delete event.values; delete event.checked;
    }
    this.append(event);
  }
  status() {
    return { active:this.active, phase:this.phase, events:this.events.length, pages:[...this.pages.entries()].filter(([p]) => !p.isClosed() && this.allowed(p)).map(([p,id]) => ({id,url:(() => {const u = new URL(p.url()); u.search = ''; u.hash = ''; u.username = ''; u.password = ''; return u.href;})()})), journal:this.journal, requiredEnv:[...this.secrets.values()], errors:this.errors };
  }
  async assertText(page,selector,text) {
    return this.assertOutcome({page,selector,text});
  }
  async assertOutcome(input) {
    const page = [...this.pages].find(([,id]) => id === input.page)?.[0];
    if (this.phase !== 'recording' || !page || page.isClosed() || !this.allowed(page))
      throw new Error('No active recorded page with that ID');
    const assertion = normalizeAssertion(input);
    const {selector,kind} = assertion;
    if (kind === 'url') {
      const url = new URL(assertion.expected,page.url());
      if (url.username || url.password || [...url.searchParams.keys()].some(k =>
          /password|secret|token|api.?key|authorization|code/i.test(k) || this.sensitiveParams.includes(k.toLowerCase())))
        throw new Error('Cannot record a URL assertion containing credentials');
    }
    const session = this.base;
    await checkOutcome(page,page,assertion);
    if (this.phase !== 'recording' || session !== this.base || !this.allowed(page))
      throw new Error('Recording changed during assertion');
    if (['text','contains','value','checked'].includes(kind)) {
      const sensitive = await page.locator(selector).evaluate((el,fields) => {
        const nodes = [el,...el.querySelectorAll('input,select,textarea,[data-replay-secret]')];
        return nodes.some(x=>x.closest('input[type=password], [data-replay-secret]') ||
          /password|secret|token|api.?key|credit.?card|cc-number|cc-csc|one-time-code/i.test([x.name,x.id,x.autocomplete].join(' ')) ||
          fields.includes(x.id) || fields.includes(x.name));
      },this.options.sensitiveFields);
      if (sensitive) throw new Error('Cannot store a sensitive assertion');
    }
    if (this.phase !== 'recording' || session !== this.base) throw new Error('Recording changed during assertion');
    this.append({type:'assert',...input});
  }
  async pause() {
    if (this.phase !== 'recording') throw new Error('No active recording to pause');
    await this.captureQueue;
    if (this.phase !== 'recording') throw new Error('Recording changed');
    this.paused = true;
    this.phase = 'paused';
    return this.status();
  }
  resume() {
    if (this.phase !== 'paused') throw new Error('Recording is not paused');
    this.paused = false;
    this.phase = 'recording';
    for (const [page,id] of this.pages) {
      if (this.tabs && !this.tabs.includes(id)) continue;
      const known = this.events.some(e => e.page === id && ['page','popup'].includes(e.type));
      if (page.isClosed()) {
        if (known && !this.events.some(e => e.page === id && e.type === 'close')) this.append({type:'close',page:id});
        continue;
      }
      if (!known) this.append({type:'page',page:id,
      ...(this.options.sensitiveFields.length && {sensitiveFields:this.options.sensitiveFields}),
      ...(this.sensitiveParams.length && {sensitiveParams:[...this.sensitiveParams]})});
      if (this.urls.get(page) !== page.url()) this.navigate(page,false);
    }
    return this.status();
  }
  async recover(journal) {
    if (this.phase !== 'idle') throw new Error('Finish recording before recovery');
    if (path.extname(journal) !== '.jsonl') throw new Error('Expected a .jsonl journal');
    await mkdir(this.outputDir,{recursive:true,mode:0o700});
    return recoverJournal(path.join(this.outputDir,'recovered-'+randomUUID()),journal);
  }
  async stop() {
    if (!['recording','paused'].includes(this.phase)) throw new Error('No active recording ready to stop');
    this.phase = 'stopping';
    // Stop incoming events before draining already queued binding calls.
    for (const remove of this.listeners.splice(0)) remove();
    try {
      await Promise.allSettled([...this.pages.keys()].flatMap(p => p.frames().map(f => f.evaluate(marker => window[marker]?.abort(), this.options.marker))));
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      this.active = false;
      await this.queue;
      return await exportEvents(this.base,this.journal,this.events,this.errors,[...this.secrets.values()]);
    } finally {
      // Playwright disconnects CDP clients without closing the external browser.
      this.active = false;
      try {await this.browser.close();} finally {this.browser = null; this.phase = 'idle';}
    }
  }
}
