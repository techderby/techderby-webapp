import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import sanitize from 'sanitize-html';
import { check, digest } from './queue.js';
import { brandedUpdate, buildPasswordResetEmail, renderOtpEmail } from './templates.js';

function address(value) {
  check(typeof value === 'string' && value.length <= 254 && /^[^\s<>,;:@"\\]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value),400,'Invalid email');
  return value.toLowerCase();
}
function line(value, max = 200) {
  check(typeof value === 'string' && value.trim() && value.length <= max && !/[\r\n\0]/.test(value));
  return value;
}
function reference(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(value));
  return value;
}
function authenticate(headers, clients) {
  const bearer = headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const secret = Buffer.from(bearer || headers['x-email-service-key'] || '');
  for (const [client, config] of Object.entries(clients)) {
    if (!bearer && headers['x-email-service-client'] !== client) continue;
    for (const key of config.keys) {
      const expected = Buffer.from(key);
      if (expected.length >= 32 && secret.length === expected.length && timingSafeEqual(secret,expected))
        return { client, ...config };
    }
  }
  check(false,401,'Invalid credentials');
}
function compose(body, trusted) {
  const message = { subject:line(body.subject, trusted ? 998 : 200) };
  if (body.replyTo) message.replyTo = address(body.replyTo);
  if (body.text) {
    check(typeof body.text === 'string');
    message.text = body.text;
  }
  if (body.html) {
    check(typeof body.html === 'string');
    if (!trusted) check(!/<(?:script|form|iframe|object|embed|svg)\b|\son\w+\s*=|data:image/i.test(body.html));
    message.html = trusted ? body.html : sanitize(body.html, {
      allowedTags:[...sanitize.defaults.allowedTags,'img'], allowedSchemes:['https','http','mailto'],
      allowProtocolRelative:false
    });
  }
  check(message.html?.trim() || message.text?.trim());
  if (!trusted && body.template !== undefined) {
    check(body.template === 'techderby-update' && message.html?.trim(),400,'Expected techderby-update with HTML');
    Object.assign(message,brandedUpdate(message.subject,message.html));
  }
  if (body.headers || body.attachments) {
    check(trusted,403,'Restricted message fields');
    if (body.headers) {
      message.headers = {};
      for (const [key,value] of Object.entries(body.headers)) {
        check(['List-Unsubscribe','List-Unsubscribe-Post'].includes(key));
        message.headers[key] = line(value,2048);
      }
    }
    if (body.attachments) {
      check(Array.isArray(body.attachments));
      message.attachments = body.attachments.map(item => {
        check(item && typeof item.content === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(item.content));
        return { filename:line(item.filename), cid:line(item.cid), content:item.content, encoding:'base64',
          contentType:item.contentType ? line(item.contentType) : undefined };
      });
    }
  }
  return message;
}

export function api(queue, clients, send) {
  return createServer(async (req,res) => {
    const reply = (status,data) => {
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(data));
    };
    try {
      const auth = authenticate(req.headers,clients);
      const { client, scopes } = auth;
      const path = req.url;
      if (req.method === 'GET' && path === '/api/internal/email/health')
        return reply(200,{ status:'ok',provider:'configured' });
      queue.limit('client:'+client,auth.perMinute ?? 120,60000);
      if (req.method === 'GET' && path.startsWith('/api/campaigns/')) {
        check(scopes.includes('bulk'),403);
        return reply(200,queue.status(client,reference(path.slice(15))));
      }
      const scope = {
        '/api/internal/email/send':'otp',
        '/api/internal/email/webapp':'webapp',
        '/api/transactional-email/password-reset':'reset',
        '/api/transactional-email/send':'bulk'
      }[path];
      check(req.method === 'POST' && typeof scope === 'string',404);
      check(scopes.includes(scope),403,'Not authorised for this operation');
      check(/^application\/json\b/i.test(req.headers['content-type'] || ''),415);
      const limit = scope === 'webapp' ? 80*1024*1024 : 1024*1024;
      check(Number(req.headers['content-length'] || 0) <= limit,413);
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        check(bytes <= limit,413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { check(false); }
      check(body && typeof body === 'object' && !Array.isArray(body));
      if (scope === 'bulk') {
        const list = Array.isArray(body.to) ? body.to : [body.to];
        check(list.length > 0 && list.length <= 500,413,'Send pages of 1–500 recipients');
        check(body.final === undefined || typeof body.final === 'boolean');
        const ref = reference(body.campaignId ?? body.idempotencyKey ?? randomUUID());
        const receipt = queue.append(client,ref,compose(body,false),list.map(address),body.final !== false);
        return reply(202,receipt);
      }
      const to = address(body.to);
      const ref = reference(body.idempotencyKey ?? (scope === 'reset' ? randomUUID() : ''));
      let message;
      if (scope !== 'webapp') queue.limit(digest([client,to]),5,900000);
      if (scope === 'otp') {
        check(['lms-registration-otp','lms-password-reset-otp'].includes(body.template));
        try { message = renderOtpEmail(body.template,body.variables ?? {}); }
        catch { check(false,400,'Invalid OTP variables'); }
      } else if (scope === 'reset') {
        let url;
        try { url = new URL(body.resetUrl); } catch { check(false); }
        check(url.protocol === 'https:' && !url.username && !url.password && auth.resetOrigins?.includes(url.origin));
        const minutes = body.expiresInMinutes ?? 60;
        check(Number.isInteger(minutes) && minutes > 0 && minutes <= 1440);
        message = buildPasswordResetEmail({ displayName:line(body.displayName || body.name || 'there'),
          projectName:line(body.projectName || 'Tech Derby'), resetUrl:url.href, expiresInMinutes:minutes });
      } else message = compose(body,true);
      return reply(200,await queue.direct(client,ref,{...message,to},send));
    } catch (error) {
      if (error.status === 429) res.setHeader('Retry-After','60');
      reply(error.status || 500,{ error:error.status ? error.message : 'Email service unavailable' });
    }
  });
}
