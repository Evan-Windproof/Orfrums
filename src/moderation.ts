import { limitClient, verifyTurnstile, type SecurityEnv } from './security';
import { activeRuleIds, rulesVersion } from './rules';
import { adminSession, requireAdmin, sameOrigin, takeBudget } from './admin-session';
import { error, HttpError, json, method, readJson } from './http';
import { hashOwnershipToken } from './ownership';

type ModerationEnv = Env & SecurityEnv & { ADMIN_SECRET?: string; OWNER_POSTING_SECRET?: string };
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const categories = ['promotion','spam','harassment','privacy','danger','other'];
const risks = ['privacy','threat','child_safety','malware','legal_safety'];
const tables = { thread: 'threads', reply: 'replies' } as const;
const visible = { thread: 'visible_threads', reply: 'visible_replies' } as const;
type Target = keyof typeof tables;

function kind(value: unknown): Target {
  if (value !== 'thread' && value !== 'reply') throw new HttpError(400,'invalid_target');
  return value;
}

function number(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new HttpError(400,'invalid_id');
  return n;
}

function field(value: unknown, min = 1, max = 2000) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') ||
      Array.from(value.trim()).length < min || Array.from(value).length > max) throw new HttpError(400,'invalid_fields');
  return value.trim();
}

function identifier(value: unknown) {
  const text = field(value,1,60);
  if (!/^[a-zA-Z0-9._-]+$/.test(text)) throw new HttpError(400,'invalid_fields');
  return text;
}

function specific(value: unknown) {
  const text = field(value,12);
  const compact = text.toLowerCase().replace(/[\s\p{P}]/gu,'');
  if (/^(违反规定|管理员决定|违规|violatesrules|admindecision|rulesviolation)+$/.test(compact)) throw new HttpError(400,'invalid_fields');
  return text;
}

export async function effectiveSettings(env: ModerationEnv) {
  const { results } = await env.DB.prepare('SELECT key,value FROM site_settings').all<{key:string;value:string}>();
  return {
    posting_mode: String(env.POSTING_MODE ?? 'closed'), reply_limit: String(env.REPLY_LIMIT ?? '300'),
    write_limit: '10', reply_write_limit:'30', report_limit: '20', retention_days: '30',
    ...Object.fromEntries(results.map(row => [row.key,row.value])),
  };
}

export async function settleReviews(db: D1Database, maintenance = false) {
  const overdue = db.prepare(`UPDATE moderation_cases SET status='locked', finalized_at=${now},
    action='deadline_expired', action_reason='' WHERE status='under_review' AND deadline_at<=${now}`);
  if (!maintenance) {
    if (await db.prepare(`SELECT 1 FROM moderation_cases WHERE status='under_review' AND deadline_at<=${now} LIMIT 1`).first()) await overdue.run();
    return;
  }
  await db.batch([overdue,db.prepare('DELETE FROM admin_sessions WHERE expires_at<=unixepoch()'),
    db.prepare('DELETE FROM client_limits WHERE expires_at<=unixepoch()'),
    db.prepare("DELETE FROM moderation_budgets WHERE name IN ('admin_login','reports') AND window < unixepoch()/60-15"),
    db.prepare("DELETE FROM moderation_budgets WHERE name='admin_failures' AND window <= unixepoch()"),
    db.prepare(`DELETE FROM moderation_cases WHERE target_gone_at IS NOT NULL AND target_gone_at <=
      strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || COALESCE((SELECT value FROM site_settings WHERE key='retention_days'),'30') || ' days')`),
    db.prepare(`DELETE FROM reports WHERE status='resolved' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`)]);
}

const publicCase = `id,target_kind,target_id,thread_id,rule,rule_version,status,emergency,started_at,deadline_at,finalized_at,
  response_kind,CASE WHEN emergency=0 THEN public_evidence ELSE '' END AS evidence_summary,CASE WHEN emergency=0 THEN public_summary ELSE '' END AS summary,
  CASE WHEN emergency=0 THEN action_reason ELSE '' END AS current_summary,action,target_gone_at`;

function eventDetail(db: D1Database, value: string | null) {
  return db.prepare(`SELECT id,case_id,target_kind,target_id,rule,rule_version,status,action,summary,started_at,finalized_at,created_at
    FROM moderation_events WHERE id=?`).bind(number(value)).first();
}

