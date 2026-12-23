import { describe, it, expect } from 'vitest';
// @ts-ignore - node:sqlite types may lag the runtime (Node >= 22.5)
import { DatabaseSync } from 'node:sqlite';
import accounts from '../src/routes/accounts';

// D1 fake backed by a real SQLite database, so the aggregate SQL in the
// endpoint (datetime('now', '-N hours') buckets etc.) actually executes.
function createFakeDB() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE accounts (
      id INTEGER PRIMARY KEY, email TEXT, status TEXT DEFAULT 'active',
      updated_at TEXT
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  `);
  const db = {
    prepare: (sql: string) => ({
      params: [] as unknown[],
      bind(...params: unknown[]) {
        this.params = params;
        return this;
      },
      async first() {
        return sqlite.prepare(sql).get(...(this.params as any[])) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...(this.params as any[])) };
      },
    }),
  };
  return { db, sqlite };
}

// SQLite CURRENT_TIMESTAMP format (UTC), offset by the given hours from now.
function tsHoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3600_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
}

async function getStats(db: unknown) {
  const res = await accounts.request('/rotation-stats', {}, { DB: db } as any);
  return { res, body: (await res.json()) as any };
}

describe('GET /api/accounts/rotation-stats', () => {
  it('buckets accounts by updated_at age and status, with last-run settings', async () => {
    const { db, sqlite } = createFakeDB();
    const insert = sqlite.prepare(
      'INSERT INTO accounts (email, status, updated_at) VALUES (?, ?, ?)'
    );
    insert.run('a@outlook.com', 'active', tsHoursAgo(0.5)); // within 1h
    insert.run('b@outlook.com', 'active', tsHoursAgo(3)); // within 6h
    insert.run('c@outlook.com', 'error', tsHoursAgo(20)); // within 24h
    insert.run('d@outlook.com', 'active', tsHoursAgo(30)); // within 48h
    insert.run('e@outlook.com', 'active', tsHoursAgo(60)); // within 72h
    const oldest = tsHoursAgo(100);
    insert.run('f@outlook.com', 'error', oldest); // older
    insert.run('g@outlook.com', 'disabled', null); // never
    insert.run('h@outlook.com', 'active', ''); // never (empty)
    const lastRun = Date.now() - 30 * 60_000;
    const set = sqlite.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    set.run('token_refresh_enabled', '1');
    set.run('token_refresh_interval_hours', '1');
    set.run('token_refresh_batch', '40');
    set.run('token_refresh_last_run', String(lastRun));
    set.run('token_refresh_last_result', '刷新 18 个：成功 11，失败 7');

    const { res, body } = await getStats(db);
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    const d = body.data;
    expect(d.total).toBe(8);
    expect(d.active).toBe(5);
    expect(d.abnormal).toBe(2);
    expect(d.disabled).toBe(1);
    // Cumulative buckets
    expect(d.refreshed_within).toEqual({
      '1h': 1,
      '6h': 2,
      '24h': 3,
      '48h': 4,
      '72h': 5,
    });
    expect(d.older_or_never).toBe(3);
    expect(d.refreshed_within['72h'] + d.older_or_never).toBe(d.total);
    expect(d.oldest_updated_at).toBe(oldest);
    expect(d.newest_updated_at >= tsHoursAgo(0.6)).toBe(true);
    expect(d.last_run.at).toBe(new Date(lastRun).toISOString());
    expect(d.last_run.result).toContain('成功 11');
    expect(d.last_run.enabled).toBe(true);
    expect(d.last_run.interval_hours).toBe(1);
    expect(d.last_run.batch).toBe(40);
    expect(typeof d.generated_at).toBe('string');
  });

  it('handles an empty database and missing settings with defaults', async () => {
    const { db } = createFakeDB();
    const { res, body } = await getStats(db);
    expect(res.status).toBe(200);
    const d = body.data;
    expect(d.total).toBe(0);
    expect(d.active).toBe(0);
    expect(d.abnormal).toBe(0);
    expect(d.refreshed_within).toEqual({ '1h': 0, '6h': 0, '24h': 0, '48h': 0, '72h': 0 });
    expect(d.older_or_never).toBe(0);
    expect(d.oldest_updated_at).toBeNull();
    expect(d.newest_updated_at).toBeNull();
    expect(d.last_run.at).toBeNull();
    expect(d.last_run.result).toBeNull();
    expect(d.last_run.enabled).toBe(true); // default on unless explicitly '0'
    expect(d.last_run.batch).toBe(40);
  });
});
