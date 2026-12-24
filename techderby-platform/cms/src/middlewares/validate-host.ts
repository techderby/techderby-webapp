// Reject ambiguous authorities before middleware constructs redirects or links.
// Never repair an attacker-supplied host into a different hostname.
function validAuthority(value: string) {
  if (/[\s\\/?#@,]/.test(value)) return false;
  try {
    const parsed = new URL(`http://${value}`);
    return Boolean(parsed.hostname) && parsed.pathname === '/' && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

export default () => async (ctx: any, next: () => Promise<unknown>) => {
  const host = ctx.get(':authority') || ctx.get('host');
  const forwarded = ctx.app.proxy ? ctx.get('x-forwarded-host') : '';
  if ((host && !validAuthority(host))
    || (forwarded && !forwarded.split(',').every((item: string) => validAuthority(item.trim())))) {
    ctx.status = 400;
    ctx.body = { error: { status: 400, name: 'BadRequestError', message: 'Invalid host header' } };
    return;
  }
  await next();
};
