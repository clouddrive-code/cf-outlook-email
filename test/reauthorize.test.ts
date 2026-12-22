import { describe, it, expect, vi, afterEach } from 'vitest';
import { reauthorizeAccount, reauthorizeBatch, classifyRopcError } from '../src/reauthorize';
import type { AccountRow } from '../src/types';

afterEach(() => vi.unstubAllGlobals());

const acc = {
  id: 7, email: 'user@outlook.com', client_id: 'cid', refresh_token: 'old-rt',
  password: 'stored-pw', group_id: 1, remark: '', status: 'error',
  created_at: '', updated_at: '',
} as AccountRow;

// Minimal D1 stub recording bound params per statement, like graph.test.ts.
// `rows` backs first() lookups (batch path) keyed by account id.
function mockDb(rows: Record<number, AccountRow> = {}) {
  const statements: { sql: string; binds: unknown[] }[] = [];
  const db = {
    prepare: vi.fn((sql: string) => {
      const stmt: Record<string, unknown> = {
        bind: vi.fn((...args: unknown[]) => {
          statements.push({ sql, binds: args });
          return stmt;
        }),
        run: vi.fn(async () => ({ meta: { changes: 1 } })),
        first: vi.fn(async () => {
          const last = statements[statements.length - 1];
          return rows[last.binds[0] as number] ?? null;
        }),
        all: vi.fn(async () => ({ results: [] })),
      };
      return stmt;
    }),
  } as unknown as D1Database;
  return { db, statements };
}

function tokenError(description: string, error = 'invalid_grant') {
  return Response.json({ error, error_description: description }, { status: 400 });
}

describe('reauthorizeAccount (ROPC)', () => {
  it('exchanges stored password for a fresh refresh_token and saves it as active', async () => {
    const seen: { url: string; params: URLSearchParams }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, params: new URLSearchParams(init.body as string) });
      return Response.json({ access_token: 'at', refresh_token: 'fresh-rt' });
    }));
    const { db, statements } = mockDb();
    const res = await reauthorizeAccount(db, acc);

    expect(res.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://login.microsoftonline.com/consumers/oauth2/v2.0/token');
    expect(seen[0].params.get('grant_type')).toBe('password');
    expect(seen[0].params.get('username')).toBe('user@outlook.com');
    expect(seen[0].params.get('password')).toBe('stored-pw');
    expect(seen[0].params.get('client_id')).toBe('cid');
    expect(seen[0].params.get('scope')).toContain('Mail.Read');
    expect(seen[0].params.get('scope')).not.toContain('ReadWrite');
    expect(seen[0].params.get('scope')).toContain('offline_access');

    const update = statements.find((s) => s.sql.includes('SET refresh_token'));
    expect(update?.binds).toContain('fresh-rt');
    expect(update?.binds).toContain('active');
    expect(update?.sql).toContain("last_error = ''");
  });

  it('classifies MFA (AADSTS50076) and records it in last_error without retrying', async () => {
    const fetchMock = vi.fn(async () =>
      tokenError('AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access the resource.')
    );
    vi.stubGlobal('fetch', fetchMock);
    const { db, statements } = mockDb();
    const res = await reauthorizeAccount(db, acc);

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('MFA_REQUIRED');
    expect(res.error).toContain('多因素验证');
    expect(fetchMock).toHaveBeenCalledTimes(1); // no ReadWrite retry for MFA
    const update = statements.find((s) => s.sql.includes('last_error = ?'));
    expect(update?.binds[0]).toBe('error'); // permanent failure keeps error status
    expect(String(update?.binds[1])).toContain('多因素验证');
  });

  it('fails clearly without a stored password and never calls Microsoft', async () => {
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const { db, statements } = mockDb();
    const res = await reauthorizeAccount(db, { ...acc, password: '' });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('NO_PASSWORD');
    expect(res.error).toContain('未存储密码');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(statements.some((s) => String(s.binds[1] ?? '').includes('未存储密码'))).toBe(true);
  });

  it('classifies bad password (AADSTS50126) without a scope retry', async () => {
    const fetchMock = vi.fn(async () =>
      tokenError('AADSTS50126: Error validating credentials due to invalid username or password.')
    );
    vi.stubGlobal('fetch', fetchMock);
    const { db } = mockDb();
    const res = await reauthorizeAccount(db, acc);
    expect(res.errorCode).toBe('BAD_PASSWORD');
    expect(res.error).toContain('密码不正确');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to Mail.ReadWrite only on scope-class rejection', async () => {
    const scopes: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const scope = new URLSearchParams(init.body as string).get('scope')!;
      scopes.push(scope);
      if (!scope.includes('ReadWrite')) {
        return tokenError('AADSTS70011: The provided value for the input parameter scope is not valid', 'invalid_scope');
      }
      return Response.json({ access_token: 'at', refresh_token: 'fresh-rt' });
    }));
    const { db } = mockDb();
    const res = await reauthorizeAccount(db, acc);
    expect(res.success).toBe(true);
    expect(scopes).toHaveLength(2);
    expect(scopes[1]).toContain('Mail.ReadWrite');
  });

  it('transient 503 keeps previous status (not flipped to error)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('oops', { status: 503 })));
    const { db, statements } = mockDb();
    const res = await reauthorizeAccount(db, { ...acc, status: 'active' });
    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('MICROSOFT_UNAVAILABLE');
    const update = statements.find((s) => s.sql.includes('last_error = ?'));
    expect(update?.binds[0]).toBe('active');
  });
});

describe('classifyRopcError', () => {
  it('maps consent, lockout and client errors', () => {
    expect(classifyRopcError(400, { error_description: 'AADSTS65001: consent required' }).code)
      .toBe('CONSENT_REQUIRED');
    expect(classifyRopcError(400, { error_description: 'AADSTS50053: account is locked' }).code)
      .toBe('ACCOUNT_LOCKED');
    expect(classifyRopcError(400, { error_description: 'AADSTS700016: application not found' }).code)
      .toBe('CLIENT_NOT_FOUND');
    expect(classifyRopcError(429, {}).permanent).toBeFalsy();
  });
});

describe('reauthorizeBatch', () => {
  it('processes sequentially and summarizes per-account results', async () => {
    const okAcc = { ...acc, id: 1, email: 'ok@outlook.com' };
    const mfaAcc = { ...acc, id: 2, email: 'mfa@outlook.com' };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const username = new URLSearchParams(init.body as string).get('username');
      if (username === 'mfa@outlook.com') {
        return tokenError('AADSTS50079: The user is required to use multi-factor authentication');
      }
      return Response.json({ access_token: 'at', refresh_token: 'fresh-rt' });
    }));
    const { db } = mockDb({ 1: okAcc, 2: mfaAcc });
    const summary = await reauthorizeBatch(db, [1, 2, 999], 0);

    expect(summary.total).toBe(3);
    expect(summary.succeeded).toBe(1);
    expect(summary.failed).toBe(2);
    expect(summary.results[0]).toMatchObject({ id: 1, success: true });
    expect(summary.results[1]).toMatchObject({ id: 2, success: false, errorCode: 'MFA_REQUIRED' });
    expect(summary.results[2]).toMatchObject({ id: 999, success: false, errorCode: 'NOT_FOUND' });
  });
});
