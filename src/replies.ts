import { freshOwnershipHash } from './ownership';
import { PAGE_SIZE } from './threads';

const publicFields = 'id, content, created_at, is_op, moderation_state';

export function replyLimit(value: unknown) {
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= 1000 ? limit : 300;
}

export async function listReplies(db: D1Database, threadId: number, page: number, target: number | null) {
  // The ordered IDs resolve same-thread references, including across page boundaries.
  const [thread, ids, replies] = await db.batch<Record<string, unknown>>([
    db.prepare('SELECT id, COALESCE(moderation_state,status) AS status FROM visible_threads WHERE id = ?').bind(threadId),
    db.prepare('SELECT id FROM visible_replies WHERE thread_id = ? ORDER BY created_at, id').bind(threadId),
    db.prepare(`SELECT ${publicFields} FROM visible_replies WHERE thread_id = ?
      ORDER BY created_at, id LIMIT ? OFFSET (
        SELECT CASE WHEN ? IS NULL THEN ? ELSE
          COALESCE((SELECT (COUNT(*) / ?) * ? FROM visible_replies earlier
            WHERE earlier.thread_id = target.thread_id AND
              (earlier.created_at, earlier.id) < (target.created_at, target.id)), 0)
        END FROM (SELECT 1) LEFT JOIN visible_replies target ON target.thread_id = ? AND target.id = ?
      )`).bind(threadId, PAGE_SIZE, target, (page - 1) * PAGE_SIZE, PAGE_SIZE, PAGE_SIZE, threadId, target),
  ]);
  if (!thread.results.length) return null;
  const replyIds = ids.results.map(row => Number(row.id));
  const index = target === null ? -1 : replyIds.indexOf(target);
  return {
    replies: replies.results, reply_ids: replyIds, total: replyIds.length,
    status: thread.results[0].status,
    page: target === null ? page : index < 0 ? 1 : Math.floor(index / PAGE_SIZE) + 1,
    pages: Math.max(1, Math.ceil(replyIds.length / PAGE_SIZE)),
    target_missing: target !== null && index < 0,
  };
}

export async function createReply(db: D1Database, threadId: number, content: string, requestId: string, limit: number, ownerHash: string | null, replyHash?: string) {
  const [insert, existing, thread] = await db.batch<Record<string, unknown>>([
    db.prepare(`INSERT INTO replies (thread_id, content, ownership_token_hash, request_id, is_op)
      SELECT t.id, ?, ?, ?, COALESCE(t.ownership_token_hash = ?, 0) FROM visible_threads t
      WHERE t.id = ? AND COALESCE(t.moderation_state,t.status) != 'locked'
        AND NOT EXISTS (SELECT 1 FROM replies WHERE thread_id = t.id AND request_id = ?)
        AND (SELECT COUNT(*) FROM replies WHERE thread_id = t.id) < ?
      RETURNING ${publicFields}`).bind(content, replyHash ?? await freshOwnershipHash(), requestId, ownerHash, threadId, requestId, limit),
    db.prepare(`SELECT ${publicFields} FROM visible_replies WHERE thread_id = ? AND request_id = ?`).bind(threadId, requestId),
    db.prepare('SELECT COALESCE(moderation_state,status) AS status FROM visible_threads WHERE id = ?').bind(threadId),
  ]);
  return { inserted: insert.results[0], existing: existing.results[0], status: thread.results[0]?.status };
}
