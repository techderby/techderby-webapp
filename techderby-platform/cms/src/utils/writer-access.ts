const APPLICATION_UID = 'api::writer-application.writer-application';
const WRITER_ROLES = new Set(['editor', 'admin', 'super-admin']);

export async function activateWriterAccess(ctx: any) {
  const userId = ctx.state.user?.id;
  if (!userId) return ctx.unauthorized('You must be logged in.');
  const user = await strapi.db.connection('up_users').where({ id: userId }).first();
  if (!user) return ctx.unauthorized('You must be logged in.');
  if (user.blocked) return ctx.forbidden('This account is blocked.');

  // Approval is authoritative on the server; never accept a user ID or role
  // supplied by the browser. This also repairs older, partial approvals.
  const application = await strapi.db.query(APPLICATION_UID).findOne({ where: { userId: user.id } });
  if (application?.status !== 'approved') return ctx.forbidden('An approved writer application is required.');

  await strapi.db.connection('up_users')
    .where({ id: user.id, member_role: 'member', blocked: false })
    .update({ member_role: 'editor', updated_at: new Date().toISOString() });

  const freshUser = await strapi.db.connection('up_users').where({ id: userId }).first();
  if (!freshUser || freshUser.blocked || !WRITER_ROLES.has(freshUser.member_role)) {
    return ctx.forbidden('Writer access could not be activated. Please contact an administrator.');
  }
  ctx.body = { memberRole: freshUser.member_role };
}
