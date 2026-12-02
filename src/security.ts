import { HttpError } from './http';

export type SecurityEnv = {
  DB: D1Database;
  TURNSTILE_MODE?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  RATE_LIMIT_SECRET?: string;
};

export const ratePolicy = {
  thread: 60,
  reply: 15,
  report: 60,
  adminFailures: 5,
  adminFailureWindow: 900,
  adminSession: 28800,
};

type WriteAction = 'thread' | 'reply' | 'report';
type TurnstileAction = WriteAction | 'admin_login';

const turnstileOrigin = 'https://challenges.cloudflare.com';
const encoder = new TextEncoder();

export function securitySettings(env: SecurityEnv) {
  const required = env.TURNSTILE_MODE !== 'off';
  return { required, siteKey: required && env.TURNSTILE_SECRET ? env.TURNSTILE_SITE_KEY ?? null : null };
}

export async function verifyTurnstile(env: SecurityEnv, url: URL, action: TurnstileAction, token: unknown, send = fetch) {
  const { required, siteKey } = securitySettings(env);
  if (!required) return;
  if (!siteKey || !env.TURNSTILE_SECRET) throw new HttpError(503, 'verification_unavailable');
  if (typeof token !== 'string' || token.length < 1 || token.length > 2048 || !token.trim()) {
    throw new HttpError(400, 'verification_required');
  }
  let verdict: { success?: boolean; hostname?: string; action?: string };
  try {
    const response = await send(turnstileOrigin + '/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Siteverify unavailable');
    verdict = await response.json();
    if (!verdict || typeof verdict !== 'object') throw new Error('Invalid verification result');
  } catch {
    throw new HttpError(503, 'verification_unavailable');
  }
  if (verdict.success !== true || verdict.hostname !== url.hostname || verdict.action !== action) {
    throw new HttpError(403, 'verification_failed');
  }
}

export async function limitClient(request: Request, env: SecurityEnv, url: URL, action: WriteAction) {
  // Wrangler loopback is used for local development. Public requests need Cloudflare edge metadata.
  if (['127.0.0.1','localhost','[::1]'].includes(url.hostname) && !env.RATE_LIMIT_SECRET) return;
  const address = request.cf ? request.headers.get('CF-Connecting-IP') : null;
  if (!address || !env.RATE_LIMIT_SECRET || env.RATE_LIMIT_SECRET.length < 32) {
    throw new HttpError(503, 'protection_unavailable');
  }
  const seconds = ratePolicy[action];
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.RATE_LIMIT_SECRET), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode('orfrums:rate:v1:' + action + ':' + address));
  const id = Array.from(new Uint8Array(digest), byte=>byte.toString(16).padStart(2,'0')).join('');
  const reservation = await env.DB.prepare(`INSERT INTO client_limits(id,expires_at) VALUES (?,unixepoch()+?)
    ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at WHERE client_limits.expires_at<=unixepoch()
    RETURNING expires_at`).bind(id,seconds).first();
  if (!reservation) throw new HttpError(429,'rate_limited',{'Retry-After':String(seconds)});
}
