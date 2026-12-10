// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activateWriterAccess } from '../../cms/src/utils/writer-access';

function setup(status: string | null, role = 'member', blocked = false) {
  const member = { id: 7, member_role: role, blocked };
  const where = vi.fn().mockReturnThis();
  const update = vi.fn(async () => {
    if (member.member_role === 'member' && !member.blocked) member.member_role = 'editor';
    return 1;
  });
  const connection = vi.fn(() => ({ where, first: vi.fn(async () => member), update }));
  const findOne = vi.fn(async () => status ? { userId: 7, status } : null);
  vi.stubGlobal('strapi', { db: { connection, query: () => ({ findOne }) } });
  const ctx = { state: { user: { id: 7 } }, request: { body: { userId: 99, memberRole: 'super-admin' } },
    forbidden: vi.fn(), unauthorized: vi.fn(), body: undefined as unknown };
  return { ctx, member, update, where, findOne };
}

afterEach(() => vi.unstubAllGlobals());

describe('server writer activation', () => {
  it('repairs approved members using only the authenticated user ID', async () => {
    const { ctx, member, where, findOne } = setup('approved');
    await activateWriterAccess(ctx);
    expect(findOne).toHaveBeenCalledWith({ where: { userId: 7 } });
    expect(where).toHaveBeenCalledWith({ id: 7, member_role: 'member', blocked: false });
    expect(member.member_role).toBe('editor');
    expect(ctx.body).toEqual({ memberRole: 'editor' });
  });

  it.each([null, 'pending', 'rejected'])('rejects applications with status %s', async (status) => {
    const { ctx, update } = setup(status);
    await activateWriterAccess(ctx);
    expect(ctx.forbidden).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each(['editor', 'admin', 'super-admin'])('preserves existing %s access', async (role) => {
    const { ctx, member } = setup('approved', role);
    await activateWriterAccess(ctx);
    expect(member.member_role).toBe(role);
    expect(ctx.body).toEqual({ memberRole: role });
  });

  it('rejects blocked accounts', async () => {
    const { ctx, update } = setup('approved', 'member', true);
    await activateWriterAccess(ctx);
    expect(ctx.forbidden).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('does not report success if the role update did not take effect', async () => {
    const { ctx, update } = setup('approved');
    update.mockResolvedValueOnce(0);
    await activateWriterAccess(ctx);
    expect(ctx.forbidden).toHaveBeenCalled();
    expect(ctx.body).toBeUndefined();
  });

  it('rejects unauthenticated requests', async () => {
    const { ctx, update } = setup('approved');
    ctx.state.user = undefined as never;
    await activateWriterAccess(ctx);
    expect(ctx.unauthorized).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

