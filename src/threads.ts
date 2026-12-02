export const PAGE_SIZE = 12;
export const MAX_PAGES = 10;

const publicFields = `t.id, t.title, t.created_at, t.last_activity_at, t.status,
  (SELECT COUNT(*) FROM replies WHERE thread_id = t.id) AS reply_count`;

export async function listThreads(db: D1Database, boardId: number, page: number) {
  // The total and rows share one database snapshot.
  const [total, threads] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT COUNT(*) AS total FROM threads WHERE board_id = ?').bind(boardId),
    db.prepare(`SELECT ${publicFields}, substr(t.content, 1, 240) AS excerpt,
      length(t.content) > 240 AS truncated FROM threads t WHERE t.board_id = ?
      ORDER BY t.last_activity_at DESC, t.id DESC LIMIT ? OFFSET ?`)
      .bind(boardId, PAGE_SIZE, (page - 1) * PAGE_SIZE),
  ]);
  return {
    threads: threads.results,
    page,
    pages: Math.max(1, Math.ceil(Number(total.results[0].total) / PAGE_SIZE)),
    total: Number(total.results[0].total),
  };
}

export async function getThread(db: D1Database, id: number) {
  return db.prepare(`SELECT ${publicFields}, t.content, b.slug AS board_slug
    FROM threads t JOIN boards b ON b.id = t.board_id WHERE t.id = ?`).bind(id).first();
}

export async function createThread(db: D1Database, boardId: number, title: string | null, content: string) {
  const token = crypto.getRandomValues(new Uint8Array(32));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', token));
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return db.prepare(`INSERT INTO threads (board_id, title, content, ownership_token_hash)
    VALUES (?, ?, ?, ?) RETURNING id`).bind(boardId, title, content, hash).first<{ id: number }>();
}

// A future reply handler can bind this statement inside the same D1 batch as its insert.
export function touchThread(db: D1Database, id: number) {
  return db.prepare(`UPDATE threads SET last_activity_at = MAX(last_activity_at,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE id = ?`).bind(id);
}
