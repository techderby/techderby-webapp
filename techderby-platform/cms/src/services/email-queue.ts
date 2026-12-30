import { randomUUID } from 'node:crypto';
import { sendEmail, snapshotMessage } from './email-delivery';
import { CAMPAIGNS, personalize } from './email-campaign';

const TABLE = 'td_email_jobs';
const MAX_ATTEMPTS = 8;
const LEASE_MS = 10 * 60_000;
let timer: ReturnType<typeof setInterval> | undefined;
let running: Promise<void> | undefined;

export function retryDelay(attempt: number) {
  return Math.min(60_000 * 2 ** Math.max(0, attempt - 1), 60 * 60_000);
}

// Persist attachments with the message so later image edits cannot break retries.
export async function enqueueEmail(message: any, key: string, trx: any, subscriptionId?: number, articleDocumentId?: string) {
  const payload = await snapshotMessage(message);
  await trx(TABLE).insert({
    id: randomUUID(), dedupe_key: key,
    payload: JSON.stringify(payload), subscription_id: subscriptionId ?? null,
    article_document_id: articleDocumentId ?? null,
    status: 'pending', attempts: 0, available_at: new Date(), created_at: new Date(),
  }).onConflict('dedupe_key').ignore();
}

export async function ensureEmailQueue(app: any) {
  const db = app.db.connection;
  // Serialize schema setup across replicas. This queue is PostgreSQL-specific.
  await db.transaction(async (trx: any) => {
    await trx.raw('SELECT pg_advisory_xact_lock(74219031)');
    if (!(await trx.schema.hasTable(CAMPAIGNS))) {
      await trx.schema.createTable(CAMPAIGNS, (table: any) => {
        table.uuid('id').primary();
        table.bigInteger('remaining').notNullable();
        table.jsonb('payload').notNullable();
      });
    }
    if (await trx.schema.hasTable(TABLE)) return;
    await trx.schema.createTable(TABLE, (table: any) => {
      table.uuid('id').primary();
      table.string('dedupe_key', 255).notNullable().unique();
      table.jsonb('payload').nullable();
      table.integer('subscription_id').nullable();
      table.string('article_document_id').nullable();
      table.string('status', 20).notNullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.timestamp('available_at', { useTz: true }).notNullable();
      table.timestamp('locked_until', { useTz: true }).nullable();
      table.uuid('lease_token').nullable();
      table.timestamp('created_at', { useTz: true }).notNullable();
      table.timestamp('completed_at', { useTz: true }).nullable();
      table.string('last_error', 100).nullable();
      table.index(['status', 'available_at']);
    });
  });
}

export async function processEmailQueue(app: any) {
  const db = app.db.connection;
  // Small bounded batches keep shutdown and other application work responsive.
  for (let i = 0; i < 5; i++) {
    const job = await db.transaction(async (trx: any) => {
      const now = new Date();
      const row = await trx(TABLE).where((q: any) => q
        .where((pending: any) => pending.where({ status: 'pending' }).where('available_at', '<=', now))
        .orWhere((expired: any) => expired.where({ status: 'processing' }).where('locked_until', '<=', now)))
        .orderBy('available_at').forUpdate().skipLocked().first();
      if (!row) return null;
      if (row.attempts >= MAX_ATTEMPTS) {
        await trx(TABLE).where({ id: row.id }).update({ status: 'failed', last_error: 'Retry limit reached' });
        return null;
      }
      const lease = randomUUID();
      await trx(TABLE).where({ id: row.id }).update({ status: 'processing', attempts: row.attempts + 1,
        lease_token: lease, locked_until: new Date(Date.now() + LEASE_MS) });
      return { ...row, lease_token: lease, attempts: row.attempts + 1 };
    });
    if (!job) return;
    const owned = (conn = db) => conn(TABLE).where({ id: job.id, lease_token: job.lease_token, status: 'processing' });
    try {
      const message = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
      const finish = async (status: string) => {
        const update = { status, payload: null, completed_at: new Date(), locked_until: null, last_error: null };
        if (!message.campaign) return owned().update(update);
        await db.transaction(async (trx: any) => {
          if (!(await owned(trx).update(update))) return;
          const campaign = () => trx(CAMPAIGNS).where({ id: message.campaign });
          await campaign().decrement('remaining', 1);
          await campaign().where({ remaining: 0 }).del();
        });
      };
      if (job.article_document_id) {
        const published = await app.documents('api::post.post').findOne({ documentId: job.article_document_id, status: 'published' });
        if (!published) {
          await finish('cancelled');
          continue;
        }
      }
      if (job.subscription_id) {
        const subscriber = await app.db.query('api::mailing-list-subscription.mailing-list-subscription')
          .findOne({ where: { id: job.subscription_id, subscriptionStatus: 'subscribed' } });
        if (!subscriber || subscriber.email.trim().toLowerCase() !== message.to.toLowerCase()) {
          await finish('cancelled');
          continue;
        }
      }
      await sendEmail(app, message.campaign ? await personalize(db, job, message) : message, job.id);
      await finish('sent');
    } catch {
      const failed = job.attempts >= MAX_ATTEMPTS;
      await owned().update({ status: failed ? 'failed' : 'pending', locked_until: null,
        available_at: new Date(Date.now() + retryDelay(job.attempts)), last_error: 'Delivery attempt failed' });
      app.log.error(`[email-queue] Job ${job.id}: ${failed ? 'retry limit reached' : 'retry scheduled'}`);
    }
  }
}

export function startEmailQueue(app: any) {
  if (timer) return;
  const tick = () => {
    if (running) return;
    running = processEmailQueue(app).catch(() => app.log.error('[email-queue] Worker failed; will retry on next tick'))
      .finally(() => { running = undefined; });
  };
  timer = setInterval(tick, 5000);
  timer.unref();
  tick();
}

export async function stopEmailQueue() {
  if (timer) clearInterval(timer);
  timer = undefined;
  await running;
}
