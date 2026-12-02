const hex256 = /^[a-f0-9]{64}$/;

export function isOwnershipHash(value: unknown): value is string {
  return typeof value === 'string' && hex256.test(value);
}

export async function hashOwnershipToken(token: string | null) {
  if (!isOwnershipHash(token)) return null;
  const bytes = Uint8Array.from(token.match(/../g)!, byte => Number.parseInt(byte, 16));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function freshOwnershipHash() {
  const token = crypto.getRandomValues(new Uint8Array(32));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', token));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
