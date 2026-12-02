import { limitClient, securitySettings, verifyTurnstile, type SecurityEnv } from './security';
import { error, HttpError, json, method, readJson } from './http';
import { moderationApi, settleReviews, effectiveSettings } from './moderation';
import { createReply, listReplies, replyLimit } from './replies';
import { hashOwnershipToken, isOwnershipHash } from './ownership';
import { createThread, getThread, listThreads, MAX_PAGES } from './threads';

import { hasOwnerSession, openOwnerSession, ownerSecret, securePostingUrl } from './owner-session';

type ForumEnv = Env & SecurityEnv & { OWNER_POSTING_SECRET?: string; ADMIN_SECRET?: string };

const headers = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

const slugPattern = '[a-z0-9][a-z0-9-]{0,63}';
const boardRoute = new RegExp(`^/api/boards/(${slugPattern})/threads$`);
const boardPage = new RegExp(`^/boards/(${slugPattern})(?:/(new))?$`);
const threadApi = /^\/api\/threads\/([1-9][0-9]*)$/;
const threadPage = /^\/threads\/([1-9][0-9]*)$/;
const publicBoards = 'slug, name_zh, name_en, description_zh, description_en';

async function readPost(request: Request, reply = false) {
  const body = await readJson(request);
  if (!body || typeof body.content !== 'string' || !body.content.isWellFormed() || body.content.includes('\0')) {
    throw new HttpError(400, 'invalid_content');
  }
  if (!body.content.trim()) throw new HttpError(400, 'invalid_content');
  if (Array.from(body.content).length > 2000) throw new HttpError(400, 'content_too_long');

  const ownershipHash = body.ownership_hash;
  if (ownershipHash !== undefined && !isOwnershipHash(ownershipHash)) throw new HttpError(400, 'invalid_ownership');
  if (reply) return { content: body.content.trim(), title: null, requestId: body.request_id, ownershipHash, verification: body.verification };
  const title = body.title ?? '';
  if (typeof title !== 'string' || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title) || Array.from(title).length > 120) {
    throw new HttpError(400, 'invalid_title');
  }
  return { title: title.trim() || null, content: body.content.trim(), ownershipHash, requestId: undefined, verification: body.verification };
}

function postingMode(value: unknown) {
  return value === 'testing' || value === 'public' ? value : 'closed';
}

async function authorizePost(request: Request, env: ForumEnv, url: URL) {
  const mode = postingMode((await effectiveSettings(env)).posting_mode);
  if (mode === 'closed' || !securePostingUrl(url)) throw new HttpError(403, 'posting_disabled');
  if (request.headers.get('Origin') !== url.origin) throw new HttpError(403, 'origin_denied');
  if (mode === 'public') return;
  const secret = ownerSecret(env.OWNER_POSTING_SECRET, url);
  if (!secret) throw new HttpError(403, 'posting_unavailable');
  if (!await hasOwnerSession(request, url.origin, secret)) throw new HttpError(403, 'posting_denied');
}

