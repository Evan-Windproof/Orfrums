const BODY_LIMIT = 32768;

export class HttpError extends Error {
  constructor(readonly status: number, code: string, readonly headers?: Record<string,string>) { super(code); }
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...extra } });
}

export function error(status: number, code: string, extra?: Record<string, string>) {
  return json({ ok: false, error: { code } }, status, extra);
}

export function method(allow: string) {
  return error(405, 'method_not_allowed', { Allow: allow });
}

export async function readJson(request: Request) {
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
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_json');
  return body as Record<string, unknown>;
}
