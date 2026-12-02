import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const key = randomBytes(32).toString('hex');
const sessionRoute = '/_owner/test-session';
const board = '/api/boards/general/threads';
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

function run(...args) {
  execFileSync(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function start(state, mode, secret, replyLimit = 300, adminKey) {
  const args = [cli, 'dev', '--local', '--ip', '127.0.0.1', '--port', '0', '--persist-to', state, '--var', `POSTING_MODE:${mode}`, '--var', `REPLY_LIMIT:${replyLimit}`, '--var', 'TURNSTILE_MODE:off'];
  if (adminKey) args.push('--var', `ADMIN_SECRET:${adminKey}`);
  if (secret) args.push('--var', `OWNER_POSTING_SECRET:${secret}`);
  const worker = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const closed = once(worker, 'close');
  const stop = async () => {
    if (worker.exitCode === null) worker.kill();
    await closed;
  };
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => { output += data; });

  try {
    for (let attempt = 0; attempt < 200; attempt++) {
      const address = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      if (address) return { origin: address, fetch: (path, options) => fetch(address + path, options), stop };
      if (worker.exitCode !== null) break;
      await delay(100);
    }
    throw new Error(output || 'Wrangler did not become ready.');
  } catch (error) {
    await stop();
    throw error;
  }
}

function post(worker, content, { title, cookie = worker.cookie, headers = {} } = {}) {
  return worker.fetch(board, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: worker.origin, ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: JSON.stringify({ content, title }),
  });
}

async function result(worker, path, status = 200) {
  const response = await worker.fetch(path);
  assert.equal(response.status, status);
  return response.json();
}