async function api(request: Request, env: ForumEnv, url: URL) {
  const { pathname } = url;
  if (pathname === '/api/security') {
    if (request.method !== 'GET') return method('GET');
    return json({ ok:true,data:securitySettings(env) });
  }
  const moderated = await moderationApi(request, env, url);
  if (moderated) return moderated;
  if (pathname === '/api/boards') {
    if (request.method !== 'GET') return method('GET');
    const { results } = await env.DB.prepare(`SELECT ${publicBoards} FROM boards ORDER BY display_order, slug`).all();
    return json({ ok: true, data: { boards: results } });
  }

  const board = pathname.match(boardRoute);
  if (board) {
    if (request.method !== 'GET' && request.method !== 'POST') return method('GET, POST');
    const posting = request.method === 'POST';
    if (posting) await authorizePost(request, env, url);
    const record = await env.DB.prepare(`SELECT id, ${publicBoards} FROM boards WHERE slug = ?`)
      .bind(board[1]).first<{ id: number } & Record<string, unknown>>();
    if (!record) return error(404, 'board_not_found');
    const { id, ...publicBoard } = record;
    if (posting) {
      const { title, content, ownershipHash, verification } = await readPost(request);
      await verifyTurnstile(env,url,'thread',verification);
      await limitClient(request,env,url,'thread');
      const thread = await createThread(env.DB, id, title, content, ownershipHash);
      if (!thread) throw new Error('Missing inserted thread');
      return json({ ok: true, data: thread }, 201, { Location: `/threads/${thread.id}` });
    }
    const pages = url.searchParams.getAll('page');
    const page = pages[0] ?? '1';
    if (pages.length > 1 || !/^[1-9][0-9]?$/.test(page) || Number(page) > MAX_PAGES) return error(400, 'invalid_page');
    return json({ ok: true, data: { board: publicBoard, ...await listThreads(env.DB, id, Number(page)) } });
  }

  const replies = pathname.match(/^\/api\/threads\/([1-9][0-9]*)\/replies$/);
  if (replies) {
    const id = Number(replies[1]);
    if (!Number.isSafeInteger(id)) return error(400, 'invalid_id');
    if (request.method === 'GET') {
      const pages = url.searchParams.getAll('page');
      const targets = url.searchParams.getAll('target');
      const page = Number(pages[0] ?? '1');
      const target = targets.length ? Number(targets[0]) : null;
      if (pages.length > 1 || (pages.length && !/^[1-9][0-9]*$/.test(pages[0])) || page > 84) return error(400, 'invalid_page');
      if (targets.length > 1 || (target !== null && (!/^[1-9][0-9]*$/.test(targets[0]) || !Number.isSafeInteger(target)))) return error(400, 'invalid_id');
      const data = await listReplies(env.DB, id, page, target);
      return data ? json({ ok: true, data: { ...data, limit: replyLimit((await effectiveSettings(env)).reply_limit) } }) : error(404, 'thread_not_found');
    }
    if (request.method !== 'POST') return method('GET, POST');
    await authorizePost(request, env, url);
    const { content, requestId, ownershipHash, verification } = await readPost(request, true);
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) return error(400, 'invalid_request_id');
    await verifyTurnstile(env,url,'reply',verification);
    await limitClient(request,env,url,'reply');
    const ownerHash = await hashOwnershipToken(request.headers.get('X-Thread-Ownership'));
    const { inserted, existing, status } = await createReply(env.DB, id, content, requestId, replyLimit((await effectiveSettings(env)).reply_limit), ownerHash, ownershipHash);
    if (!status) return error(404, 'thread_not_found');
    if (inserted) return json({ ok: true, data: inserted }, 201);
    if (existing) return existing.content === content ? json({ ok: true, data: existing }) : error(409, 'request_conflict');
    return error(409, status === 'locked' ? 'thread_locked' : 'reply_limit');
  }

  const thread = pathname.match(threadApi);
  if (thread) {
    if (request.method !== 'GET') return method('GET');
    const id = Number(thread[1]);
    if (!Number.isSafeInteger(id)) return error(400, 'invalid_id');
    const record = await getThread(env.DB, id);
    return record ? json({ ok: true, data: record }) : error(404, 'thread_not_found');
  }
  return error(404, 'not_found');
}

async function page(request: Request, env: ForumEnv, url: URL) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return method('GET, HEAD');
  if (/^\/(css|js|locales|rules)\//.test(url.pathname)) return env.ASSETS.fetch(request);

  const board = url.pathname.match(boardPage);
  const thread = url.pathname.match(threadPage);
  let exists = ['/', '/boards', '/rules', '/about', '/admin', '/moderation', '/report', '/privacy'].includes(url.pathname);
  if (board) {
    exists = Boolean(await env.DB.prepare('SELECT 1 FROM boards WHERE slug = ?').bind(board[1]).first());
  } else if (thread && Number.isSafeInteger(Number(thread[1]))) {
    exists = Boolean(await env.DB.prepare('SELECT 1 FROM visible_threads WHERE id = ?').bind(Number(thread[1])).first());
  }
  const asset = await env.ASSETS.fetch(new Request(new URL('/', url), { method: request.method }));
  return new Response(asset.body, {
    status: exists ? asset.status : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': url.pathname === '/admin' || thread ? 'no-store' : 'no-cache' },
  });
}

export default {
  async scheduled(_event, env) {
    await settleReviews(env.DB, true);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    let response;
    try {
      if (isApi && url.pathname !== '/api/boards' && url.pathname !== '/api/security') await settleReviews(env.DB);
      response = await (url.pathname === '/_owner/test-session'
        ? openOwnerSession(request, url, postingMode((await effectiveSettings(env)).posting_mode) === 'testing'
          ? ownerSecret(env.OWNER_POSTING_SECRET, url) : undefined)
        : isApi ? api(request, env, url) : page(request, env, url));
    } catch (cause) {
      if (cause instanceof HttpError) {
        response = error(cause.status, cause.message, cause.headers);
      } else if (cause instanceof Error && cause.message.includes('posting_budget_exceeded')) {
        response = error(429, 'rate_limited', { 'Retry-After': '60' });
      } else {
        response = isApi ? error(500, 'server_error') : new Response('Orfrums · Service unavailable', { status: 500 });
      }
    }
    const secured = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) secured.headers.set(name, value);
    return secured;
  },
} satisfies ExportedHandler<ForumEnv>;
