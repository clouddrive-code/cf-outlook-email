import { describe, it, expect, vi, afterEach } from 'vitest';
import { runTokenRefresh } from '../src/cron';

afterEach(() => vi.unstubAllGlobals());

// Minimal fake D1: settings map + fixed account rows.
function fakeDb(settings: Record<string, string>, accounts: unknown[], cycle: { total: number; stale: number } = { total: 1, stale: 1 }) {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async first() {
              if (sql.includes('AS stale')) return cycle;
              if (sql.includes('FROM settings')) {
                const v = settings[params[0] as string];
                return v === undefined ? null : { value: v };
              }
              return null;
            },
            async all() {
              return { results: sql.includes('FROM accounts') ? accounts : [] };
            },
            async run() {
              if (sql.includes('INTO settings')) settings[params[0] as string] = params[1] as string;
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

const acc = {
  id: 1, email: 'a@outlook.com', client_id: 'cid', refresh_token: 'old',
  password: '', group_id: 1, remark: '', status: 'active',
  created_at: '', updated_at: '',
};

describe('runTokenRefresh defaults', () => {
  it('is enabled by default and force-refreshes via Microsoft, saving rotation', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ access_token: 'at', refresh_token: 'rotated' })
    );
    vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {};
    const summary = await runTokenRefresh({ DB: fakeDb(settings, [acc]) } as never);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summary).toContain('成功 1');
    expect(settings.token_refresh_last_run).toBeTruthy();
  });

  it('only skips when explicitly disabled with 0', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const summary = await runTokenRefresh(
      { DB: fakeDb({ token_refresh_enabled: '0' }, [acc]) } as never
    );
    expect(summary).toBe('skipped: disabled');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs on 30-min cron despite saved 1h interval', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ access_token: 'at', refresh_token: 'new' })
    );
    vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {
      token_refresh_interval_hours: '1',
      token_refresh_last_run: String(Date.now() - 30 * 60 * 1000),
    };
    const summary = await runTokenRefresh({ DB: fakeDb(settings, [acc]) } as never);
    expect(summary).toContain('成功 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('runTokenRefresh auto-slowdown after first full cycle', () => {
  const okFetch = () => vi.fn(async () => Response.json({ access_token: 'at', refresh_token: 'new' }));

  it('keeps 30-min pace while initial sweep is not done (stale > 0)', async () => {
    const fetchMock = okFetch(); vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {
      token_refresh_last_run: String(Date.now() - 30 * 60 * 1000),
    };
    const summary = await runTokenRefresh(
      { DB: fakeDb(settings, [acc], { total: 1905, stale: 500 }) } as never
    );
    expect(summary).toContain('成功 1');
    expect(settings.token_refresh_slow_mode).toBeUndefined();
  });

  it('latches slow mode and skips when full cycle done and last run <6h ago', async () => {
    const fetchMock = okFetch(); vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {
      token_refresh_last_run: String(Date.now() - 30 * 60 * 1000),
    };
    const summary = await runTokenRefresh(
      { DB: fakeDb(settings, [acc], { total: 1905, stale: 0 }) } as never
    );
    expect(summary).toBe('skipped: slow mode within 6h interval');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(settings.token_refresh_slow_mode).toBe('1');
  });

  it('runs in slow mode once last run is >=6h ago', async () => {
    const fetchMock = okFetch(); vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {
      token_refresh_slow_mode: '1',
      token_refresh_last_run: String(Date.now() - 6 * 3600 * 1000),
    };
    const summary = await runTokenRefresh(
      { DB: fakeDb(settings, [acc], { total: 1905, stale: 900 }) } as never
    );
    expect(summary).toContain('成功 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('slow latch persists as oldest ages past 72h (no oscillation back to fast)', async () => {
    const fetchMock = okFetch(); vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {
      token_refresh_slow_mode: '1',
      token_refresh_last_run: String(Date.now() - 2 * 3600 * 1000),
    };
    const summary = await runTokenRefresh(
      { DB: fakeDb(settings, [acc], { total: 1905, stale: 1200 }) } as never
    );
    expect(summary).toBe('skipped: slow mode within 6h interval');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not latch slow mode with zero accounts', async () => {
    const fetchMock = okFetch(); vi.stubGlobal('fetch', fetchMock);
    const settings: Record<string, string> = {};
    await runTokenRefresh({ DB: fakeDb(settings, [], { total: 0, stale: 0 }) } as never);
    expect(settings.token_refresh_slow_mode).toBeUndefined();
  });
});
