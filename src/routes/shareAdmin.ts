import { Hono } from 'hono';
import type { AccountRow, Env } from '../types';
import { batchRun, chunk, first, query, run } from '../db';
import { badRequest, notFound, ok } from '../response';
import { hashShareToken } from '../utils/crypto';

const shareAdmin = new Hono<{ Bindings: Env }>();

function createToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}


// POST /api/share-links/batch { ids: number[] } - generate/regenerate share
// links for many accounts at once. Capped at 100 ids per call (the frontend
// chunks larger selections); unknown ids are reported back as skipped
// instead of failing the whole batch. MUST be registered before /:id.
export const SHARE_LINK_BATCH_MAX = 100;

shareAdmin.post('/batch', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown };
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return badRequest('请选择账号');
  }
  const ids = [...new Set(body.ids.filter((id): id is number =>
    Number.isInteger(id) && (id as number) >= 1))];
  if (ids.length === 0) return badRequest('请选择账号');
  if (ids.length > SHARE_LINK_BATCH_MAX) {
    return badRequest(`单次最多生成 ${SHARE_LINK_BATCH_MAX} 个收码链接，请分批选择`);
  }

  const accounts: { id: number; email: string }[] = [];
  for (const part of chunk(ids, 100)) {
    accounts.push(...await query<{ id: number; email: string }>(
      c.env.DB,
      `SELECT id, email FROM accounts WHERE id IN (${part.map(() => '?').join(',')})`,
      part
    ));
  }
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const found = ids.filter((id) => byId.has(id));
  const skipped = ids.filter((id) => !byId.has(id));

  const origin = new URL(c.req.url).origin;
  const links = await Promise.all(found.map(async (id) => {
    const token = createToken();
    return { id, email: byId.get(id)!.email, url: `${origin}/s/${token}`, tokenHash: await hashShareToken(token) };
  }));

  await batchRun(c.env.DB, links.map((l) => ({
    sql: `INSERT INTO account_share_links (account_id, token_hash)
          VALUES (?, ?)
          ON CONFLICT(account_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = CURRENT_TIMESTAMP`,
    params: [l.id, l.tokenHash],
  })));

  return ok(
    { links: links.map(({ id, email, url }) => ({ id, email, url })), skipped },
    `已生成 ${links.length} 个收码链接`
  );
});

shareAdmin.post('/:id', async (c) => {
  const accountId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isInteger(accountId) || accountId < 1) return notFound('账号不存在');
  const account = await first<AccountRow>(c.env.DB, 'SELECT * FROM accounts WHERE id = ?', [accountId]);
  if (!account) return notFound('账号不存在');

  const token = createToken();
  await run(
    c.env.DB,
    `INSERT INTO account_share_links (account_id, token_hash)
     VALUES (?, ?)
     ON CONFLICT(account_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = CURRENT_TIMESTAMP`,
    [accountId, await hashShareToken(token)]
  );
  return ok({ url: `${new URL(c.req.url).origin}/s/${token}` }, '收码链接已生成');
});

shareAdmin.delete('/:id', async (c) => {
  const accountId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isInteger(accountId) || accountId < 1) return notFound('账号不存在');
  const account = await first<AccountRow>(c.env.DB, 'SELECT id FROM accounts WHERE id = ?', [accountId]);
  if (!account) return notFound('账号不存在');
  await run(c.env.DB, 'DELETE FROM account_share_links WHERE account_id = ?', [accountId]);
  return ok(null, '收码链接已禁用');
});

export default shareAdmin;
