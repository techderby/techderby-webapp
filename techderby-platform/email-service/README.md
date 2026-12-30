# Tech Derby email delivery

Independent Node 22.19+ service. No Strapi or LMS runtime required. Use one instance per local persistent volume (SQLite WAL); do not share it across hosts. Back up with a SQLite-aware tool, protect the volume like subscriber data, and monitor disk space. The CMS retains its PostgreSQL outbox; a message has one retry owner.

## Automated Dev deployment

On push to dev, the workflow publishes techderby-email alongside the CMS and frontend. Ensure Docker Hub permits pushing and server pulls for this repository. The Dev ENV_FILE_CONTENTS secret must contain SMTP_HOST, SMTP_USER, SMTP_PASS and a verified SMTP_FROM. Use a test SMTP sink or synthetic recipients; the queue sends real messages with live SMTP credentials.

Leave EMAIL_SERVICE_URL absent to use the private http://email:8080 endpoint. Set EMAIL_SERVICE_URL= explicitly to revert CMS routing to direct SMTP. The server generates .dev-email-key once and shares it only with the CMS and email service. No public port or LMS access is enabled by this Dev stack. Preserve the project email_dev_data volume. Check service health with docker compose -p techderby-dev -f docker-compose.images.dev.yml --env-file .env.dev ps. Health checks verify authenticated HTTP, not SMTP acceptance.

## Start privately

Supply SMTP_HOST, SMTP_PORT (587), SMTP_SECURE (false for STARTTLS, true for 465), SMTP_USER, SMTP_PASS, SMTP_FROM and EMAIL_CLIENTS_JSON through private environment configuration. Use independent random secrets (at least 32 characters); placeholders below must be replaced. Never ship keys in browser code.

```json
{
  "techderby-webapp":{"keys":["WEB_SECRET"],"scopes":["webapp"]},
  "techderby-lms":{"keys":["LMS_SECRET"],"scopes":["otp"]},
  "another-app":{"keys":["APP_SECRET"],"scopes":["bulk","reset"],"resetOrigins":["https://app.example.org"]}
}
```

From techderby-platform:

- Standalone: `docker compose -f docker-compose.email.yml up -d --build email`. Listens on host loopback port 18080. For external servers use a restricted HTTPS reverse proxy at the domain root. Image-based webapp deployments use their own networks: use the HTTPS URL.
- Local webapp stack: `docker compose -f docker-compose.yml -f docker-compose.email.yml up -d --build email`. Set the CMS URL to http://email:8080 only on this private network.
- Without Docker: install with `npm ci` inside email-service, run `npm test` with the repository present or `npm start` to serve locally on 127.0.0.1:8080. Set EMAIL_DB to a persistent writable local path. Production install: npm ci --omit=dev.
- Authenticate with X-Email-Service-Client and X-Email-Service-Key or Authorization: Bearer KEY. Rotate with two keys temporarily. GET /api/internal/email/health confirms configuration, not SMTP reachability.

## Rollout and rollback

1. Keep EMAIL_SERVICE_URL unset initially. Existing SMTP paths remain the default. Retain SMTP configuration for native Strapi email and rollback. Test with a staging SMTP sink and synthetic lists before enabling real mail.
2. Configure EMAIL_SERVICE_URL, EMAIL_SERVICE_API_KEY and EMAIL_SERVICE_CLIENT independently in each backend. LMS uses techderby-lms and requires HTTPS in production. Webapp uses techderby-webapp. Restart clients. Verify resets, both OTPs, contact and writer notices, event create/edit, article publish/unpublish, segmented newsletters, unsubscribe and inline images.
3. CMS queues subscriber mail in td_email_jobs, sharing content via td_email_campaigns. Review counts with SELECT status,count(*) FROM td_email_jobs GROUP BY status. A notification timestamp indicates scheduling, not receipt. Failed jobs keep their data for operator review. Before rolling back binaries drain campaign jobs; older workers cannot read references. To switch transport only, clear the CMS URL and restart the updated CMS. It can drain existing jobs via SMTP. Never resubmit a queued campaign to switch providers.
4. Service bulk work is separate: preserve the volume and let accepted campaigns drain. Inspect failed jobs before manual intervention; duplicates are possible if a process dies after SMTP acceptance. Both workers use up to eight attempts with increasing delays. Completed jobs retain hashes and status; plan retention for these records, unfinished campaigns and failures.

For a branded Tech Derby update, add `"template":"techderby-update"` and an `html` body fragment to every page. Use the subject as the heading and supply `text` as the plain-text alternative. The service applies its own layout after sanitizing the fragment. Omit the template for unbranded messages.

## API

POST JSON. Direct calls return 200 with delivered:true only after SMTP acceptance (not inbox confirmation). Use a stable idempotencyKey per logical request; successful receipts last 24 hours. No automatic fallback on timeout. Callers own direct retries. Default 120 requests/minute per client (perMinute setting); OTP/reset also limited to five per address per 15 minutes.

- /api/internal/email/send (otp): to, idempotencyKey, template (lms-registration-otp or lms-password-reset-otp), variables {name, code: six-digit string, expiresInMinutes}.
- /api/transactional-email/password-reset (reset): to, resetUrl on an allowed HTTPS origin, displayName, projectName, expiresInMinutes, idempotencyKey.
- /api/internal/email/webapp (trusted CMS only): single to, subject, text and/or branded html, optional inline base64 attachments and unsubscribe headers, idempotencyKey. 80 MiB JSON limit; other routes 1 MiB. SMTP limits still apply.
- /api/transactional-email/send (bulk): caller manages consent and suppression. Send any number of pages, 1–500 recipients each. For example:

```json
{"campaignId":"update-001","subject":"Community update","text":"Hello","to":["one@example.org"],"final":false}
```

Repeat with the same content and campaignId, changing to and setting final:true on the last page (default true). Wait for HTTP 202 before advancing your source cursor. Retry the same page on transient errors with backoff; respect 429. Each page may start sending immediately. Each unique address receives a separate message. Optional html is sanitized; replyTo is supported. GET /api/campaigns/update-001 returns closed, pending, processing, sent and failed. Closed means no more addresses can be added, not that delivery has finished.

No fixed campaign audience ceiling. Size storage, timeouts and SMTP allowance for the audience. BULK_INTERVAL_MS (default 100) spaces standalone worker sends; CMS separately handles up to five queued messages per five-second tick per worker. Provider quotas apply across all clients. Do not assume unlimited throughput.
