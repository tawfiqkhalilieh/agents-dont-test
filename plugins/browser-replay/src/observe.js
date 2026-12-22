// Runs in the target document. Limit evidence size and omit credential controls.
export function snapshotDOM(fields = []) {
  const privateControl = el => el.closest('input[type=password],input[type=file],[data-replay-secret]') ||
    /password|secret|token|api.?key|credit.?card|cc-number|cc-csc|one-time-code/i.test([el.name,el.id,el.autocomplete].join(' ')) ||
    fields.includes(el.name) || fields.includes(el.id);
  const privateTree = el => privateControl(el) || [...el.querySelectorAll('input,textarea,select,[contenteditable],[data-replay-secret]')].some(privateControl);
  const visible = el => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const text = value => (value || '').replace(/\s+/g,' ').trim().slice(0,300);
  const selector = el => {
    for (const attr of ['data-testid','id','name']) {
      const value = el.getAttribute(attr);
      if (value) {
        const css = `[${attr}="${CSS.escape(value)}"]`;
        if (document.querySelectorAll(css).length === 1) return css;
      }
    }
    return null;
  };
  return [...document.querySelectorAll('[data-testid], [role=alert], [role=status], .alert, dialog, ul, ol, table, input, textarea, select, h1, h2')].slice(0,100).map(el => {
    const row = {tag:el.localName,selector:selector(el),role:el.getAttribute('role'),visible:visible(el)};
    if (privateTree(el)) return {...row,value:'[REDACTED]'};
    if (el.matches('input, textarea, select')) {
      row.value = String(el.value).slice(0,300);
    } else {
      row.text = visible(el) ? text(el.innerText) : '';
    }
    if (el.matches('ul, ol, table')) {
      const items = [...el.querySelectorAll(el.localName === 'table' ? 'tbody tr' : ':scope > li')];
      row.count = items.length;
      row.items = items.slice(0,20).map(item => ({text:text(item.innerText),visible:visible(item)}));
    }
    return row;
  });
}
