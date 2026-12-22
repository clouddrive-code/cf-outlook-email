import { describe, it, expect } from 'vitest';
import accounts from '../src/routes/accounts';

// Minimal in-memory D1 fake that actually executes the two statements the
// delete-abnormal endpoint issues, so the test verifies rows removed and
// the reported count rather than just mocking return values.
function createFakeDB() {
  const state = {
    accounts: [
      { id: 1, email: 'ok@outlook.com', status: 'active' },
      { id: 2, email: 'bad1@outlook.com', status: 'error' },
      { id: 3, email: 'bad2@outlook.com', status: 'error' },
      { id: 4, email: 'off@outlook.com', status: 'disabled' },
    ],
    account_tags: [
      { account_id: 1, tag_id: 10 },
      { account_id: 2, tag_id: 10 },
      { account_id: 3, tag_id: 11 },
    ],
  };

  function exec(sql: string) {
    if (/DELETE FROM account_tags/.test(sql)) {
      const errorIds = new Set(
        state.accounts.filter((a) => a.status === 'error').map((a) => a.id)
      );
      const before = state.account_tags.length;
      state.account_tags = state.account_tags.filter((t) => !errorIds.has(t.account_id));
      return { meta: { changes: before - state.account_tags.length } };
    }
    if (/DELETE FROM accounts WHERE status = 'error'/.test(sql)) {
      const before = state.accounts.length;
      state.accounts = state.accounts.filter((a) => a.status !== 'error');
      return { meta: { changes: before - state.accounts.length } };
    }
    throw new Error(`unexpected SQL in fake DB: ${sql}`);
  }

  const db = {
    prepare: (sql: string) => ({
      bind: () => ({ sql }),
      sql,
    }),
    batch: async (stmts: { sql: string }[]) => stmts.map((s) => exec(s.sql)),
  };
  return { db, state };
}

describe('POST /api/accounts/delete-abnormal', () => {
  it('deletes only error accounts (and their tags) and returns the count', async () => {
    const { db, state } = createFakeDB();
    const res = await accounts.request(
      '/delete-abnormal',
      { method: 'POST' },
      { DB: db } as any
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ deleted: 2 });
    expect(body.message).toBe('已删除 2 个异常账号');
    expect(state.accounts.map((a) => a.id)).toEqual([1, 4]);
    expect(state.account_tags).toEqual([{ account_id: 1, tag_id: 10 }]);
  });

  it('returns deleted: 0 when there are no abnormal accounts', async () => {
    const { db, state } = createFakeDB();
    state.accounts = state.accounts.filter((a) => a.status !== 'error');
    const res = await accounts.request(
      '/delete-abnormal',
      { method: 'POST' },
      { DB: db } as any
    );
    const body = (await res.json()) as any;
    expect(body.data).toEqual({ deleted: 0 });
    expect(state.accounts).toHaveLength(2);
  });
});
