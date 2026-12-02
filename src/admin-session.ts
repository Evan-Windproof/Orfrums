import { error, HttpError, json, method, readJson } from './http';
import { ownerSecret, securePostingUrl } from './owner-session';

const name = '__Host-orfrums-admin';
const encoder = new TextEncoder();

async function digest(value: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

export function sameOrigin(request: Request, url: URL) {
  if (!securePostingUrl(url) || request.headers.get('Origin') !== url.origin) throw new HttpError(403, 'origin_denied');
}

export async function takeBudget(db: D1Database, name: string, limit: number) {
  return db.prepare(`INSERT INTO moderation_budgets(name,window,used) VALUES(?,unixepoch()/60,1)
    ON CONFLICT(name) DO UPDATE SET used=CASE WHEN window=excluded.window THEN used+1 ELSE 1 END,window=excluded.window
    WHERE window!=excluded.window OR used < ? RETURNING used`).bind(name,limit).first();
}

function secretFor(env: AdminEnv, url: URL) {
  const secret = ownerSecret(env.ADMIN_SECRET, url);
  return secret && secret !== env.OWNER_POSTING_SECRET ? secret : undefined;
}

type AdminEnv = { DB: D1Database; ADMIN_SECRET?: string; OWNER_POSTING_SECRET?: string };

async function sessionHash(request: Request, env: AdminEnv, url: URL) {
  const secret = secretFor(env, url);
  const tokens = (request.headers.get('Cookie') ?? '').split(';').map(v => v.trim()).filter(v => v.startsWith(name + '='));
  const token = tokens.length === 1 ? tokens[0].slice(name.length + 1) : '';
  return secret && /^[a-f0-9]{64}$/.test(token) ? hex(await digest(secret + ':' + token)) : null;
}

export async function requireAdmin(request: Request, env: AdminEnv, url: URL) {
  const hash = await sessionHash(request,env,url);
  if (!hash || !await env.DB.prepare('SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires_at>unixepoch()').bind(hash).first()) {
    throw new HttpError(403,'admin_denied');
  }
  return hash;
}

export async function adminSession(request: Request, env: AdminEnv, url: URL) {
  if (request.method === 'GET') {
    await requireAdmin(request,env,url);
    return json({ ok:true, data:{ authenticated:true } });
  }
  if (request.method !== 'POST' && request.method !== 'DELETE') return method('GET, POST, DELETE');
  sameOrigin(request,url);
  const cookie = (value: string, max: number) => ({'Set-Cookie':`${name}=${value}; Path=/; Max-Age=${max}; HttpOnly; Secure; SameSite=Strict`});
  if (request.method === 'DELETE') {
    const hash = await requireAdmin(request,env,url);
    await env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash=?').bind(hash).run();
    return json({ ok:true, data:{} },200,cookie('',0));
  }
  const secret = secretFor(env,url);
  if (!secret) return error(503,'admin_unconfigured');
  if (!await takeBudget(env.DB,'admin_login',8)) return error(429,'rate_limited',{'Retry-After':'60'});
  const body = await readJson(request);
  if (typeof body.password !== 'string' || body.password.length > 128 ||
      !crypto.subtle.timingSafeEqual(await digest(secret),await digest(body.password))) return error(403,'admin_denied');
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const hash = hex(await digest(secret + ':' + token));
  await env.DB.prepare('INSERT INTO admin_sessions(token_hash,expires_at) VALUES(?,unixepoch()+1800)').bind(hash).run();
  return json({ ok:true, data:{} },200,cookie(token,1800));
}
