import { readFileSync } from 'node:fs';
import nodemailer from 'nodemailer';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import knex from 'knex';
import { api } from './api.js';
import { openQueue } from './queue.js';
import { enqueueCampaign } from '../cms/src/services/email-campaign.ts';
import { ensureEmailQueue, processEmailQueue } from '../cms/src/services/email-queue.ts';
import { sendEmail } from '../cms/src/services/email-delivery.ts';

async function fixture(t) {
  const q = openQueue(':memory:');
  const sent = [];
  const clients = {
    lms:{keys:['a'.repeat(32)], scopes:['otp']},
    app:{keys:['b'.repeat(32)], scopes:['bulk','reset'], resetOrigins:['https://example.org']},
    web:{keys:['c'.repeat(32)], scopes:['webapp']}
  };
  const server = api(q,clients,async msg => {
    if (msg.to === 'fail@example.org') throw Error('unavailable');
    sent.push(msg);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); q.close(); });
  const url = 'http://127.0.0.1:'+server.address().port;
  const call = async (client,path,data) => {
    const res = await fetch(url+path,{method:data?'POST':'GET',headers:{
      'X-Email-Service-Key':clients[client].keys[0],'X-Email-Service-Client':client,
      'Content-Type':'application/json'},body:JSON.stringify(data)});
    return { status:res.status,...await res.json() };
  };
  return { call,sent,q,url };
}

