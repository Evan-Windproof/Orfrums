import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [new URL('../src/security.ts', import.meta.url).pathname],
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const { limitClient, verifyTurnstile } = await import('data:text/javascript;base64,' +
  Buffer.from(outputFiles[0].text).toString('base64'));

test('Turnstile checks the provider, hostname and action, and fails closed', async () => {
  const url = new URL('https://orfrums.example');
  const env = { TURNSTILE_SITE_KEY: 'fixture', TURNSTILE_SECRET: 'local-test-fixture' };
  const correct = { success:true, hostname:url.hostname, action:'reply' };
  let verified = false;
  const provider = async (endpoint, request) => {
    assert.equal(endpoint,'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(request.method,'POST');
    assert.equal(request.body.get('response'),'test-token');
    assert.equal(request.body.has('remoteip'),false);
    if (verified) return Response.json({success:false,'error-codes':['timeout-or-duplicate']});
    verified = true;
    return Response.json(correct);
  };
  await verifyTurnstile(env,url,'reply','test-token',provider);
  await assert.rejects(verifyTurnstile(env,url,'reply','test-token',provider),{status:403});
  for (const result of [{...correct,hostname:'elsewhere.example'}, {...correct,action:'report'}, {success:false}]) {
    await assert.rejects(verifyTurnstile(env,url,'reply','test-token',async()=>Response.json(result)),{status:403});
  }
  await assert.rejects(verifyTurnstile(env,url,'reply',''),{status:400});
  await assert.rejects(verifyTurnstile({},url,'reply','test-token'),{status:503});
  await assert.rejects(verifyTurnstile(env,url,'reply','test-token',async()=>new Response(null,{status:503})),{status:503});
  await verifyTurnstile({TURNSTILE_MODE:'off'},url,'reply',null);
});

test('per-client cooldown atomically reserves one slot and stores only an HMAC', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE client_limits (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
  const env = {
    RATE_LIMIT_SECRET:'test fixture with sufficient length',
    DB:{ prepare(query) {
      return { bind(...args) { return { async first() { return db.prepare(query).get(...args); } }; } };
    } },
  };
  const url = new URL('https://orfrums.example');
  const request = { cf:{}, headers:new Headers({'CF-Connecting-IP':'192.0.2.2'}) };
  const outcomes = await Promise.allSettled(Array.from({length:8},()=>limitClient(request,env,url,'thread')));
  assert.equal(outcomes.filter(result=>result.status==='fulfilled').length,1);
  assert(outcomes.filter(result=>result.status==='rejected').every(result=>result.reason.status===429));
  await limitClient(request,env,url,'reply');
  await limitClient(request,env,url,'report');
  const rows = db.prepare('SELECT id,expires_at-unixepoch() AS duration FROM client_limits ORDER BY duration').all();
  assert.deepEqual(rows.map(row=>row.duration),[15,60,60]);
  assert(rows.every(row=>/^[0-9a-f]{64}$/.test(row.id)));
  await assert.rejects(limitClient({headers:request.headers},env,url,'thread'),{status:503});
  db.exec('UPDATE client_limits SET expires_at=unixepoch()');
  await limitClient(request,env,url,'thread');
  db.close();
});

test('thread and reply write budgets are independent on the migrated schema', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const migrations = new URL('../migrations/',import.meta.url);
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrations).sort()) db.exec(readFileSync(new URL(file,migrations),'utf8'));
  const thread = db.prepare("INSERT INTO threads(board_id,content,ownership_token_hash) VALUES(1,'fixture','fixture')");
  const reply = db.prepare("INSERT INTO replies(thread_id,content,ownership_token_hash) VALUES(1,'fixture','fixture')");
  for (let i=0;i<10;i++) thread.run();
  assert.throws(()=>thread.run(),/posting_budget_exceeded/);
  for (let i=0;i<30;i++) reply.run();
  assert.throws(()=>reply.run(),/posting_budget_exceeded/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM threads').get().count,10);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM replies').get().count,30);
  db.close();
});