test('Phase 1 Worker, D1, and Static Assets', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'orfrums-test-'));
  const state = join(directory, 'state');
  let worker;
  t.after(async () => {
    await worker?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  run('d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state);
  worker = await start(state, 'closed', key);

  await t.test('public pages, database-backed boards, and read-only default', async () => {
    for (const page of ['/', '/boards', '/boards/tech', '/boards/tech/new', '/rules', '/about', '/js/forum.js', '/locales/zh-CN.json']) {
      const response = await worker.fetch(page);
      assert.equal(response.status, 200, page);
      assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
      assert.match(response.headers.get('Content-Type'), /html|javascript|json/);
    }
    for (const page of ['/missing', '/boards/missing', '/threads/99999']) {
      assert.equal((await worker.fetch(page)).status, 404, page);
    }
    const { data } = await result(worker, '/api/boards');
    assert.deepEqual(data.boards.map(row => row.slug), ['general', 'tech', 'ai', 'pol', 'art', 'projects', 'meta']);
    const denied = await post(worker, 'Test');
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'posting_disabled');
    assert.equal((await worker.fetch(sessionRoute)).status, 404);
    await result(worker, '/api/admin', 403);
    await result(worker, `${board}?page=11`, 400);
    await result(worker, `${board}?page=1&page=2`, 400);
  });

  await worker.stop();
  worker = undefined;
  const migration = readFileSync(new URL('../migrations/0001_forum.sql', import.meta.url), 'utf8');
  const trigger = migration.slice(migration.indexOf('CREATE TRIGGER threads_posting_budget'));
  const fixture = join(directory, 'seed.sql');
  writeFileSync(fixture, `
    DROP TRIGGER threads_posting_budget;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
    INSERT INTO threads (board_id, content, created_at, last_activity_at, ownership_token_hash)
    SELECT (SELECT id FROM boards WHERE slug = 'general'), 'Fixture ' || i,
      '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'fixture' FROM n;
    UPDATE threads SET last_activity_at = '2020-01-02T00:00:00.000Z' WHERE id = 1;
    INSERT INTO replies (thread_id, content, ownership_token_hash) VALUES (2, 'Fixture reply', 'fixture');
    UPDATE threads SET last_activity_at = '2020-01-01T00:00:00.000Z' WHERE id = 2;
    DELETE FROM posting_budget;
    ${trigger}
  `);
  run('d1', 'execute', 'DB', '--local', '--persist-to', state, '--file', fixture);
  worker = await start(state, 'testing', key);

  await t.test('owner session is short-lived, signed, and required for writes', async () => {
    const bare = await worker.fetch(sessionRoute);
    assert.equal(bare.status, 401);
    assert.match(bare.headers.get('WWW-Authenticate'), /^Basic /);
    const signIn = (password, headers = {}) => worker.fetch(sessionRoute, {
      redirect: 'manual',
      headers: { Authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}`, ...headers },
    });
    assert.equal((await signIn('wrong')).status, 401);
    assert.equal((await signIn(key, { 'Sec-Fetch-Site': 'cross-site' })).status, 404);
    const session = await signIn(key);
    assert.equal(session.status, 303);
    assert.equal(session.headers.get('Location'), '/boards');
    const setCookie = session.headers.get('Set-Cookie');
    assert.match(setCookie, /^__Host-orfrums-owner=.*; Max-Age=1800; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    worker.cookie = setCookie.split(';')[0];
    assert.equal((await post(worker, 'Test', { cookie: '' })).status, 403);
    assert.equal((await post(worker, 'Test', { cookie: '', headers: { Authorization: `Bearer ${key}` } })).status, 403);
    assert.equal((await post(worker, 'Test', { cookie: worker.cookie.replace(/.$/, value => value === '0' ? '1' : '0') })).status, 403);
    const expired = Math.floor(Date.now() / 1000) - 1;
    const signature = createHmac('sha256', key).update(`orfrums-owner-posting:v1:${worker.origin}:${expired}`).digest('hex');
    assert.equal((await post(worker, 'Test', { cookie: `__Host-orfrums-owner=${expired}.${signature}` })).status, 403);
  });

  await t.test('authorized anonymous writes validate Unicode, origin, and request size', async () => {
    assert.equal((await post(worker, 'Test', { headers: { Origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await post(worker, '　\n ')).status, 400);
    assert.equal((await post(worker, '😀'.repeat(2001))).status, 400);
    assert.equal((await post(worker, 'a'.repeat(33000))).status, 413);
    assert.equal((await post(worker, 'Text', { title: 'a'.repeat(121) })).status, 400);
    assert.equal((await worker.fetch(board, {
      method: 'POST',
      headers: { Cookie: worker.cookie, Origin: worker.origin, 'Content-Type': 'application/json' },
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(18000).fill(32));
        controller.enqueue(new Uint8Array(18000).fill(32));
        controller.close();
      } }),
      duplex: 'half',
    })).status, 413);
  });

  let persisted;
  await t.test('concurrent inserts evict by activity and ID within the 120-thread cap', async () => {
    const before = (await result(worker, board)).data;
    assert.equal(before.threads[0].id, 1);
    assert.equal(before.threads[1].id, 120);
    assert.equal((await result(worker, '/api/threads/2')).data.reply_count, 1);
    const special = "<b>plain</b> | O’Reilly | ' -- https://example.org/path";
    const responses = await Promise.all([post(worker, special), post(worker, '😀'.repeat(2000))]);
    for (const response of responses) assert.equal(response.status, 201, await response.clone().text());
    const created = await Promise.all(responses.map(response => response.json()));
    persisted = created[0].data.id;
    assert.deepEqual(Object.keys(created[0].data), ['id']);
    const detail = (await result(worker, `/api/threads/${persisted}`)).data;
    assert.equal(detail.content, special);
    assert.equal('ownership_token_hash' in detail, false);
    await result(worker, '/api/threads/2', 404);
    await result(worker, '/api/threads/3', 404);

    const ids = new Set();
    for (let page = 1; page <= 10; page++) {
      const { data } = await result(worker, `${board}?page=${page}`);
      assert.equal(data.threads.length, 12);
      assert.equal(data.pages, 10);
      assert.equal(data.total, 120);
      for (const thread of data.threads) ids.add(thread.id);
    }
    assert.equal(ids.size, 120);
    assert(ids.has(1) && ids.has(4) && ids.has(persisted));
  });

  await t.test('rate limit rejects excess writes', async () => {
    const remaining = 60000 - Date.now() % 60000;
    if (remaining < 3000) await delay(remaining + 50);
    const attempts = await Promise.all(Array.from({ length: 12 }, () => post(worker, 'Rate limit fixture')));
    assert(attempts.some(response => response.status === 201));
    const limited = attempts.filter(response => response.status === 429);
    assert(limited.length >= 2);
    assert.equal(limited[0].headers.get('Retry-After'), '60');
  });

  await worker.stop();
  worker = undefined;
  const integrity = join(directory, 'integrity.sql');
  writeFileSync(integrity, "SELECT COUNT(*) AS orphan_count FROM replies LEFT JOIN threads ON threads.id = replies.thread_id WHERE threads.id IS NULL;");
  const output = execFileSync(process.execPath, [cli, 'd1', 'execute', 'DB', '--local', '--persist-to',
    state, '--file', integrity, '--json'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(JSON.parse(output)[0].results[0].orphan_count, 0);

  worker = await start(state, 'closed', key);
  await t.test('threads persist across restarts', async () => {
    const detail = await result(worker, `/api/threads/${persisted}`);
    assert.equal(detail.data.id, persisted);
    assert.equal((await result(worker, board)).data.total, 120);
  });
});

test('public and invalid modes, plus testing without a configured secret', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'orfrums-modes-'));
  let worker;
  t.after(async () => {
    await worker?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  run('d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', directory);
  worker = await start(directory, 'invalid', key);
  const invalid = await post(worker, 'Invalid mode');
  assert.equal(invalid.status, 403);
  assert.equal((await invalid.json()).error.code, 'posting_disabled');
  await worker.stop();

  worker = await start(directory, 'testing');
  const unavailable = await post(worker, 'Missing secret');
  assert.equal(unavailable.status, 403);
  assert.equal((await unavailable.json()).error.code, 'posting_unavailable');
  assert.equal((await worker.fetch(sessionRoute)).status, 404);
  await worker.stop();

  worker = await start(directory, 'public', key);
  assert.equal((await worker.fetch(sessionRoute)).status, 404);
  assert.equal((await post(worker, 'Cross-origin', { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await post(worker, '😀'.repeat(2001))).status, 400);
  assert.equal((await result(worker, board)).data.total, 0);
  const created = await post(worker, 'Public mode fixture');
  assert.equal(created.status, 201);
  const { data } = await created.json();
  const listed = (await result(worker, board)).data.threads;
  assert.equal(listed[0].id, data.id);
  assert.equal(listed[0].excerpt, 'Public mode fixture');
});

test('reply creation, OP proof, replay, paging, bumping and locking', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'orfrums-replies-'));
  let worker;
  t.after(async () => {
    await worker?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  run('d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', directory);
  const seed = join(directory, 'replies.sql');
  const token = randomBytes(32);
  const hash = createHash('sha256').update(token).digest('hex');
  writeFileSync(seed, `
    INSERT INTO threads (board_id, content, created_at, last_activity_at, status, ownership_token_hash)
    SELECT id, 'old', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'normal', '${hash}'
    FROM boards WHERE slug='general';
    INSERT INTO threads (board_id, content, status, ownership_token_hash)
    SELECT id, 'locked', 'locked', 'fixture' FROM boards WHERE slug='general';
    DELETE FROM posting_budget;
    INSERT INTO replies (thread_id, content, ownership_token_hash)
    SELECT 1, 'seed', 'fixture' FROM json_each('[1,2,3,4,5,6,7,8,9]');
    DELETE FROM posting_budget;
    INSERT INTO replies (thread_id, content, ownership_token_hash)
    SELECT 1, 'seed', 'fixture' FROM json_each('[10,11]');
    DELETE FROM posting_budget;
    UPDATE threads SET last_activity_at='2020-01-01T00:00:00.000Z' WHERE id=1;
  `);
  run('d1', 'execute', 'DB', '--local', '--persist-to', directory, '--file', seed);
  worker = await start(directory, 'testing', key, 13);
  const session = await worker.fetch(sessionRoute, {
    redirect: 'manual',
    headers: { Authorization: `Basic ${Buffer.from(`owner:${key}`).toString('base64')}` },
  });
  assert.equal(session.status, 303);
  const cookie = session.headers.get('Set-Cookie').split(';')[0];
  const endpoint = '/api/threads/1/replies';
  const send = (content, { requestId = randomUUID(), owner, authorized = true, path = endpoint } = {}) => worker.fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: worker.origin,
      ...(authorized ? { Cookie: cookie } : {}), ...(owner ? { 'X-Thread-Ownership': owner } : {}),
    },
    body: JSON.stringify({ content, request_id: requestId, is_op: 1 }),
  });
  const before = (await result(worker, '/api/threads/1')).data.last_activity_at;
  assert.equal((await result(worker, board)).data.threads[0].id, 2);
  assert.equal((await send('Guest', { authorized: false })).status, 403);
  assert.equal((await send('　 ')).status, 400);
  assert.equal((await send('😀'.repeat(2001))).status, 400);
  assert.equal((await send('Locked', { path: '/api/threads/2/replies' })).status, 409);
  assert.equal((await result(worker, '/api/threads/1')).data.last_activity_at, before);
  const requestId = randomUUID();
  const duplicate = await Promise.all([send('>>t1', { requestId, owner: token.toString('hex') }), send('>>t1', { requestId, owner: token.toString('hex') })]);
  assert.deepEqual(duplicate.map(response => response.status).sort(), [200, 201]);
  const [first, replay] = await Promise.all(duplicate.map(response => response.json()));
  assert.deepEqual(first.data, replay.data);
  assert.equal(first.data.is_op, 1);
  const bumped = (await result(worker, '/api/threads/1')).data.last_activity_at;
  assert(bumped > before);
  assert.equal((await result(worker, board)).data.threads[0].id, 1);
  assert.equal((await send('>>t1', { requestId })).status, 200);
  assert.equal((await send('Changed content', { requestId })).status, 409);
  assert.equal((await result(worker, '/api/threads/1')).data.last_activity_at, bumped);
  const contenders = await Promise.all([send('😀'.repeat(2000), { owner: hash }), send('Last slot', { owner: hash })]);
  assert.deepEqual(contenders.map(r => r.status).sort(), [201, 409]);
  const last = (await contenders.find(r => r.status === 201).json()).data;
  assert.equal(last.is_op, 0);
  const page = (await result(worker, endpoint)).data;
  assert.equal(page.replies.length, 12);
  assert.equal(page.total, 13);
  assert.equal(page.pages, 2);
  assert.equal((await result(worker, '/api/threads/1')).data.reply_count, 13);
  const target = (await result(worker, `${endpoint}?target=${last.id}`)).data;
  assert.equal(target.page, 2);
  assert.deepEqual(target.replies, [last]);
  assert.equal((await result(worker, `${endpoint}?target=9999`)).data.target_missing, true);
});

test('moderation authentication, case timeline, reports, safe hiding, and retention', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'orfrums-moderation-'));
  const adminKey = randomBytes(32).toString('hex');
  const token = randomBytes(32);
  const hash = createHash('sha256').update(token).digest('hex');
  let worker;
  t.after(async () => {
    await worker?.stop();
    rmSync(directory,{recursive:true,force:true});
  });
  run('d1','migrations','apply','DB','--local','--persist-to',directory);
  const seed = join(directory,'seed.sql');
  writeFileSync(seed,`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<6)
    INSERT INTO threads(board_id,title,content,ownership_token_hash)
    SELECT (SELECT id FROM boards WHERE slug='general'),'Fixture '||i,'Private fixture '||i,'${hash}' FROM n;
    INSERT INTO replies(thread_id,content,ownership_token_hash) VALUES(3,'Fixture reply','${hash}');
    DELETE FROM posting_budget;
  `);
  run('d1','execute','DB','--local','--persist-to',directory,'--file',seed);
  worker = await start(directory,'testing',key,300,adminKey);
  let adminCookie;
  const request = (path, body, {method='POST', cookie, owner, origin=worker.origin}={}) =>
    worker.fetch(path,{method,headers:{'Content-Type':'application/json',Origin:origin,
      ...(cookie ? {Cookie:cookie} : {}), ...(owner ? {'X-Post-Ownership':owner} : {})},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})});
  const authenticate = async password => request('/api/admin/session',{password});
  const login = async () => {
    const response = await authenticate(adminKey);
    assert.equal(response.status,200);
    assert.match(response.headers.get('Set-Cookie'), /^__Host-orfrums-admin=.*HttpOnly; Secure; SameSite=Strict$/);
    return response.headers.get('Set-Cookie').split(';')[0];
  };
  const manage = body => request('/api/admin/cases',body,{cookie:adminCookie});
  const rule = { kind:'thread',rule:'TEST-ONLY',version:'fixture',reason:'This is a concrete test reason.',evidence:'PRIVATE evidence fixture.',
    summary:'This is a redacted test reason.',public_evidence:'Safe summary of test evidence.' };
  const open = async (id, action='start', extras={}) => {
    const response = await manage({...rule,action,id,...extras});
    assert.equal(response.status,201,await response.clone().text());
    return (await response.json()).data.id;
  };
  const response = (id, action, owner=token.toString('hex')) => request(`/api/moderation/${id}/response`,{
    response:action,content:'Author statement fixture.'
  },{owner});
  const state = async id => (await result(worker,`/api/moderation?case=${id}`)).data.rows[0];

  assert.equal((await worker.fetch('/api/admin/overview')).status,403);
  assert.equal((await authenticate(key)).status,403);
  adminCookie = await login();
  assert.equal((await request('/api/admin/cases',{...rule,id:1,action:'start'},{cookie:adminCookie,origin:'https://example.invalid'})).status,403);
  assert.equal((await manage({...rule,id:1,action:'start',reason:'违反规定'})).status,400);
  const appeal = await open(1);
  const pending = await state(appeal);
  assert.equal(Date.parse(pending.deadline_at)-Date.parse(pending.started_at),86400000);
  assert.equal((await result(worker,'/api/threads/1')).data.status,'under_review');
  assert.equal((await response(appeal,'appeal',hash)).status,403);
  assert.equal((await response(appeal,'appeal')).status,200);
  assert.equal((await state(appeal)).status,'pending_re_review');

  const admit = await open(2);
  assert.equal((await response(admit,'admit')).status,200);
  assert.equal((await result(worker,'/api/threads/2')).data.status,'locked');
  const posting = await worker.fetch(sessionRoute,{redirect:'manual',headers:{Authorization:`Basic ${Buffer.from(`owner:${key}`).toString('base64')}`}});
  const postingCookie = posting.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await worker.fetch('/api/admin/overview',{headers:{Cookie:postingCookie}})).status,403);
  const locked = await request('/api/threads/2/replies',{content:'Locked fixture',request_id:randomUUID()},{cookie:postingCookie});
  assert.equal(locked.status,409);
  assert.equal((await locked.json()).error.code,'thread_locked');

  const hiddenReply = await open(1,'hide',{kind:'reply',risk:'privacy'});
  assert.equal((await result(worker,'/api/threads/3/replies')).data.total,0);
  assert.equal((await state(hiddenReply)).summary,'');
  assert.equal((await manage({id:hiddenReply,action:'withdraw',reason:'The test risk was not present.',summary:'Test decision was withdrawn.'})).status,200);
  assert.equal((await result(worker,'/api/threads/3/replies')).data.total,1);

  const report = {kind:'thread',id:3,category:'spam',note:'PRIVATE report fixture.',request_id:randomUUID()};
  assert.equal((await request('/api/reports',report)).status,201);
  assert.equal((await request('/api/reports',{...report,request_id:randomUUID()})).status,200);
  assert.equal((await result(worker,'/api/threads/3')).data.status,'normal');
  assert.equal((await state(appeal)).evidence_summary,'Safe summary of test evidence.');
  const reportRows = async () => (await request('/api/admin/reports',undefined,{method:'GET',cookie:adminCookie})).json();
  const firstReport = (await reportRows()).data.rows[0].id;
  assert.equal((await request('/api/admin/reports',{id:firstReport,action:'dismiss'},{cookie:adminCookie})).status,200);
  assert.equal((await reportRows()).data.rows[0].outcome,'dismissed');
  assert.equal((await result(worker,'/api/threads/3')).data.status,'normal');
  assert.equal((await request('/api/reports',{...report,id:4,request_id:randomUUID()})).status,201);
  const secondReport = (await reportRows()).data.rows[0].id;
  assert.equal((await manage({...rule,action:'start',id:5,report_id:secondReport})).status,409);
  assert.equal((await reportRows()).data.rows[0].status,'pending');
  const reviewFromReport = await open(4,'start',{report_id:secondReport});
  assert.equal((await reportRows()).data.rows[0].outcome,'review_started');
  const events = (await result(worker,'/api/moderation')).data.rows;
  const event = events.find(row => row.case_id===reviewFromReport);
  const detail = (await result(worker,`/api/moderation?event=${event.id}`)).data.event;
  assert.deepEqual(detail,event);
  assert.equal(JSON.stringify(detail).includes('PRIVATE'),false);
  assert.equal((await worker.fetch(`/api/admin/log?event=${event.id}`)).status,403);
  assert.equal((await request('/api/reports',{...report,id:5,request_id:randomUUID()})).status,201);
  const handledReport = (await reportRows()).data.rows[0].id;
  assert.equal((await request('/api/admin/reports',{id:handledReport,action:'resolve'},{cookie:adminCookie})).status,200);
  assert.equal((await reportRows()).data.rows[0].outcome,'handled');


  const expire = reviewFromReport;
  const removed = await open(3,'purge',{risk:'legal_safety'});
  assert.equal((await state(removed)).status,'deleted');
  assert.equal((await worker.fetch('/threads/3')).status,404);
  assert.equal((await worker.fetch('/api/threads/3/replies')).status,404);
  const hidden = await open(6,'hide',{risk:'privacy'});
  assert.equal((await worker.fetch('/api/threads/6')).status,404);
  assert.equal((await worker.fetch('/api/threads/6/replies')).status,404);
  const expiredTarget = await open(5);
  const logs = JSON.stringify(await result(worker,'/api/moderation'));
  for (const privateData of ['PRIVATE evidence', 'PRIVATE report', 'Private fixture', hash, 'Author statement fixture.']) {
    assert.equal(logs.includes(privateData),false);
  }
  await worker.stop();
  worker = undefined;
  writeFileSync(seed,`
    UPDATE moderation_cases SET deadline_at='2020-01-01T00:00:00.000Z' WHERE id IN (${appeal},${expire});
    DELETE FROM threads WHERE id=5;
  `);
  run('d1','execute','DB','--local','--persist-to',directory,'--file',seed);
  worker = await start(directory,'testing',key,300,adminKey);
  assert.equal((await state(expire)).status,'locked');
  assert.equal((await state(expire)).action,'deadline_expired');
  assert.equal((await state(appeal)).status,'pending_re_review');
  assert.equal((await response(expiredTarget,'appeal')).status,200);
  assert.equal((await state(expiredTarget)).status,'pending_re_review');
  assert.equal((await worker.fetch('/api/threads/5')).status,404);
  assert.equal((await manage({id:appeal,action:'re_review',reason:'Further evaluation is required.',summary:'Review remains pending.'})).status,200);
  assert.equal((await state(appeal)).status,'pending_re_review');
  assert.equal((await manage({id:appeal,action:'withdraw',reason:'The test decision was incorrect.',summary:'The test decision was withdrawn.'})).status,200);
  assert.equal((await result(worker,'/api/threads/1')).data.status,'normal');
  const log = (await result(worker,'/api/moderation')).data.rows;
  assert.equal(log.filter(row=>row.case_id===expire && row.action==='deadline_expired').length,1);
  assert.equal((await request('/api/admin/settings',{key:'reply_limit',value:45},{cookie:adminCookie})).status,200);
  assert.equal((await result(worker,'/api/threads/1/replies')).data.limit,45);
  await worker.stop();
  worker = undefined;
  const moderationMigration = readFileSync(new URL('../migrations/0004_moderation.sql',import.meta.url),'utf8');
  const writeTrigger = moderationMigration.slice(
    moderationMigration.indexOf('CREATE TRIGGER threads_posting_budget'),
    moderationMigration.indexOf('DROP TRIGGER replies_posting_budget'),
  );
  writeFileSync(seed,`
    DROP TRIGGER threads_posting_budget;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<116)
    INSERT INTO threads(board_id,content,ownership_token_hash)
    SELECT (SELECT id FROM boards WHERE slug='general'),'Capacity fixture','fixture' FROM n;
    ${writeTrigger}
    UPDATE threads SET last_activity_at='2020-01-01T00:00:00.000Z' WHERE id=1;
    UPDATE threads SET last_activity_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 second') WHERE id=2;
    DELETE FROM posting_budget;
  `);
  run('d1','execute','DB','--local','--persist-to',directory,'--file',seed);
  worker = await start(directory,'testing',key,300,adminKey);
  const resumedPosting = await worker.fetch(sessionRoute,{redirect:'manual',headers:{Authorization:`Basic ${Buffer.from(`owner:${key}`).toString('base64')}`}});
  const raceCookie = resumedPosting.headers.get('Set-Cookie').split(';')[0];
  const lockTarget = 2;
  assert.equal((await manage({id:admit,action:'withdraw',reason:'This resets the test decision.',summary:'Reset test decision.'})).status,200);
  const openForLock = await open(lockTarget);
  const [review, reply, newer, lock, racingReply] = await Promise.all([
    manage({...rule,id:1,action:'start'}),
    request('/api/threads/1/replies',{content:'Eviction race fixture',request_id:randomUUID()},{cookie:raceCookie}),
    request(board,{content:'New capacity fixture'},{cookie:raceCookie}),
    response(openForLock,'admit'),
    request(`/api/threads/${lockTarget}/replies`,{content:'Lock race fixture',request_id:randomUUID()},{cookie:raceCookie}),
  ]);
  assert.equal(newer.status,201);
  assert.equal(lock.status,200);
  assert([201,409].includes(racingReply.status));
  assert([201,409].includes(review.status));
  assert([201,404].includes(reply.status));
  assert.equal((await result(worker,board)).data.total,119); // Includes 120 stored threads and one hidden thread.
  assert.equal((await result(worker,`/api/threads/${lockTarget}`)).data.status,'locked');
  const oldReply = await worker.fetch('/api/threads/1/replies');
  if (reply.status===201) assert.equal((await oldReply.json()).data.total,1);
  else assert.equal(oldReply.status,404);
  assert.equal((await request('/api/admin/session',undefined,{method:'DELETE',cookie:adminCookie})).status,200);
  assert.equal((await worker.fetch('/api/admin/overview',{headers:{Cookie:adminCookie}})).status,403);
});

test('draft rules are complete, versioned and unavailable as a normal review basis', async t => {
  const rules = JSON.parse(readFileSync(new URL('../public/rules/v1.0.json',import.meta.url),'utf8'));
  const ids = language => rules[language].chapters.flatMap(chapter => chapter.clauses.map(clause => clause.id));
  assert.equal(ids('zh-CN').length,71);
  assert.deepEqual(ids('zh-CN'),ids('en'));
  assert.equal(rules.en.effectiveDate,null);
  assert.match(rules.en.chapters[7].clauses.find(rule=>rule.id==='8.8').body,/remains to be determined/);
  assert.match(rules['zh-CN'].chapters[7].clauses.find(rule=>rule.id==='8.16').body,/另行制定/);
  const directory = mkdtempSync(join(tmpdir(),'orfrums-rules-'));
  let worker;
  t.after(async()=>{ await worker?.stop(); rmSync(directory,{recursive:true,force:true}); });
  run('d1','migrations','apply','DB','--local','--persist-to',directory);
  const adminKey = randomBytes(32).toString('hex');
  worker = await start(directory,'testing',key,300,adminKey);
  const session = await worker.fetch('/api/admin/session',{
    method:'POST', headers:{Origin:worker.origin,'Content-Type':'application/json'},
    body:JSON.stringify({password:adminKey}),
  });
  const cookie = session.headers.get('Set-Cookie').split(';')[0];
  const post = async rules => worker.fetch('/api/admin/cases',{
    method:'POST', headers:{Origin:worker.origin,Cookie:cookie,'Content-Type':'application/json'},
    body:JSON.stringify({kind:'thread',id:1,action:'start',rules,rule:'4.3',version:'v1.0',
      reason:'Specific verification reason.',evidence:'Evidence fixture.',
      summary:'Public verification summary.',public_evidence:'Public evidence summary.'}),
  });
  const unavailable = await post(['4.3']);
  assert.equal(unavailable.status,400);
  assert.equal((await unavailable.json()).error.code,'rules_not_effective');
  assert.equal((await post(['4.3','8.8'])).status,400);
  assert.equal((await result(worker,'/api/moderation')).data.rows.length,0);
});

test('admin authentication throttles parallel failures, rotates sessions and denies expired sessions', async t => {
  const directory = mkdtempSync(join(tmpdir(),'orfrums-admin-security-'));
  let worker;
  t.after(async()=>{ await worker?.stop(); rmSync(directory,{recursive:true,force:true}); });
  run('d1','migrations','apply','DB','--local','--persist-to',directory);
  const adminKey = randomBytes(32).toString('hex');
  worker = await start(directory,'testing',key,300,adminKey);
  const login = (password, cookie) => worker.fetch('/api/admin/session',{
    method:'POST',headers:{Origin:worker.origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
    body:JSON.stringify({password}),
  });
  const first = await login(adminKey);
  const cookie = first.headers.get('Set-Cookie').split(';')[0];
  assert.match(first.headers.get('Set-Cookie'),/Max-Age=28800/);
  const second = await login(adminKey,cookie);
  const secondCookie = second.headers.get('Set-Cookie').split(';')[0];
  assert.notEqual(cookie,secondCookie);
  assert.equal((await worker.fetch('/api/admin/session',{headers:{Cookie:cookie}})).status,403);
  const failures = await Promise.all(Array.from({length:7},()=>login('invalid-fixture')));
  assert.equal(failures.filter(r=>r.status===403).length,5);
  assert.equal(failures.filter(r=>r.status===429).length,2);
  assert.equal((await login(adminKey)).status,429);
  const page = await worker.fetch('/admin');
  assert.equal(page.headers.get('Cache-Control'),'no-store');
  assert.match(page.headers.get('Content-Security-Policy'),/frame-src https:\/\/challenges.cloudflare.com/);
  assert.equal((await worker.fetch('/privacy')).status,200);
  await worker.stop();
  worker = undefined;
  run('d1','execute','DB','--local','--persist-to',directory,'--command','UPDATE admin_sessions SET expires_at=unixepoch()-1');
  worker = await start(directory,'testing',key,300,adminKey);
  assert.equal((await worker.fetch('/api/admin/session',{headers:{Cookie:secondCookie}})).status,403);
});