function checkBrand(message) {
  assert.equal(message.html.match(/cid:techderby-logo/g)?.length,1);
  assert.match(message.html,/Learn\. Connect\. Build Derby's tech future\./);
  assert.match(message.html,/background:#0ea5e9/);
  assert.equal(message.attachments.length,1);
  assert.equal(message.attachments[0].content,readFileSync(new URL('../cms/public/techderbywhitelogo.webp',import.meta.url),'base64'));
}

test('LMS confirmation, duplicate prevention, scope and reset origin',async t => {
  const { call,sent } = await fixture(t);
  const path = '/api/internal/email/send';
  const body = {template:'lms-registration-otp',to:'a@example.org',variables:{code:'001234',name:'<a>'},idempotencyKey:'otp:1'};
  assert.equal((await call('app',path,body)).status,403);
  assert.equal((await call('lms',path,body)).delivered,true);
  assert.equal((await call('lms',path,body)).duplicate,true);
  assert.equal(sent.length,1);
  assert.match(sent[0].html,/&lt;a&gt;/);
  assert.match(sent[0].text,/001234/);
  checkBrand(sent[0]);
  assert.equal((await call('lms',path,{...body,to:'fail@example.org',idempotencyKey:'other'})).status,502);
  const reset = resetUrl => call('app','/api/transactional-email/password-reset',{to:body.to,resetUrl});
  assert.equal((await reset('https://example.org.evil.test')).status,400);
  assert.equal((await reset('https://example.org/reset')).delivered,true);
  checkBrand(sent[1]);
  assert.match(sent[1].html,/href="https:\/\/example.org\/reset"/);
  assert.doesNotMatch(sent[1].html,/mailing list|unsubscribe/i);
});

test('branded updates retain service styling after sanitization and queue delivery',async t => {
  const {call,q,sent} = await fixture(t);
  const result = await call('app','/api/transactional-email/send',{
    template:'techderby-update',subject:'Test <title>',to:'test@example.org',
    html:'<p style="position:fixed">Hello Osaze</p>',text:'Hello Osaze'
  });
  assert.equal(result.status,202);
  await q.process(async msg=>sent.push(msg));
  assert.match(sent[0].html,/background:#0f172a/);
  checkBrand(sent[0]);
  assert.match(sent[0].html,/Test &lt;title&gt;/);
  assert.match(sent[0].html,/<p>Hello Osaze<\/p>/);
  assert.doesNotMatch(sent[0].html,/position:fixed/);
  const {message} = await nodemailer.createTransport({streamTransport:true,buffer:true})
    .sendMail({...sent[0],from:'test@example.org'});
  assert.match(message.toString(),/multipart\/alternative/);
  assert.match(message.toString(),/Content-ID: <techderby-logo>/i);
  assert.match(message.toString(),/text\/html/);
});

test('paged audience, duplicate pages and closed campaigns',async t => {
  const { call,q } = await fixture(t);
  const page = (to,final=false) => call('app','/api/transactional-email/send',
    {campaignId:'news',subject:'News',text:'Hi',to,final});
  const list = Array.from({length:500},(_,i)=>i+'@example.org');
  assert.equal((await page(list)).queued,500);
  assert.equal((await page(list)).duplicates,500);
  assert.equal((await page(['NEW@example.org','new@example.org'],true)).queued,1);
  assert.equal((await page(['another@example.org'])).status,409);
  assert.equal((await call('app','/api/campaigns/news')).pending,501);
  const delivered = new Set();
  while (await q.process(async msg=>delivered.add(msg.to))) {}
  assert.equal(delivered.size,501);
  assert.equal(q.status('app','news').sent,501);
});

test('failure survives restart, backoff, retry exhaustion',async t => {
  const dir = mkdtempSync(join(tmpdir(),'td-mail-'));
  const file = join(dir,'test.sqlite');
  let q = openQueue(file);
  t.after(()=>{ q.close(); rmSync(dir,{recursive:true}); });
  q.append('app','retry',{text:'test'},['x@example.org'],true);
  const fail = async ()=>{throw Error()};
  await q.process(fail);
  q.close();
  q = openQueue(file);
  assert.equal(await q.process(fail),false);
  for(let i=1;i<8;i++) await q.process(fail,Date.now()+4000000);
  assert.equal(q.status('app','retry').failed,1);
});

test('CMS outbox, segment overrides, late unsubscribe and branded delivery',async t => {
  const { sent,url } = await fixture(t);
  process.env.EMAIL_SERVICE_URL = '';
  await sendEmail({plugin:()=>({service:()=>({send:msg=>sent.push(msg)})})},{text:'legacy'});
  assert.equal(sent.pop().text,'legacy');
  Object.assign(process.env,{ EMAIL_SERVICE_URL:url, EMAIL_SERVICE_CLIENT:'web',
    EMAIL_SERVICE_API_KEY:'c'.repeat(32), UNSUBSCRIBE_TOKEN_SECRET:'fixture' });
  const pg = new PGlite();
  const db = knex({client:'pg'});
  t.after(async()=>{ await db.destroy(); await pg.close(); });
  // Execute Knex's real PostgreSQL statements against isolated in-memory Postgres.
  db.client.acquireConnection = async()=>({
    query({text,values},done) {
      pg.query(text,values).then(result=>done(null,{
        rows:result.rows,rowCount:result.affectedRows,command:text.trim().split(/\s/)[0].toUpperCase()
      }),done);
    }
  });
  db.client.releaseConnection = async()=>{};
  await pg.exec(`
    CREATE TABLE mailing_list_subscriptions(id int primary key,email text,category text,subscription_status text);
    CREATE TABLE mailing_list_segment_memberships(segment_id int,subscription_id int,included boolean);
    INSERT INTO mailing_list_subscriptions VALUES
      (1,'a@example.org','Tech','subscribed'),(2,'b@example.org','Tech','subscribed'),
      (3,'c@example.org','Other','subscribed'),(4,'d@example.org','Tech','unsubscribed');
    INSERT INTO mailing_list_segment_memberships VALUES (1,2,false),(1,3,true);
  `);
  const app = {db:{connection:db,query:()=>({findOne:({where})=>where.id===1?{email:'a@example.org'}:null})},
    log:{error:assert.fail}};
  await ensureEmailQueue(app);
  const msg = {subject:'Test',html:'<img src="cid:logo">__TECH_DERBY_UNSUBSCRIBE_URL__',
    text:'__TECH_DERBY_UNSUBSCRIBE_URL__',attachments:[{filename:'logo.png',cid:'logo',content:Buffer.from('img')}]};
  const count = await db.transaction(trx=>enqueueCampaign(trx,msg,[{id:1,categories:['Tech']}]));
  assert.equal(count,2);
  await processEmailQueue(app);
  assert.equal(sent.length,1);
  assert.equal(sent[0].to,'a@example.org');
  assert.match(sent[0].text,/unsubscribe\?token=/);
  assert.match(sent[0].headers['List-Unsubscribe'],/one-click/);
  assert.equal(sent[0].attachments[0].content,'aW1n');
  const transport = nodemailer.createTransport({streamTransport:true,buffer:true});
  const mime = await transport.sendMail({...sent[0],from:'test@example.org'});
  assert.match(mime.message.toString(),/Content-ID: <logo>/i);
  assert.match(mime.message.toString(),/List-Unsubscribe-Post: List-Unsubscribe=One-Click/i);
  assert.equal((await db('td_email_campaigns')).length,0);
  assert.equal(await db.transaction(trx=>enqueueCampaign(trx,msg,null,'article')),3);
  app.documents = ()=>({findOne:async()=>null});
  await processEmailQueue(app);
  assert.equal(sent.length,1);
  assert.equal((await db('td_email_campaigns')).length,0);
});
