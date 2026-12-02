import { createReply, listReplies, replyLimit } from './replies';
import { hashOwnershipToken, isOwnershipHash } from './ownership';
import { createThread, getThread, listThreads, MAX_PAGES } from './threads';

import { hasOwnerSession, openOwnerSession, ownerSecret, securePostingUrl } from './owner-session';

type ForumEnv = Env & { OWNER_POSTING_SECRET?: string };

const headers = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

const BODY_LIMIT = 32768;
const slugPattern = '[a-z0-9][a-z0-9-]{0,63}';
const boardRoute = new RegExp(`^/api/boards/(${slugPattern})/threads$`);
const boardPage = new RegExp(`^/boards/(${slugPattern})(?:/(new))?$`);
const threadApi = /^\/api\/threads\/([1-9][0-9]*)$/;
const threadPage = /^\/threads\/([1-9][0-9]*)$/;
const publicBoards = 'slug, name_zh, name_en, description_zh, description_en';

class HttpError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...extra } });
}

function error(status: number, code: string, extra?: Record<string, string>) {
  return json({ ok: false, error: { code } }, status, extra);
}

function method(allow: string) {
  return error(405, 'method_not_allowed', { Allow: allow });
}

async function readPost(request: Request, reply = false) {
  const media = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (media !== 'application/json') throw new HttpError(415, 'json_required');
  if (Number(request.headers.get('Content-Length')) > BODY_LIMIT) throw new HttpError(413, 'request_too_large');
  if (!request.body) throw new HttpError(400, 'invalid_json');

  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let raw = '';
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        await reader.cancel();
        throw new HttpError(413, 'request_too_large');
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } catch (cause) {
    if (cause instanceof HttpError) throw cause;
    throw new HttpError(400, 'invalid_json');
  } finally {
    reader.releaseLock();
  }

  let body;
  try { body = JSON.parse(raw); }
  catch { throw new HttpError(400, 'invalid_json'); }
  if (!body || typeof body.content !== 'string' || !body.content.isWellFormed() || body.content.includes('\0')) {
    throw new HttpError(400, 'invalid_content');
  }
  if (!body.content.trim()) throw new HttpError(400, 'invalid_content');
  if (Array.from(body.content).length > 2000) throw new HttpError(400, 'content_too_long');

  if (reply) return { content: body.content.trim(), title: null, requestId: body.request_id, ownershipHash: undefined };
  const ownershipHash = body.ownership_hash;
  if (ownershipHash !== undefined && !isOwnershipHash(ownershipHash)) throw new HttpError(400, 'invalid_ownership');
  const title = body.title ?? '';
  if (typeof title !== 'string' || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title) || Array.from(title).length > 120) {
    throw new HttpError(400, 'invalid_title');
  }
  return { title: title.trim() || null, content: body.content.trim(), ownershipHash, requestId: undefined };
}

function postingMode(value: unknown) {
  return value === 'testing' || value === 'public' ? value : 'closed';
}

async function authorizePost(request: Request, env: ForumEnv, url: URL) {
  const mode = postingMode(env.POSTING_MODE);
  if (mode === 'closed' || !securePostingUrl(url)) throw new HttpError(403, 'posting_disabled');
  if (request.headers.get('Origin') !== url.origin) throw new HttpError(403, 'origin_denied');
  if (mode === 'public') return;
  const secret = ownerSecret(env.OWNER_POSTING_SECRET, url);
  if (!secret) throw new HttpError(403, 'posting_unavailable');
  if (!await hasOwnerSession(request, url.origin, secret)) throw new HttpError(403, 'posting_denied');
}

async function api(request: Request, env: ForumEnv, url: URL) {
  const { pathname } = url;
  if (/^\/api\/(admin|moderation)(\/|$)/.test(pathname)) return error(403, 'admin_denied');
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
      const { title, content, ownershipHash } = await readPost(request);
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
      return data ? json({ ok: true, data: { ...data, limit: replyLimit(env.REPLY_LIMIT) } }) : error(404, 'thread_not_found');
    }
    if (request.method !== 'POST') return method('GET, POST');
    await authorizePost(request, env, url);
    const { content, requestId } = await readPost(request, true);
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) return error(400, 'invalid_request_id');
    const ownerHash = await hashOwnershipToken(request.headers.get('X-Thread-Ownership'));
    const { inserted, existing, status } = await createReply(env.DB, id, content, requestId, replyLimit(env.REPLY_LIMIT), ownerHash);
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
  if (/^\/(css|js|locales)\//.test(url.pathname)) return env.ASSETS.fetch(request);

  const board = url.pathname.match(boardPage);
  const thread = url.pathname.match(threadPage);
  let exists = ['/', '/boards', '/rules', '/about'].includes(url.pathname);
  if (board) {
    exists = Boolean(await env.DB.prepare('SELECT 1 FROM boards WHERE slug = ?').bind(board[1]).first());
  } else if (thread && Number.isSafeInteger(Number(thread[1]))) {
    exists = Boolean(await env.DB.prepare('SELECT 1 FROM threads WHERE id = ?').bind(Number(thread[1])).first());
  }
  const asset = await env.ASSETS.fetch(new Request(new URL('/', url), { method: request.method }));
  return new Response(asset.body, {
    status: exists ? asset.status : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    let response;
    try {
      response = await (url.pathname === '/_owner/test-session'
        ? openOwnerSession(request, url, postingMode(env.POSTING_MODE) === 'testing'
          ? ownerSecret(env.OWNER_POSTING_SECRET, url) : undefined)
        : isApi ? api(request, env, url) : page(request, env, url));
    } catch (cause) {
      if (cause instanceof HttpError) {
        response = error(cause.status, cause.message);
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