async function listPublic(db: D1Database, url: URL) {
  if (url.searchParams.has('event')) {
    const event = await eventDetail(db, url.searchParams.get('event'));
    return event ? json({ok:true,data:{event}}) : error(404,'not_found');
  }
  const before = url.searchParams.has('before') ? number(url.searchParams.get('before')) : Number.MAX_SAFE_INTEGER;
  const thread = url.searchParams.has('thread') ? number(url.searchParams.get('thread')) : null;
  const caseId = url.searchParams.has('case') ? number(url.searchParams.get('case')) : null;
  const statement = thread !== null || caseId !== null
    ? db.prepare(`SELECT ${publicCase} FROM moderation_cases WHERE
        id<? AND ((? IS NOT NULL AND id=?) OR (? IS NOT NULL AND thread_id=? AND status NOT IN ('withdrawn','deleted')))
        ORDER BY id DESC LIMIT 51`).bind(before,caseId,caseId,thread,thread)
    : db.prepare(`SELECT id,case_id,target_kind,target_id,rule,rule_version,status,action,summary,started_at,finalized_at,created_at
      FROM moderation_events WHERE id<? ORDER BY id DESC LIMIT 51`).bind(before);
  const { results } = await statement.all<{id:number}>();
  return json({ok:true,data:{rows:results.slice(0,50),next:results.length>50 ? results[49].id : null,server_now:Date.now()}});
}

