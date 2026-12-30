import { randomUUID } from 'node:crypto';
import { snapshotMessage } from './email-delivery';
import { unsubscribeHeaders, unsubscribeLinks } from '../utils/mailing-list-unsubscribe';

export const CAMPAIGNS = 'td_email_campaigns';

// Run inside the caller's transaction. PostgreSQL snapshots the audience without
// materialising a subscriber array or sending thousands of bind parameters.
export async function enqueueCampaign(trx: any, message: any,
  segments: Array<{id: number; categories: string[]}> | null = null, articleId?: string) {
  const id = randomUUID();
  const result = await trx.raw(String.raw`
    INSERT INTO td_email_jobs
      (id, dedupe_key, payload, subscription_id, article_document_id, status, available_at, created_at)
    SELECT gen_random_uuid(), ?::text || ':' || encode(sha256(convert_to(lower(trim(s.email)), 'UTF8')), 'hex'),
      jsonb_build_object('campaign', ?::text, 'to', lower(trim(s.email))), s.id, ?, 'pending', now(), now()
    FROM mailing_list_subscriptions s
    WHERE s.subscription_status = 'subscribed' AND trim(s.email) ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      AND (?::boolean OR EXISTS (
        SELECT 1 FROM jsonb_to_recordset(?::jsonb) AS seg(id integer, categories text[])
        LEFT JOIN mailing_list_segment_memberships m ON m.segment_id = seg.id AND m.subscription_id = s.id
        WHERE coalesce(m.included, s.category = ANY(seg.categories))
      ))
    ON CONFLICT (dedupe_key) DO NOTHING
  `, [id, id, articleId ?? null, segments === null, JSON.stringify(segments ?? [])]);
  if (result.rowCount) {
    await trx(CAMPAIGNS).insert({ id, remaining: result.rowCount,
      payload: JSON.stringify(await snapshotMessage(message)) });
  }
  return result.rowCount as number;
}

export async function personalize(db: any, job: any, ref: any) {
  const { payload } = await db(CAMPAIGNS).where({ id: ref.campaign }).first();
  const recipient = { id: job.subscription_id, email: ref.to };
  const url = unsubscribeLinks(recipient).confirmation;
  const replace = (value: string) => value.split('__TECH_DERBY_UNSUBSCRIBE_URL__').join(url);
  return { ...payload, to: ref.to, headers: unsubscribeHeaders(recipient),
    html: replace(payload.html), text: replace(payload.text) };
}
