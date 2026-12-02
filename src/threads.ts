import { freshOwnershipHash } from './ownership';

export const PAGE_SIZE = 12;
export const MAX_PAGES = 10;

const publicFields = `t.id, t.title, t.created_at, t.last_activity_at, COALESCE(t.moderation_state,t.status) AS status,
  (SELECT COUNT(*) FROM visible_replies WHERE thread_id = t.id) AS reply_count`;

export async function listThreads(db: D1Database, boardId: number, page: number) {
  // The total and rows share one database snapshot.
  const [total, threads] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT COUNT(*) AS total FROM visible_threads WHERE board_id = ?').bind(boardId),
    db.prepare(`SELECT ${publicFields}, substr(t.content, 1, 240) AS excerpt,
      length(t.content) > 240 AS truncated FROM visible_threads t WHERE t.board_id = ?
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
    FROM visible_threads t JOIN boards b ON b.id = t.board_id WHERE t.id = ?`).bind(id).first();
}

export async function createThread(db: D1Database, boardId: number, title: string | null, content: string, ownershipHash?: string) {
  return db.prepare(`INSERT INTO threads (board_id, title, content, ownership_token_hash)
    VALUES (?, ?, ?, ?) RETURNING id`).bind(boardId, title, content, ownershipHash ?? await freshOwnershipHash()).first<{ id: number }>();
}