async function report(request: Request, env: ModerationEnv, url: URL) {
  if (request.method !== 'POST') return method('POST');
  sameOrigin(request,url);
  const body = await readJson(request);
  const type = kind(body.kind);
  const id = number(body.id);
  const category = field(body.category,1,30);
  if (!categories.includes(category)) throw new HttpError(400,'invalid_fields');
  const note = field(body.note ?? '',0);
  const requestId = field(body.request_id,36,36);
  if (!/^[a-f0-9-]{36}$/.test(requestId)) throw new HttpError(400,'invalid_fields');
  await verifyTurnstile(env,url,'report',body.verification);
  await limitClient(request,env,url,'report');
  if (!await takeBudget(env.DB,'reports',Number((await effectiveSettings(env)).report_limit))) return error(429,'rate_limited',{'Retry-After':'60'});
  const [insert, target] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO reports(target_kind,target_id,category,note,request_id)
      SELECT ?,?,?,?,? FROM ${visible[type]} WHERE id=? AND NOT EXISTS (
        SELECT 1 FROM reports WHERE request_id=? OR (target_kind=? AND target_id=? AND category=? AND note=?
          AND created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')))
      RETURNING id`).bind(type,id,category,note,requestId,id,requestId,type,id,category,note),
    env.DB.prepare(`SELECT id FROM ${visible[type]} WHERE id=?`).bind(id),
  ]);
  if (!target.results.length) return error(404,'invalid_target');
  return json({ok:true,data:{}},insert.results.length ? 201 : 200);
}

async function respond(request: Request, env: ModerationEnv, url: URL,id: number) {
  if (request.method !== 'POST') return method('POST');
  sameOrigin(request,url);
  const body = await readJson(request);
  if (body.response !== 'admit' && body.response !== 'appeal') throw new HttpError(400,'invalid_fields');
  const hash = await hashOwnershipToken(request.headers.get('X-Post-Ownership'));
  if (!hash) return error(403,'ownership_denied');
  const admit = body.response === 'admit';
  const content = field(body.content ?? '',admit ? 0 : 1);
  const row = await env.DB.prepare(`UPDATE moderation_cases SET response_kind=?,response_body=?,responded_at=${now},
    status=?,finalized_at=${admit ? now : 'NULL'},action=?, action_reason=''
    WHERE id=? AND owner_hash=? AND response_kind IS NULL AND
      ((status='under_review' AND deadline_at>${now}) OR status='hidden')
    RETURNING id`).bind(body.response,content,admit ? 'locked' : 'pending_re_review',admit ? 'author_admitted' : 'author_appealed',id,hash).first();
  return row ? json({ok:true,data:row}) : error(403,'ownership_or_state');
}

async function startCase(env: ModerationEnv, body: Record<string,unknown>, url: URL) {
  const type = kind(body.kind);
  const id = number(body.id);
  const urgent = body.action === 'hide' || body.action === 'purge';
  let rule: string;
  let version: string;
  if (urgent) {
    rule = identifier(body.rule);
    version = identifier(body.version);
  } else {
    const testMode = url.hostname === '127.0.0.1' && env.POSTING_MODE === 'testing' &&
      body.rule === 'TEST-ONLY' && body.version === 'fixture';
    const selected = testMode ? ['TEST-ONLY'] : body.rules;
    const active = testMode ? ['TEST-ONLY'] : activeRuleIds();
    if (!Array.isArray(selected) || selected.length === 0 || selected.length > 20 ||
        selected.some(id => typeof id !== 'string' || !active.includes(id)) ||
        new Set(selected).size !== selected.length) throw new HttpError(400,'rules_not_effective');
    rule = selected.join(',');
    version = testMode ? 'fixture' : rulesVersion;
  }
  const reason = specific(body.reason);
  const evidence = field(body.evidence);
  const reportId = body.report_id == null ? null : number(body.report_id);
  if (reportId !== null && body.action !== 'start') throw new HttpError(400,'invalid_fields');
  const risk = urgent ? field(body.risk,1,30) : '';
  if (urgent && !risks.includes(risk)) throw new HttpError(400,'invalid_fields');
  // Emergency cases publish only the category. For an immediate purge, never retain the evidence or free text.
  const summary = urgent ? risk : specific(body.summary);
  const publicEvidence = urgent ? '' : field(body.public_evidence);
  const purge = body.action === 'purge';
  const status = purge ? 'deleted' : urgent ? 'hidden' : 'under_review';
  const action = purge ? 'emergency_deleted' : urgent ? 'emergency_hidden' : 'review_started';
  if (urgent) {
    const updated = await env.DB.prepare(`UPDATE moderation_cases SET
      status=?, emergency=1, action=?, action_reason=?, action_detail=?,
      finalized_at=${purge ? now : 'NULL'}, rule=?, rule_version=?, reason=?, evidence=?, public_summary=?,
      owner_hash=CASE WHEN ?=1 THEN NULL ELSE owner_hash END
      WHERE target_kind=? AND target_id=? AND status IN ('under_review','pending_re_review','locked','hidden')
        AND target_gone_at IS NULL RETURNING id`)
      .bind(status,action,risk,reason,rule,version,reason,purge?'':evidence,risk,purge?1:0,type,id).first();
    if (updated) return json({ok:true,data:updated},201);
  }
  const table = tables[type];
  const row = await env.DB.prepare(`INSERT INTO moderation_cases(target_kind,target_id,thread_id,owner_hash,
    status,emergency,rule,rule_version,reason,evidence,public_summary,public_evidence,action,finalized_at,report_id)
    SELECT ?,id,${type === 'thread' ? 'id' : 'thread_id'},${purge ? 'NULL' : 'ownership_token_hash'},?,?,?,?,?,?,?,?,?,${purge ? now : 'NULL'}
    , ?
    FROM ${table} WHERE id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM reports WHERE id=? AND target_kind=? AND target_id=? AND status='pending')) AND COALESCE(moderation_state,${type==='thread' ? 'status' : "'normal'"})='normal'
    RETURNING id`).bind(type,status,urgent?1:0,rule,version,reason,purge?'':evidence,summary,publicEvidence,action,reportId,id,reportId,reportId,type,id).first<{id:number}>();
  if (!row) return error(409,'invalid_state');
  return json({ok:true,data:row},201);
}

async function changeCase(env: ModerationEnv, body: Record<string,unknown>) {
  const id = number(body.id);
  const reason = specific(body.reason);
  const action = body.action;
  const summary = body.summary ? specific(body.summary) : null;
  const decision = action === 'withdraw' ? ['withdrawn',"'under_review','pending_re_review','locked','hidden'"] :
    action === 're_review' ? ['pending_re_review',"'pending_re_review'"] :
    action === 'delete' ? ['deleted',"'locked','hidden'"] : null;
  if (!decision) throw new HttpError(400,'invalid_fields');
  const [status, allowed] = decision;
  const row = await env.DB.prepare(`UPDATE moderation_cases
    SET status=?,action=?,action_reason=CASE WHEN emergency=1 THEN '' ELSE ? END, action_detail=?,
      finalized_at=${action === 're_review' ? 'NULL' : now},
      reason=CASE WHEN emergency=1 AND ?='deleted' THEN '' ELSE reason END,
      evidence=CASE WHEN emergency=1 AND ?='deleted' THEN '' ELSE evidence END
    WHERE id=? AND status IN (${allowed}) AND (emergency=1 OR ? IS NOT NULL) RETURNING id`).bind(status,action,summary,reason,status,status,id,summary).first();
  return row ? json({ok:true,data:row}) : error(409,'invalid_state');
}

async function admin(request: Request,env: ModerationEnv,url: URL) {
  const section = url.pathname.slice('/api/admin/'.length);
  if (section === 'session') return adminSession(request,env,url);
  await requireAdmin(request,env,url);
  const db = env.DB;
  if (request.method === 'GET') {
    const before = url.searchParams.has('before') ? number(url.searchParams.get('before')) : Number.MAX_SAFE_INTEGER;
    if (section === 'overview') {
      const [totals, boards] = await db.batch([
        db.prepare(`SELECT (SELECT COUNT(*) FROM threads) AS threads,(SELECT COUNT(*) FROM replies) AS replies,
          (SELECT COUNT(*) FROM reports WHERE status='pending') AS reports,
          (SELECT COUNT(*) FROM moderation_cases WHERE status='under_review') AS reviews,
          (SELECT COUNT(*) FROM moderation_cases WHERE status='pending_re_review') AS re_reviews,
          (SELECT COUNT(*) FROM threads WHERE COALESCE(moderation_state,status)='locked') AS locked`),
        db.prepare('SELECT b.slug,COUNT(t.id) AS threads FROM boards b LEFT JOIN threads t ON b.id=t.board_id GROUP BY b.id ORDER BY b.display_order'),
      ]);
      return json({ok:true,data:{totals:totals.results[0],boards:boards.results,settings:await effectiveSettings(env)}});
    }
    if (section === 'target') {
      const type = kind(url.searchParams.get('kind'));
      const id = number(url.searchParams.get('id'));
      const row = await db.prepare(`SELECT id,${type==='thread'?'id':'thread_id'} AS thread_id,content FROM ${tables[type]} WHERE id=?`).bind(id).first();
      return row ? json({ok:true,data:row}) : error(404,'invalid_target');
    }
    if (section === 'log' && url.searchParams.has('event')) {
      const event = await eventDetail(db,url.searchParams.get('event'));
      return event ? json({ok:true,data:{event}}) : error(404,'not_found');
    }
    if (section === 'settings') return json({ok:true,data:await effectiveSettings(env)});
    const queries: Record<string,string> = {
      threads: "SELECT t.id,t.board_id,t.title,COALESCE(t.moderation_state,t.status) AS status,t.created_at,(SELECT MAX(id) FROM moderation_cases c WHERE c.target_kind='thread' AND c.target_id=t.id AND c.status IN ('locked','hidden')) AS active_case FROM threads t",
      replies: "SELECT r.id,r.thread_id,COALESCE(r.moderation_state,'normal') AS status,r.created_at,(SELECT MAX(id) FROM moderation_cases c WHERE c.target_kind='reply' AND c.target_id=r.id AND c.status IN ('locked','hidden')) AS active_case FROM replies r",
      reports: 'SELECT id,target_kind,target_id,category,note,status,outcome,created_at FROM reports',
      cases: 'SELECT id,target_kind,target_id,thread_id,status,rule,rule_version,reason,evidence,public_summary,started_at,deadline_at,response_kind,response_body,action,action_reason,action_detail FROM moderation_cases',
      log: 'SELECT * FROM moderation_events',
    };
    if (!Object.hasOwn(queries,section)) return error(404,'not_found');
    const target = section === 'cases' && url.searchParams.has('target');
    const query = queries[section]+' WHERE id<?'+(target?' AND target_kind=? AND target_id=?':'')+' ORDER BY id DESC LIMIT 51';
    const { results } = await db.prepare(query).bind(...(target ? [before,kind(url.searchParams.get('kind')),number(url.searchParams.get('target'))] : [before])).all<{id:number}>();
    return json({ok:true,data:{rows:results.slice(0,50),next:results.length>50?results[49].id:null}});
  }
  if (request.method !== 'POST') return method('GET, POST');
  sameOrigin(request,url);
  const body = await readJson(request);
  if (section === 'cases') {
    return ['start','hide','purge'].includes(String(body.action)) ? startCase(env,body,url) : changeCase(env,body);
  }
  if (section === 'reports') {
    const id = number(body.id);
    const outcome = body.action === 'dismiss' ? 'dismissed' : body.action == null || body.action === 'resolve' ? 'handled' : null;
    if (!outcome) return error(400,'invalid_fields');
    const result = await db.batch([
      db.prepare("UPDATE reports SET status='resolved',outcome=? WHERE id=? AND status='pending'").bind(outcome,id),
      db.prepare("INSERT INTO moderation_events(status,action,summary) SELECT 'resolved',?,'' WHERE changes()=1")
        .bind(outcome==='dismissed'?'report_dismissed':'report_resolved'),
    ]);
    return result[0].meta.changes ? json({ok:true,data:{}}) : error(409,'invalid_state');
  }
  if (section === 'settings') {
    const key = field(body.key,1,30);
    const limits: Record<string,number> = { reply_limit:1000, write_limit:60, reply_write_limit:120, report_limit:120, retention_days:365 };
    const value = key === 'posting_mode' && ['closed','testing','public'].includes(String(body.value))
      ? String(body.value) : Object.hasOwn(limits,key) ? String(number(body.value,limits[key])) : null;
    if (value === null) return error(400,'invalid_fields');
    await db.prepare('INSERT INTO site_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key,value).run();
    return json({ok:true,data:{}});
  }
  return error(404,'not_found');
}

export async function moderationApi(request: Request,env: ModerationEnv,url: URL) {
  if (url.pathname.startsWith('/api/admin/') || url.pathname === '/api/admin') return admin(request,env,url);
  if (url.pathname === '/api/reports') return report(request,env,url);
  if (url.pathname === '/api/moderation') return request.method === 'GET' ? listPublic(env.DB,url) : method('GET');
  const match = url.pathname.match(/^\/api\/moderation\/([1-9][0-9]*)\/response$/);
  if (match) return respond(request,env,url,number(match[1]));
  return null;
}
