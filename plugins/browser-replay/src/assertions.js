import { z } from 'zod';

export const assertionFields = {
  kind:z.enum(['text','contains','visible','hidden','url','count','value','checked','enabled']),
  selector:z.string().min(1).max(16384).optional(),
  expected:z.union([z.string().max(1_000_000),z.number().int().nonnegative(),z.boolean()]).optional(),
  timeoutMs:z.number().int().min(1).max(60000).optional()
};

export function normalizeAssertion(input) {
  if (!input.kind) return {kind:'text',selector:input.selector,expected:input.text,timeoutMs:5000};
  const {kind,selector,expected,timeoutMs=5000} = z.object(assertionFields).parse(input);
  const type = {visible:'undefined',hidden:'undefined',checked:'boolean',enabled:'boolean',count:'number'}[kind] || 'string';
  if (typeof expected !== type || (kind === 'url' ? selector !== undefined : !selector))
    throw new Error('Invalid assertion selector or expected value for '+kind);
  if (kind === 'url') {
    let url;
    try {url = new URL(expected,'https://example.invalid');} catch {}
    if (!url || url.username || url.password || !/^(https?:\/\/|\/(?!\/))/.test(expected))
      throw new Error('Expected an HTTP(S) URL or a path starting with /');
  }
  return {kind,selector,expected,timeoutMs};
}

// Embedded verbatim in standalone exports. Never print page contents or expected values.
export async function checkOutcome(page, scope, {kind, selector, expected, timeoutMs}) {
  const deadline = Date.now() + timeoutMs;
  const target = selector && scope.locator(selector);
  let actual;
  do {
    const timeout = Math.max(1, Math.min(200, deadline - Date.now()));
    if (page.isClosed()) throw new Error('Assertion page closed');
    actual = undefined;
    const count = target && await target.count();
    if (count > 1 && kind !== 'count') throw new Error('Ambiguous assertion target');
    try {
      let ok;
      if (kind === 'url') {
        const url = new URL(page.url());
        ok = (expected.startsWith('/') ? url.pathname + url.search + url.hash : url.href) === expected;
      } else if (kind === 'count') {actual=count; ok = actual === expected;}
      else if (kind === 'hidden') {actual=await target.isHidden(); ok = actual;}
      else if (count) {
        if (kind === 'visible') {actual=await target.isVisible(); ok = actual;}
        if (kind === 'checked') {actual=await target.isChecked({timeout}); ok = actual === expected;}
        if (kind === 'enabled') {actual=await target.isEnabled({timeout}); ok = actual === expected;}
        if (kind === 'value') ok = await target.inputValue({timeout}) === expected;
        if (kind === 'text' || kind === 'contains') {
          const text = await target.innerText({timeout});
          ok = kind === 'text' ? text === expected : text.includes(expected);
        }
      }
      if (ok) return;
    } catch (error) {
      if (error.name !== 'TimeoutError') throw new Error('Invalid target for '+kind+' assertion');
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(75, deadline - Date.now())));
  } while (Date.now() <= deadline);
  const error = new Error('Assertion failed: '+kind+' after '+timeoutMs+'ms');
  // Only include counts and booleans. DOM text may contain private information.
  if (typeof actual === 'boolean' || typeof actual === 'number')
    error.comparison = {expected:expected ?? true,actual};
  throw error;
}
