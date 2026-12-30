import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function snapshotMessage(message: any) {
  const attachments = await Promise.all((message.attachments ?? []).map(async (attachment: any) => {
    const { path, content, ...rest } = attachment;
    if (!path && !Buffer.isBuffer(content)) return attachment;
    const bytes = path ? await readFile(path) : content;
    return { ...rest, content: bytes.toString('base64'), encoding: 'base64' };
  }));
  return { ...message, attachments };
}

export async function sendEmail(app: any, message: any, idempotencyKey: string = randomUUID()) {
  const url = process.env.EMAIL_SERVICE_URL;
  if (!url) return app.plugin('email').service('email').send(message);

  const endpoint = new URL('/api/internal/email/webapp', url);
  const key = process.env.EMAIL_SERVICE_API_KEY || '';
  if (key.length < 32 || (endpoint.protocol !== 'https:' &&
    endpoint.origin !== 'http://email:8080' &&
    !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname)))) {
    throw new Error('Invalid email service configuration');
  }
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: {
      'Content-Type': 'application/json',
      'X-Email-Service-Key': key,
      'X-Email-Service-Client': process.env.EMAIL_SERVICE_CLIENT || 'techderby-webapp',
    },
    body: JSON.stringify({ ...await snapshotMessage(message), idempotencyKey }),
  });
  // An ambiguous timeout must not trigger a second send via the old transport.
  if (!response.ok || (await response.json() as any).delivered !== true)
    throw new Error('Email service did not confirm acceptance');
}
