import { describe, it, expect } from 'vitest';
import shareAdmin from '../src/routes/shareAdmin';
import { hashShareToken } from '../src/utils/crypto';

// In-memory D1 fake executing just the statements the batch endpoint issues:
// SELECT id, email ... WHERE id IN (...) and the share-link upserts (batch).
function createFakeDB() {
  const accounts = [
    { id: 1, email: 'a@outlook.com' },
    { id: 2, email: 'b@outlook.com' },
    { id: 3, email: 'c@outlook.com' },
  ];
  const links = new Map<number, string>(); // account_id -> token_hash

  const db = {
    prepare: (sql: string) => ({
      sql,
      params: [] as unknown[],
      bind(...params: unknown[]) {
        this.params = params;
        return this;
      },
      async all() {
        if (/SELECT id, email FROM accounts WHERE id IN/.test(sql)) {
          const ids = new Set(this.params as number[]);
          return { results: accounts.filter((a) => ids.has(a.id)) };
        }
        throw new Error(`unexpected SQL in fake DB: ${sql}`);
      },
    }),
    batch: async (stmts: { sql: string; params: unknown[] }[]) =>
      stmts.map((s) => {
        if (!/INSERT INTO account_share_links/.test(s.sql)) {
          throw new Error(`unexpected SQL in fake DB: ${s.sql}`);
        }
        links.set(s.params[0] as number, s.params[1] as string);
        return { meta: { changes: 1 } };
      }),
  };
  return { db, links };
}

async function postBatch(db: unknown, ids: unknown) {
  const res = await shareAdmin.request(
    '/batch',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    },
    { DB: db } as any
  );
  return { res, body: (await res.json()) as any };
}

describe('POST /api/share-links/batch', () => {
  it('generates links for selected accounts, stores only hashes, skips unknown ids', async () => {
    const { db, links } = createFakeDB();
    const { res, body } = await postBatch(db, [1, 3, 999, 1]); // dup + unknown
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.message).toBe('已生成 2 个收码链接');
    expect(body.data.skipped).toEqual([999]);
    expect(body.data.links.map((l: any) => l.id)).toEqual([1, 3]);
    expect(body.data.links.map((l: any) => l.email)).toEqual([
      'a@outlook.com',
      'c@outlook.com',
    ]);
    for (const l of body.data.links) {
      const token = new URL(l.url).pathname.split('/').pop()!;
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(links.get(l.id)).toBe(await hashShareToken(token));
      expect(links.get(l.id)).not.toBe(token);
    }
    // Untouched account gets no link
    expect(links.has(2)).toBe(false);
  });

  it('regenerating replaces the stored hash (old link invalidated)', async () => {
    const { db, links } = createFakeDB();
    await postBatch(db, [2]);
    const first = links.get(2);
    const { body } = await postBatch(db, [2]);
    expect(links.get(2)).not.toBe(first);
    const token = new URL(body.data.links[0].url).pathname.split('/').pop()!;
    expect(links.get(2)).toBe(await hashShareToken(token));
  });

  it('rejects empty/invalid selection and batches over the cap', async () => {
    const { db } = createFakeDB();
    expect((await postBatch(db, [])).res.status).toBe(400);
    expect((await postBatch(db, ['x', -1])).res.status).toBe(400);
    const over = await postBatch(db, Array.from({ length: 101 }, (_, i) => i + 1));
    expect(over.res.status).toBe(400);
    expect(over.body.error.message).toContain('100');
  });
});
