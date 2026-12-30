import nodemailer from 'nodemailer';
import { api } from './api.js';
import { openQueue } from './queue.js';

const env = process.env;
const clients = JSON.parse(env.EMAIL_CLIENTS_JSON || '{}');
const keys = new Set();
for (const [name, config] of Object.entries(clients)) {
  if (!/^[a-z0-9_-]+$/.test(name) || !Array.isArray(config.scopes) || !Array.isArray(config.keys) || !config.keys.length)
    throw Error('Invalid email client configuration');
  for (const key of config.keys) {
    if (typeof key !== 'string' || key.length < 32 || keys.has(key)) throw Error('Use unique client secrets of at least 32 characters');
    keys.add(key);
  }
}
if (!keys.size || !env.SMTP_HOST || !env.SMTP_FROM || !env.SMTP_USER || !env.SMTP_PASS)
  throw Error('Client credentials and SMTP settings are required');
const queue = openQueue(env.EMAIL_DB || './mail.sqlite');
const transport = nodemailer.createTransport({
  host:env.SMTP_HOST, port:Number(env.SMTP_PORT || 587), secure:env.SMTP_SECURE === 'true',
  requireTLS:true, connectionTimeout:15000, greetingTimeout:15000, socketTimeout:60000,
  auth:{ user:env.SMTP_USER, pass:env.SMTP_PASS }, disableFileAccess:true, disableUrlAccess:true,
});
async function send(message) {
  const info = await transport.sendMail({ from:env.SMTP_FROM, replyTo:env.SMTP_FROM, ...message });
  if (!info.accepted?.length) throw Error('No recipient accepted');
}
const server = api(queue,clients,send);
server.listen(Number(env.PORT || 8080),env.HOST || '127.0.0.1');
let stopping = false;
const cleanup = setInterval(() => queue.cleanup(),60000);
async function work() {
  while (!stopping) {
    let active = false;
    try { active = await queue.process(send); }
    catch { console.error('Queue processing failed'); }
    await new Promise(resolve => setTimeout(resolve,active ? Number(env.BULK_INTERVAL_MS || 100) : 1000));
  }
}
const worker = work();
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(cleanup);
  await Promise.all([worker,new Promise(resolve => server.close(resolve))]);
  queue.close();
}
process.on('SIGINT',shutdown);
process.on('SIGTERM',shutdown);
