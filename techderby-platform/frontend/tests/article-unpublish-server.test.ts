// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import editorial from '../../cms/src/api/editorial/controllers/editorial';
afterEach(() => vi.unstubAllGlobals());

function setup(draftBody = '', fail = false) {
  const published = { documentId: 'article', title: 'Title', slug: 'title', content: '<p>Published body</p>',
    contentFormat: 'html', excerpt: 'Summary', category: 'Development', tags: ['test'],
    authorUserId: 7, featuredImageUrl: '/uploads/image.png', featuredImage: { id: 12 },
    readCount: 42, workflowStatus: 'published' };
  let draft = { ...published, content: draftBody, workflowStatus: 'draft', readCount: 0 };
  let live = true;
  const documents = {
    findMany: vi.fn(async ({ status }) => status === 'published' ? live ? [published] : [] : [draft]),
    findOne: vi.fn(async ({ status }) => status === 'published' ? live ? published : null : draft),
    update: vi.fn(async ({ data }) => { draft = { ...draft, ...data }; return draft; }),
    unpublish: vi.fn(async () => { if (fail) throw new Error('Database failure'); live = false; }),
  };
  vi.stubGlobal('strapi', { documents: () => documents, db: {
    connection: () => ({ where: () => ({ first: async () => ({ id: 1, member_role: 'admin' }), select: async () => [] }) }),
    query: () => ({ findMany: async () => [] }),
    transaction: async (fn: () => Promise<unknown>) => {
      const before = { ...draft };
      try { return await fn(); } catch (error) { draft = before; throw error; }
    },
  } });
  const ctx = { state: { user: { id: 1 } }, params: { documentId: 'article' }, body: undefined as unknown as { data: typeof draft }, notFound: vi.fn() };
  return { ctx, documents, getDraft: () => draft, isLive: () => live };
}

it('preserves the published body, image and metadata in a republishable draft', async () => {
  const { ctx, documents } = setup();
  await editorial.unpublishArticle(ctx);
  expect(ctx.body.data).toMatchObject({ content: '<p>Published body</p>', contentFormat: 'html',
    title: 'Title', excerpt: 'Summary', tags: ['test'], authorUserId: 7,
    featuredImageUrl: '/uploads/image.png', readCount: 42, workflowStatus: 'pending-review' });
  expect(documents.update.mock.invocationCallOrder[0]).toBeLessThan(documents.unpublish.mock.invocationCallOrder[0]);
});

it('retains a newer unpublished revision', async () => {
  const { ctx } = setup('<p>New revision</p>');
  await editorial.unpublishArticle(ctx);
  expect(ctx.body.data.content).toBe('<p>New revision</p>');
  expect(ctx.body.data.workflowStatus).toBe('pending-review');
});

it('returns the unpublished article to the admin review list and pending count', async () => {
  const { ctx, isLive } = setup();
  await editorial.unpublishArticle(ctx);
  const overview = { state: ctx.state, body: undefined as unknown as {
    pendingArticles: Array<{ documentId: string; content: string }>;
    stats: { pendingReview: number; published: number };
  } };
  await editorial.adminOverview(overview);
  expect(isLive()).toBe(false);
  expect(overview.body.pendingArticles).toEqual([
    expect.objectContaining({ documentId: 'article', content: '<p>Published body</p>' }),
  ]);
  expect(overview.body.stats).toMatchObject({ pendingReview: 1, published: 0 });
});

it('propagates failure without using direct SQL to erase publication state', async () => {
  const { ctx, getDraft, isLive } = setup('', true);
  await expect(editorial.unpublishArticle(ctx)).rejects.toThrow('Database failure');
  expect(getDraft().content).toBe('');
  expect(isLive()).toBe(true);
});
