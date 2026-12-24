const assert = require('node:assert/strict');
const { createStrapi } = require('@strapi/strapi');

// Deliberately refuse any production/shared database. Run only with the documented
// disposable local container and synthetic fixtures; never use an application .env.
assert.equal(process.env.DATABASE_HOST, '127.0.0.1');
assert.equal(process.env.DATABASE_PORT, '55439');
assert.equal(process.env.DATABASE_NAME, 'td_security_verify');
assert.equal(process.env.DATABASE_USERNAME, 'td_security_verify');
assert.equal(process.env.PORT, '13371');

async function main() {
  const app = createStrapi({ distDir: './dist' });
  try {
    await app.load();
    // Prevent any fixture notification from reaching an external email service.
    app.plugin('email').service('email').send = async () => {};
    await app.listen();
    const suffix = Date.now();
    const email = `fixture-${suffix}@example.invalid`;
    const password = 'Synthetic-fixture-only-123!';
    const role = await app.db.query('plugin::users-permissions.role').findOne({ where: { type: 'authenticated' } });
    const user = await app.plugin('users-permissions').service('user').add({
      username: `fixture-${suffix}`, email, password, confirmed: true, blocked: false,
      provider: 'local', role: role.id, memberRole: 'admin',
    });
    const call = async (route, method = 'GET', body, jwt) => {
      const response = await fetch(`http://127.0.0.1:13371${route}`, {
        method, headers: { 'content-type': 'application/json', ...(jwt ? { authorization: `Bearer ${jwt}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      assert.ok(response.ok, `${method} ${route}: ${response.status} ${JSON.stringify(data)}`);
      return data;
    };
    const login = await call('/api/auth/local', 'POST', { identifier: email, password });
    assert.ok(login.jwt);
    const content = '<h2>Community café 🚀</h2><p>Keep <strong>all content</strong> &amp; formatting.</p><pre><code>const value = 42;</code></pre><img src="https://example.invalid/inline.png">';
    const image = 'https://example.invalid/featured.png';
    const article = await app.documents('api::post.post').create({ data: {
      title: `Content fixture ${suffix}`, slug: `content-fixture-${suffix}`, excerpt: 'Synthetic compatibility fixture',
      content, contentFormat: 'html', featuredImageUrl: image, tags: ['fixture'], category: 'Development',
      authorUserId: user.id, author: 'Fixture author', workflowStatus: 'pending-review',
    } });
    const route = `/api/editorial/admin/articles/${article.documentId}`;
    await call(route, 'PUT', { status: 'published' }, login.jwt);
    let published = await app.documents('api::post.post').findOne({ documentId: article.documentId, status: 'published' });
    assert.equal(published.content, content);
    const unpublished = await call(`${route}/unpublish`, 'POST', {}, login.jwt);
    assert.equal(unpublished.data.content, content);
    assert.equal(unpublished.data.featuredImageUrl, image);
    assert.equal(unpublished.data.workflowStatus, 'pending-review');
    assert.equal(await app.documents('api::post.post').findOne({ documentId: article.documentId, status: 'published' }), null);
    const overview = await call('/api/editorial/admin/overview', 'GET', undefined, login.jwt);
    assert.ok(overview.pendingArticles.some((item) => item.documentId === article.documentId));
    await call(route, 'PUT', { status: 'published' }, login.jwt);
    published = await app.documents('api::post.post').findOne({ documentId: article.documentId, status: 'published' });
    assert.equal(published.content, content);
    assert.equal(published.featuredImageUrl, image);
    const publicArticle = await call(`/api/wire/articles/${article.slug}`);
    assert.equal(publicArticle.data.content, content);
    console.log('PASS: real login, publication, unpublication, pending review, republication and public content preservation');
  } finally {
    await app.destroy();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
