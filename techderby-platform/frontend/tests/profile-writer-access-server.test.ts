// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import profile from '../../cms/src/api/profile/controllers/profile';
import editorial from '../../cms/src/api/editorial/controllers/editorial';

afterEach(() => vi.unstubAllGlobals());

function setup(role = 'member', status: string | null = 'approved', blocked = false, legacyRole = 'member') {
  const row = { id: 31, member_role: role, memberRole: legacyRole, blocked, password: 'private' };
  const update = vi.fn(async (data: object) => { Object.assign(row, data); return 1; });
  const where = vi.fn().mockReturnThis();
  const findOne = vi.fn(async () => status ? { userId: 31, status } : null);
  const findMany = vi.fn(async () => []);
  vi.stubGlobal('strapi', {
    db: {
      connection: vi.fn(() => ({ where, first: vi.fn(async () => ({ ...row })), update })),
      query: vi.fn(() => ({ findOne })),
    },
    documents: () => ({ findMany }),
  });
  const ctx = {
    state: { user: { id: 31 } }, request: { body: { memberRole: 'super-admin', userId: 999 } },
    set: vi.fn(), send: vi.fn(), unauthorized: vi.fn(), forbidden: vi.fn(), notFound: vi.fn(), body: undefined as unknown,
  };
  return { row, ctx, update, where, findOne, findMany };
}

describe('profile writer access', () => {
  it('reads the stored role without consulting approvals or changing access', async () => {
    const { row, ctx, where, findOne, update } = setup();
    await profile.getProfile(ctx);
    expect(findOne).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(where).toHaveBeenCalledWith({ id: 31 });
    expect(row.member_role).toBe('member');
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ id: 31, memberRole: 'member' }));
    expect(ctx.send.mock.calls[0][0]).not.toHaveProperty('password');
    expect(ctx.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  it('returns an existing editor despite the conflicting legacy memberRole column', async () => {
    const { ctx, update } = setup('editor');
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'editor' }));
    expect(update).not.toHaveBeenCalled();
  });

  it.each([null, 'pending', 'rejected'])('leaves an unapproved member unchanged (%s)', async (status) => {
    const { ctx, update } = setup('member', status);
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'member' }));
    expect(update).not.toHaveBeenCalled();
  });

  it.each(['admin', 'super-admin'])('preserves %s access', async (role) => {
    const { ctx, update } = setup(role);
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: role }));
    expect(update).not.toHaveBeenCalled();
  });

  it('does not promote a blocked account', async () => {
    const { ctx, update } = setup('member', 'approved', true);
    await profile.getProfile(ctx);
    expect(update).not.toHaveBeenCalled();
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'member' }));
  });

  it('does not depend on the writer application query being available', async () => {
    const { ctx, findOne } = setup();
    findOne.mockRejectedValue(new Error('Application query unavailable'));
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'member' }));
    expect(findOne).not.toHaveBeenCalled();
  });

  it('does not restore a revoked writer role even when the application remains approved', async () => {
    const { ctx, update, findOne } = setup('member', 'approved', false, 'editor');
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'member' }));
    expect(update).not.toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
  });

  it('uses the stored editor role consistently for profile and article access', async () => {
    const { ctx, findMany } = setup('editor');
    await profile.getProfile(ctx);
    await editorial.myArticles(ctx);
    expect(ctx.forbidden).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalled();
    expect(ctx.body).toMatchObject({ data: [] });
  });

  it('does not authorize articles from a stale elevated legacy column', async () => {
    const { ctx, findMany } = setup('member', 'pending', false, 'super-admin');
    await profile.getProfile(ctx);
    expect(ctx.send).toHaveBeenCalledWith(expect.objectContaining({ memberRole: 'member' }));
    await editorial.myArticles(ctx);
    expect(ctx.forbidden).toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects an unauthenticated profile request', async () => {
    const { ctx, findOne, update } = setup();
    ctx.state.user = undefined as never;
    await profile.getProfile(ctx);
    expect(ctx.unauthorized).toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
