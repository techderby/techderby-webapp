// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any -- Dynamic Knex query-builder test double. */
import { expect, it, vi } from 'vitest';
import { processEmailQueue, retryDelay } from '../../cms/src/services/email-queue';

function setup(overrides: Record<string, unknown> = {}) {
  const row: any = { id: 'job', payload: { to: 'reader@example.com', subject: 'Hello' },
    status: 'pending', attempts: 0, available_at: new Date(0), ...overrides };
  const send = vi.fn(async () => undefined);
  const subscriber = vi.fn(async () => ({ email: 'reader@example.com' }));
  const published = vi.fn(async () => ({ id: 1 }));
  const db: any = () => {
    let owner: any;
    const builder: any = {
      where: (filter: any) => { if (typeof filter !== 'function') owner = filter; return builder; },
      orderBy: () => builder, forUpdate: () => builder, skipLocked: () => builder,
      first: async () => {
        const due = row.status === 'pending' && +row.available_at <= Date.now();
        const expired = row.status === 'processing' && +row.locked_until <= Date.now();
        return due || expired ? { ...row } : undefined;
      },
      update: async (data: any) => {
        if (owner?.lease_token && owner.lease_token !== row.lease_token) return 0;
        Object.assign(row, data); return 1;
      },
    };
    return builder;
  };
  db.transaction = (fn: any) => fn(db);
  const app = { db: { connection: db, query: () => ({ findOne: subscriber }) },
    documents: () => ({ findOne: published }), plugin: () => ({ service: () => ({ send }) }), log: { error: vi.fn() } };
  return { app, row, send, subscriber, published };
}

it('marks provider acceptance and removes stored message content', async () => {
  const { app, row, send } = setup();
  await processEmailQueue(app);
  expect(send).toHaveBeenCalledOnce();
  expect(row).toMatchObject({ status: 'sent', attempts: 1, payload: null });
});

it('persists a retry and succeeds on a later worker run', async () => {
  const { app, row, send } = setup();
  send.mockRejectedValueOnce(new Error('SMTP unavailable'));
  await processEmailQueue(app);
  expect(row.status).toBe('pending');
  expect(+row.available_at).toBeGreaterThan(Date.now());
  expect(row.payload).not.toBeNull();
  row.available_at = new Date(0);
  await processEmailQueue(app);
  expect(row).toMatchObject({ status: 'sent', attempts: 2 });
});

it('recovers an expired processing lease after a worker restart', async () => {
  const { app, row, send } = setup({ status: 'processing', locked_until: new Date(0), attempts: 1 });
  await processEmailQueue(app);
  expect(send).toHaveBeenCalledOnce();
  expect(row).toMatchObject({ status: 'sent', attempts: 2 });
});

it('leaves an active lease to the worker that owns it', async () => {
  const { app, send } = setup({ status: 'processing', locked_until: new Date(Date.now() + 60000) });
  await processEmailQueue(app);
  expect(send).not.toHaveBeenCalled();
});

it('retains exhausted jobs for investigation instead of retrying indefinitely', async () => {
  const { app, row, send } = setup({ attempts: 7 });
  send.mockRejectedValueOnce(new Error('SMTP unavailable'));
  await processEmailQueue(app);
  expect(row).toMatchObject({ status: 'failed', attempts: 8 });
  expect(row.payload).not.toBeNull();
});

it('cancels queued marketing email after unsubscription', async () => {
  const { app, row, send, subscriber } = setup({ subscription_id: 3 });
  subscriber.mockResolvedValueOnce(null as never);
  await processEmailQueue(app);
  expect(row.status).toBe('cancelled');
  expect(send).not.toHaveBeenCalled();
});

it('cancels queued publication notifications after unpublishing', async () => {
  const { app, row, send, published } = setup({ article_document_id: 'article' });
  published.mockResolvedValueOnce(null as never);
  await processEmailQueue(app);
  expect(row.status).toBe('cancelled');
  expect(send).not.toHaveBeenCalled();
});

it('uses exponential backoff capped at one hour', () => {
  expect([1, 2, 3, 8].map(retryDelay)).toEqual([60000, 120000, 240000, 3600000]);
});
