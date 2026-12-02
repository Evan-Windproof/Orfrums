const cookieName = '__Host-orfrums-owner';
const lifetimeSeconds = 30 * 60;
const encoder = new TextEncoder();

function now() {
  return Math.floor(Date.now() / 1000);
}

function message(origin: string, expires: number) {
  return encoder.encode(`orfrums-owner-posting:v1:${origin}:${expires}`);
}

function signingKey(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export function securePostingUrl(url: URL) {
  return url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

export function ownerSecret(value: string | undefined, url: URL) {
  if (!securePostingUrl(url)) return undefined;
  return value && /^[A-Za-z0-9_-]{32,128}$/.test(value) ? value : undefined;
}

async function correctPassword(request: Request, secret: string) {
  const authorization = request.headers.get('Authorization') ?? '';
  const match = authorization.match(/^Basic ([A-Za-z0-9+/=]{1,256})$/i);
  if (!match) return false;
  let credentials;
  try { credentials = atob(match[1]); } catch { return false; }
  const [expected, supplied] = await Promise.all(
    [`owner:${secret}`, credentials].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))),
  );
  return crypto.subtle.timingSafeEqual(expected, supplied);
}

export async function openOwnerSession(request: Request, url: URL, secret: string | undefined) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  const site = request.headers.get('Sec-Fetch-Site');
  if (!secret || (site && site !== 'none' && site !== 'same-origin')) {
    return new Response(null, { status: 404, headers });
  }
  if (request.method !== 'GET') {
    headers.set('Allow', 'GET');
    return new Response(null, { status: 405, headers });
  }
  if (!await correctPassword(request, secret)) {
    headers.set('WWW-Authenticate', 'Basic realm="Orfrums owner test", charset="UTF-8"');
    return new Response(null, { status: 401, headers });
  }
  const expires = now() + lifetimeSeconds;
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(secret), message(url.origin, expires)));
  const hex = Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('');
  headers.set('Set-Cookie', `${cookieName}=${expires}.${hex}; Max-Age=${lifetimeSeconds}; Path=/; Secure; HttpOnly; SameSite=Strict`);
  headers.set('Location', '/boards');
  return new Response(null, { status: 303, headers });
}

export async function hasOwnerSession(request: Request, origin: string, secret: string) {
  const cookies = (request.headers.get('Cookie') ?? '').split(';').map(cookie => cookie.trim());
  const sessions = cookies.filter(cookie => cookie.startsWith(`${cookieName}=`));
  if (sessions.length !== 1) return false;
  const match = sessions[0].slice(cookieName.length + 1).match(/^(\d{10})\.([a-f0-9]{64})$/);
  if (!match) return false;
  const expires = Number(match[1]);
  const current = now();
  if (expires <= current || expires > current + lifetimeSeconds) return false;
  const signature = Uint8Array.from(match[2].match(/../g)!, byte => Number.parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', await signingKey(secret), signature, message(origin, expires));
}
