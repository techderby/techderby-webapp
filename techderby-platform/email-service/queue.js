import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function check(ok, status = 400, message = 'Invalid request') {
  if (!ok) throw Object.assign(new Error(message), { status });
}

// One local durable volume per deployment. Never share a WAL over a network filesystem.
export function openQueue(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY, client TEXT NOT NULL, ref TEXT NOT NULL, signature TEXT NOT NULL,
      payload TEXT, closed INTEGER DEFAULT 0, created INTEGER NOT NULL, UNIQUE(client,ref)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, campaign INTEGER NOT NULL REFERENCES campaigns(id),
      recipient TEXT NOT NULL, address TEXT, state TEXT DEFAULT 'pending',
      attempts INTEGER DEFAULT 0, due INTEGER NOT NULL, lease TEXT, error TEXT,
      UNIQUE(campaign,recipient)
    );
    CREATE INDEX IF NOT EXISTS ready_jobs ON jobs(due,id) WHERE state IN ('pending','processing');
    CREATE INDEX IF NOT EXISTS campaign_state ON jobs(campaign,state);
    CREATE TABLE IF NOT EXISTS receipts (
      client TEXT, ref TEXT, signature TEXT NOT NULL, state TEXT NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(client,ref)
    );
    CREATE TABLE IF NOT EXISTS limits (id TEXT PRIMARY KEY, count INTEGER, expires INTEGER);
  `);
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const find = db.prepare('SELECT id,signature,closed FROM campaigns WHERE client=? AND ref=?');
  const add = db.prepare('INSERT INTO jobs(campaign,recipient,address,due) VALUES(?,?,?,?) ON CONFLICT(campaign,recipient) DO NOTHING');
  function release(id) {
    db.prepare(`UPDATE campaigns SET payload=NULL WHERE id=? AND closed=1 AND NOT EXISTS
      (SELECT 1 FROM jobs WHERE campaign=? AND state IN ('pending','processing','failed'))`).run(id,id);
  }
  return {
    close: () => db.close(),
    limit(id, max, window) {
      const now = Date.now();
      const row = db.prepare(`INSERT INTO limits VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET
        count=CASE WHEN expires<=? THEN 1 ELSE count+1 END,
        expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING count`)
        .get(id,now+window,now,now);
      check(row.count <= max,429,'Rate limit exceeded');
    },
    // The caller owns retries for synchronous requests. Never persist OTPs or reset links.
    async direct(client, ref, message, send) {
      const sig = digest(message);
      const duplicate = atomic(() => {
        const now = Date.now();
        const old = db.prepare('SELECT * FROM receipts WHERE client=? AND ref=?').get(client,ref);
        if (old && old.expires > now) {
          check(old.signature === sig,409,'Key reused with different message');
          check(old.state === 'sent',409,'Delivery in progress');
          return true;
        }
        db.prepare("INSERT OR REPLACE INTO receipts VALUES(?,?,?,'processing',?)").run(client,ref,sig,now+600000);
        return false;
      });
      if (!duplicate) {
        try { await send(message); }
        catch {
          db.prepare('DELETE FROM receipts WHERE client=? AND ref=?').run(client,ref);
          check(false,502,'Provider did not confirm acceptance');
        }
        db.prepare("UPDATE receipts SET state='sent',expires=? WHERE client=? AND ref=?")
          .run(Date.now()+86400000,client,ref);
      }
      return { delivered:true, duplicate };
    },
    append(client, ref, message, addresses, final) {
      const signature = digest(message);
      return atomic(() => {
        const now = Date.now();
        db.prepare('INSERT INTO campaigns(client,ref,signature,payload,created) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
          .run(client,ref,signature,JSON.stringify(message),now);
        const row = find.get(client,ref);
        check(row.signature === signature,409,'Campaign content changed');
        let queued = 0;
        for (const address of addresses) queued += add.run(row.id,digest(address),address,now).changes;
        check(!row.closed || !queued,409,'Campaign already closed');
        if (final) {
          db.prepare('UPDATE campaigns SET closed=1 WHERE id=?').run(row.id);
          release(row.id);
        }
        return { campaignId:ref, queued, duplicates:addresses.length-queued, closed:Boolean(final || row.closed) };
      });
    },
    status(client, ref) {
      const row = find.get(client,ref);
      check(row,404,'Unknown campaign');
      const result = { campaignId:ref, closed:Boolean(row.closed), pending:0, processing:0, sent:0, failed:0 };
      for (const item of db.prepare('SELECT state,count(*) AS n FROM jobs WHERE campaign=? GROUP BY state').all(row.id))
        result[item.state] = item.n;
      return result;
    },
    async process(send, now = Date.now()) {
      const lease = randomUUID();
      const job = atomic(() => {
        const row = db.prepare(`SELECT * FROM jobs WHERE state IN ('pending','processing') AND due<=?
          ORDER BY due,id LIMIT 1`).get(now);
        if (!row) return null;
        if (row.attempts >= 8) {
          db.prepare("UPDATE jobs SET state='failed',error='lease expired',lease=NULL WHERE id=?").run(row.id);
          return null;
        }
        db.prepare("UPDATE jobs SET state='processing',attempts=attempts+1,due=?,lease=? WHERE id=?")
          .run(now+600000,lease,row.id);
        return row;
      });
      if (!job) return false;
      try {
        const { payload } = db.prepare('SELECT payload FROM campaigns WHERE id=?').get(job.campaign);
        await send({ ...JSON.parse(payload), to:job.address });
      } catch {
        const failed = job.attempts >= 7;
        db.prepare("UPDATE jobs SET state=?,due=?,lease=NULL,error='delivery failed' WHERE id=? AND lease=?")
          .run(failed?'failed':'pending',Date.now()+Math.min(3600000,60000*2**job.attempts),job.id,lease);
        return true;
      }
      atomic(() => {
        db.prepare("UPDATE jobs SET state='sent',address=NULL,lease=NULL,error=NULL WHERE id=? AND lease=?").run(job.id,lease);
        release(job.campaign);
      });
      return true;
    },
    cleanup() {
      db.prepare('DELETE FROM receipts WHERE expires<=?').run(Date.now());
      db.prepare('DELETE FROM limits WHERE expires<=?').run(Date.now());
    }
  };
}
