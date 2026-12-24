// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import editorial from '../../cms/src/api/editorial/controllers/editorial';

vi.mock('../../cms/src/services/email-queue', () => ({ enqueueEmail: vi.fn() }));
import { enqueueEmail } from '../../cms/src/services/email-queue';

afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function setup() {
  vi.stubEnv('PUBLIC_FRONTEND_URL', 'https://techderby.org');
  const writer = { id: 7, member_role: 'editor', email: 'writer@example.com', first_name: '<Jane>' };
  const admin = { id: 1, member_role: 'admin' };
  const application = { id: 3, userId: 7, status: 'pending', email: writer.email, name: writer.first_name };
  const article = { id: 4, documentId: 'article-4', authorUserId: 7, title: '<Great article>', slug: 'great-article', excerpt: 'Summary', content: 'Article body', featuredImageUrl: '/uploads/image.jpg', workflowStatus: 'pending-review' };
  let committed = false;
  const send = vi.fn(async (message: unknown) => { expect(committed).toBe(true); expect(message).toEqual(expect.objectContaining({ to: writer.email })); });
  vi.mocked(enqueueEmail).mockImplementation(async (message) => { await send(message); });
  const applicationQuery = {
    findOne: vi.fn(async () => application),
    update: vi.fn(async ({ data }) => Object.assign(application, data)),
  };
  const subscribers = vi.fn(async () => []);
  const documents = {
    findOne: vi.fn(async () => ({ ...article })),
    update: vi.fn(async ({ data }) => Object.assign(article, data)),
    publish: vi.fn(async () => { committed = true; }),
  };
  const log = { error: vi.fn(), warn: vi.fn() };
  vi.stubGlobal('strapi', {
    db: {
      connection: () => {
        let id = 0;
        const builder = { where: vi.fn((filter) => { id = filter.id; return builder; }), transacting: vi.fn(() => builder), first: vi.fn(async () => id === 1 ? admin : writer) };
        return builder;
      },
      query: (uid: string) => uid.includes('writer-application') ? applicationQuery : { findMany: subscribers },
      transaction: async (callback: (arg: unknown) => Promise<unknown>) => { const result = await callback({ trx: {} }); committed = true; return result; },
    },
    documents: () => documents,
    plugin: () => ({ service: () => ({ send }) }),
    log,
  });
  const ctx = { state: { user: { id: 1 } }, params: { id: 3, documentId: article.documentId }, request: { body: { status: 'published', reviewNotes: '' } }, badRequest: vi.fn(), forbidden: vi.fn(), unauthorized: vi.fn(), notFound: vi.fn(), internalServerError: vi.fn(), body: undefined as unknown };
  return { ctx, send, application, documents, subscribers, article, log, writer, admin };
}

describe('writer email notifications', () => {
  it('emails the applicant after approval and links directly to Articles', async () => {
    const { ctx, send } = setup();
    ctx.request.body.status = 'approved';
    await editorial.reviewApplication(ctx);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'writer@example.com', subject: 'Your writer application has been approved', text: expect.stringContaining('https://techderby.org/dashboard/articles'), html: expect.stringContaining('&lt;Jane&gt;') }));
  });

  it('does not resend approval when an application has already been reviewed', async () => {
    const { ctx, send } = setup();
    ctx.request.body.status = 'approved';
    await editorial.reviewApplication(ctx);
    await editorial.reviewApplication(ctx);
    expect(send).toHaveBeenCalledOnce();
    expect(ctx.badRequest).toHaveBeenCalled();
  });

  it('preserves approval when the email provider fails', async () => {
    const { ctx, send, log } = setup();
    ctx.request.body.status = 'approved';
    send.mockRejectedValueOnce(new Error('SMTP unavailable'));
    await editorial.reviewApplication(ctx);
    expect(ctx.body).toMatchObject({ data: { status: 'approved' } });
    expect(log.error).toHaveBeenCalled();
  });

  it('congratulates the author even with no mailing-list subscriptions', async () => {
    const { ctx, send, subscribers } = setup();
    await editorial.reviewArticle(ctx);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'writer@example.com', subject: 'Congratulations! Your article is published', text: expect.stringContaining('https://techderby.org/wire/great-article'), html: expect.stringContaining('&lt;Great article&gt;') }));
    expect(subscribers).toHaveBeenCalled();
  });

  it('does not notify the author when publication fails', async () => {
    const { ctx, send, documents } = setup();
    documents.publish.mockRejectedValueOnce(new Error('Publish failed'));
    await expect(editorial.reviewArticle(ctx)).rejects.toThrow('Publish failed');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not resend on a repeated publish request', async () => {
    const { ctx, send } = setup();
    await editorial.reviewArticle(ctx);
    await editorial.reviewArticle(ctx);
    expect(send).toHaveBeenCalledOnce();
    expect(ctx.badRequest).toHaveBeenCalled();
  });

  it('rejects publication when its durable queue cannot be written', async () => {
    const { ctx } = setup();
    vi.mocked(enqueueEmail).mockRejectedValueOnce(new Error('Database unavailable'));
    await expect(editorial.reviewArticle(ctx)).rejects.toThrow('Database unavailable');
    expect(ctx.body).toBeUndefined();
  });

  it('queues publication messages without calling the SMTP provider', async () => {
    const { ctx, send, subscribers } = setup();
    vi.mocked(enqueueEmail).mockResolvedValueOnce(undefined);
    await editorial.reviewArticle(ctx);
    expect(ctx.body).toMatchObject({ data: { workflowStatus: 'published' } });
    expect(enqueueEmail).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(subscribers).toHaveBeenCalled();
  });

  it('does not send a publication email for rejected articles', async () => {
    const { ctx, send, documents } = setup();
    ctx.request.body.status = 'rejected';
    await editorial.reviewArticle(ctx);
    expect(send).not.toHaveBeenCalled();
    expect(documents.publish).not.toHaveBeenCalled();
  });

  it('does not send notifications for unauthorized publication requests', async () => {
    const { ctx, send, admin, documents } = setup();
    admin.member_role = 'member';
    await editorial.reviewArticle(ctx);
    expect(ctx.forbidden).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(documents.publish).not.toHaveBeenCalled();
  });
});
