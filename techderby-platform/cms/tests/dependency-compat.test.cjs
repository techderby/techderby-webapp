const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const path = require('node:path');
const http = require('node:http');

test('admin wildcard routes retain existing relative navigation semantics', async () => {
  const { createMemoryRouter } = require('react-router-dom');
  const router = createMemoryRouter([
    { id: 'root', path: '/*', children: [{ id: 'content', path: 'content-manager/*' }] },
  ], { initialEntries: ['/content-manager/collection-types/api::post.post/example'] });
  try {
    await router.navigate('create', { fromRouteId: 'content' });
    assert.equal(router.state.location.pathname, '/content-manager/create');
  } finally {
    router.dispose();
  }
});

async function withApi(run, proxy = false) {
  const createKoa = require(path.join(path.dirname(require.resolve('@strapi/core')), 'services/server/koa.js'));
  const session = require('koa-session').default;
  const { koaBody } = require('koa-body');
  const app = createKoa({ proxy, keys: ['compatibility-test-key-only'] });
  app.on('error', () => {});
  app.use(require('../src/middlewares/validate-host.ts').default());
  app.use(session({ key: 'compat-session', maxAge: 86400000 }, app));
  app.use(koaBody({ multipart: true }));
  app.use((ctx) => {
    if (ctx.path === '/login') ctx.session.userId = 7;
    ctx.created({ userId: ctx.session.userId ?? null, body: ctx.request.body, host: ctx.hostname });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const request = (route, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try { await run(request); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('build error formatter retains plain text and styled selector output', () => {
  const RenderKid = require('renderkid');
  const renderer = new RenderKid();
  renderer.style({ 'section > strong': { color: 'red' } });
  const result = renderer.render('<section>Hello <strong>Derby</strong></section>', true);
  assert.match(result, /Hello/);
  assert.match(result, /Derby/);
  assert.doesNotMatch(result, /<strong>/);
  const PrettyError = require('pretty-error');
  assert.match(new PrettyError().render(new Error('Compatibility check')), /Compatibility check/);
});

test('renderkid parser and selector retain the interfaces used by the parent', () => {
  const fromRenderkid = createRequire(require.resolve('renderkid'));
  const html = fromRenderkid('htmlparser2');
  const css = fromRenderkid('css-select');
  const handler = new html.DomHandler();
  const parser = new html.Parser(handler);
  parser.write('<section><strong id="title">Derby &amp; community</strong></section>');
  parser.end();
  const strong = handler.dom[0].children[0];
  assert.equal(css.is(strong, css.compile('section > strong#title')), true);
  assert.equal(strong.children[0].data, 'Derby & community');
});

test('Strapi file discovery retains promise glob and ignore behaviour', async () => {
  const fromCore = createRequire(require.resolve('@strapi/core'));
  const { glob } = fromCore('glob');
  const options = { cwd: __dirname, nodir: true };
  assert.deepEqual(await glob('*.test.cjs', options), ['dependency-compat.test.cjs']);
  assert.deepEqual(await glob('*.test.cjs', { ...options, ignore: ['dependency-compat*'] }), []);
});

test('MCP node transport remains importable with its HTTP adapter', async () => {
  const transport = await import('@modelcontextprotocol/node');
  assert.ok(Object.keys(transport).length > 0);
  const fromTransport = createRequire(require.resolve('@modelcontextprotocol/node'));
  const http = fromTransport('@hono/node-server');
  assert.equal(typeof http.serve, 'function');
});

test('nested formatter HTML does not overflow the text traversal stack', () => {
  const fromRenderkid = createRequire(require.resolve('renderkid'));
  const fromParser = createRequire(fromRenderkid.resolve('htmlparser2'));
  const html = fromRenderkid('htmlparser2');
  const dom = fromParser('domutils');
  const depth = 12000;
  const nodes = html.parseDocument('<div>'.repeat(depth) + 'content' + '</div>'.repeat(depth));
  assert.equal(dom.textContent(nodes), 'content');
});

test('deep CSS selectors parse without overflowing the parser stack', () => {
  const fromRenderkid = createRequire(require.resolve('renderkid'));
  const fromSelector = createRequire(fromRenderkid.resolve('css-select'));
  const css = fromSelector('css-what');
  assert.doesNotThrow(() => css.parse(':not('.repeat(5000) + 'a' + ')'.repeat(5000)));
});

test('Strapi response helpers, signed sessions and article JSON remain compatible', async () => {
  await withApi(async (request) => {
    const login = await request('/login');
    assert.equal(login.status, 201);
    const cookie = login.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ');
    const content = { title: 'Derby café 🚀', content: '<p>Keep <strong>every byte</strong> &amp; image</p><img src="/uploads/example.png">' };
    const result = await request('/article', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(content) });
    assert.equal(result.status, 201);
    assert.equal(JSON.parse(result.data).userId, 7);
    assert.deepEqual(JSON.parse(result.data).body, content);
    const invalid = await request('/article', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid' });
    assert.equal(invalid.status, 400);
  });
});

test('malformed Host headers cannot be used to construct trusted-domain links', async () => {
  await withApi(async (request) => {
    for (const host of ['attacker.test\\trusted.test', 'attacker.test/trusted.test', 'attacker.test?trusted.test', 'attacker.test#trusted.test']) {
      const result = await request('/', { headers: { host } });
      assert.equal(result.status, 400, host);
    }
    const normal = await request('/', { headers: { host: 'dev.techderby.org:1337' } });
    assert.equal(normal.status, 201);
    assert.equal(JSON.parse(normal.data).host, 'dev.techderby.org');
  });
});

test('trusted-proxy forwarded hosts are checked while normal proxy lists and IPv6 work', async () => {
  await withApi(async (request) => {
    const invalid = await request('/', { headers: { 'x-forwarded-host': 'attacker.test\\trusted.test' } });
    assert.equal(invalid.status, 400);
    const normal = await request('/', { headers: { 'x-forwarded-host': 'dev.techderby.org, proxy.internal' } });
    assert.equal(normal.status, 201);
    assert.equal(JSON.parse(normal.data).host, 'dev.techderby.org');
    const ipv6 = await request('/', { headers: { host: '[::1]:1337' } });
    assert.equal(ipv6.status, 201);
  }, true);
});

test('pre-existing signed session format and multipart text remain readable', async () => {
  const Keygrip = require('keygrip');
  // Synthetic fixture in the existing koa-session cookie format, not a real user cookie.
  const value = Buffer.from(JSON.stringify({ userId: 7, _expire: 4102444800000, _maxAge: 86400000 })).toString('base64');
  const raw = `compat-session=${value}`;
  const signature = new Keygrip(['compatibility-test-key-only']).sign(raw);
  await withApi(async (request) => {
    const body = '--compat-boundary\r\nContent-Disposition: form-data; name="content"\r\n\r\n<p>Existing article café 🚀</p>\r\n--compat-boundary--\r\n';
    const result = await request('/article', { method: 'POST', headers: {
      cookie: `${raw}; compat-session.sig=${signature}`,
      'content-type': 'multipart/form-data; boundary=compat-boundary',
      'content-length': Buffer.byteLength(body),
    }, body });
    assert.equal(result.status, 201);
    assert.equal(JSON.parse(result.data).userId, 7);
    assert.equal(JSON.parse(result.data).body.content, '<p>Existing article café 🚀</p>');
  });
});
