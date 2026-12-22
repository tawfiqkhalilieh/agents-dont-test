// Executed in every document, including frames, before application scripts.
export function installCapture({ binding, marker, sensitiveFields = [], fileUploads = false }) {
  if (window[marker]) return;
  window.__browserReplayCapture?.abort();
  const controller = new AbortController();
  window.__browserReplayCapture = controller;
  window[marker] = controller;
  const listen = (type, listener) => document.addEventListener(type, listener, {capture:true,signal:controller.signal});
  const secret = el => !!el.closest('input[type=password], [data-replay-secret]') ||
    /password|secret|token|api.?key|credit.?card|cc-number|cc-csc|one-time-code/i.test([el.name,el.id,el.autocomplete].join(' ')) ||
    sensitiveFields.some(name => el.name === name || el.id === name);
  const unstable = value => /^:r|^radix-|^react-|[0-9]{5,}|[a-f0-9]{8}-[a-f0-9]{4}-/i.test(value);
  const locate = el => {
    const root = el.getRootNode();
    const prefix = root.host ? locate(root.host).selector+' >> ' : '';
    const choices = [];
    for (const attr of ['data-testid','id','name','aria-label']) {
      const value = el.getAttribute(attr);
      if (!value || attr === 'id' && unstable(value)) continue;
      const css = '['+attr+'="'+CSS.escape(value)+'"]';
      if (root.querySelectorAll(css).length === 1) choices.push({by:'css',value:prefix+css});
    }
    const primary = choices.shift();
    if (!root.host && !secret(el)) {
      const label = el.labels?.[0];
      const text = label && !label.querySelector('select,textarea,[contenteditable]') && label.innerText.trim();
      if (text && text.length <= 120 && [...document.querySelectorAll('label')].filter(l => l.innerText.trim() === text).length === 1)
        choices.unshift({by:'label',value:text});
      const role = el.matches('button,[role=button]') ? 'button' : el.matches('a[href]') ? 'link' : null;
      const name = role && (el.getAttribute('aria-label') || el.innerText?.trim());
      if (role && name && !el.querySelector('[data-replay-secret]') && name.length <= 120 && [...document.querySelectorAll('button,[role=button],a[href]')]
        .filter(x => (x.getAttribute('aria-label') || x.innerText.trim()) === name).length === 1)
        choices.unshift({by:'role',role,value:name});
    }
    if (primary) return {selector:primary.value,alternatives:choices};
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1) {
      const siblings = [...node.parentNode.children].filter(x => x.localName === node.localName);
      parts.unshift(node.localName+':nth-of-type('+(siblings.indexOf(node)+1)+')');
      node = node.parentElement;
    }
    return {selector:prefix+parts.join(' > '),alternatives:choices};
  };
  const send = data => { if (typeof window[binding] === 'function') window[binding](data).catch(() => {}); };
  const target = event => event.composedPath().find(x => x instanceof Element);
  const sendValue = (el,type,fields) => {
    const location = locate(el);
    send({type,...location,...(secret(el) ? {secret:location.selector,...(el.name ? {secretParam:el.name} : {}),...(el.multiple ? {multiple:true} : {})} : fields)});
  };
  listen('click', event => {
    const raw = target(event);
    const el = raw?.closest('button,a[href],[role=button]') || raw;
    if (!el || el.closest('select, option') || el.matches('input[type=checkbox], input[type=radio]')) return;
    if (el.matches('input[type=file]')) {
      if (!fileUploads) send({type:'unsupported',reason:'File upload requires an explicit fixture.'});
      return;
    }
    send({ type:'click', ...locate(el), button:['left','middle','right'][event.button] || 'left' });
  });
  listen('input', event => {
    const el = target(event);
    if (el?.matches('input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea, [contenteditable]'))
      sendValue(el,'fill',{value:el.isContentEditable ? el.textContent : el.value});
  });
  listen('change', event => {
    const el = target(event);
    if (el?.matches('select')) sendValue(el,'select',{values:[...el.selectedOptions].map(o => o.value)});
    if (el?.matches('input[type=checkbox], input[type=radio]')) sendValue(el,'check',{checked:el.checked});
    if (el?.matches('input[type=file]')) send(fileUploads && el.files.length === 1
      ? {type:'upload',...locate(el)} : {type:'unsupported',reason:'File upload requires one configured fixture.'});
  });
  listen('keydown', event => {
    const el = target(event);
    if (el && ['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(event.key))
      send({type:'press',...locate(el),key:[event.ctrlKey && 'Control',event.altKey && 'Alt',event.shiftKey && 'Shift',event.metaKey && 'Meta',event.key].filter(Boolean).join('+')});
  });
  listen('scroll', event => {
    const el = event.target === document ? document.scrollingElement : event.target;
    if (el instanceof Element) send({type:'scroll',selector:locate(el).selector,x:el.scrollLeft,y:el.scrollTop});
  });
  let source;
  listen('dragstart',event => {source = locate(target(event));});
  listen('drop',event => {
    if (source && target(event)) send({type:'drag',...source,destination:locate(target(event)).selector});
    else send({type:'unsupported',reason:'External drop requires a fixture.'});
    source = null;
  });
  listen('dragend',() => {
    if (source) send({type:'unsupported',reason:'Drag ended without a captured drop.'});
    source = null;
  });
}
