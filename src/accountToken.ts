import type { AccountRow } from './types';
import { run } from './db';
import { getAccessToken, type GraphError } from './graph';

// Single entry point for "give me a Graph access token for this account".
//
// Previously every caller (emails route, account test, external API, cron
// token-refresh, cron email-push) open-coded its own copy of this logic —
// and the copies had drifted: cron email-push discarded rotated
// refresh_tokens entirely, so pushed accounts silently died once Microsoft
// invalidated the old token; several callers flipped status='error' on ANY
// failure, including a transient 429/network blip; and concurrent refreshes
// (UI + cron) could overwrite a newer rotated token with an older one.
//
// Rules enforced here:
//  1. A rotated refresh_token is always persisted, and only if the row
//     still holds the token we redeemed (compare-and-swap) — never clobber
//     a newer token saved by a concurrent refresh.
//  2. Only permanent failures (dead token / missing scope) set
//     status='error'. Transient failures keep the previous status.
//  3. last_error / last_error_at / last_sync_at are maintained so the UI
//     can show WHY an account fails. Updates degrade gracefully if
//     migration 0005 has not been applied yet (manual deploy), falling
//     back to the legacy status-only update instead of breaking mail reads.

async function updateAccount(
  db: D1Database,
  sql: string,
  params: unknown[],
  legacySql: string,
  legacyParams: unknown[]
): Promise<void> {
  try {
    await run(db, sql, params);
  } catch {
    // Most likely: last_error/last_sync_at columns missing (migration 0005
    // not applied). Retry with only pre-existing columns.
    await run(db, legacySql, legacyParams).catch(() => {});
  }
}

export async function markAccountError(
  db: D1Database,
  acc: Pick<AccountRow, 'id' | 'status'>,
  error: GraphError | string
): Promise<void> {
  const message = typeof error === 'string' ? error : error.message;
  const permanent = typeof error === 'string' ? false : Boolean(error.permanent);
  // Never resurrect/override a deliberate 'disabled'; only permanent
  // failures earn status='error'.
  const status = acc.status === 'disabled' ? 'disabled' : permanent ? 'error' : acc.status;
  await updateAccount(
    db,
    `UPDATE accounts SET status = ?, last_error = ?, last_error_at = CURRENT_TIMESTAMP,
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [status, message.slice(0, 500), acc.id],
    'UPDATE accounts SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [status, acc.id]
  );
}

export async function markAccountSynced(
  db: D1Database,
  acc: Pick<AccountRow, 'id' | 'status'>
): Promise<void> {
  const status = acc.status === 'disabled' ? 'disabled' : 'active';
  await updateAccount(
    db,
    `UPDATE accounts SET status = ?, last_error = '', last_sync_at = CURRENT_TIMESTAMP,
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [status, acc.id],
    'UPDATE accounts SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [status, acc.id]
  );
}

export interface TokenResult {
  token?: string;
  error?: string;
  errorCode?: string;
  permanent?: boolean;
  attempts?: number;
}

export async function getTokenAndRefresh(db: D1Database, acc: AccountRow): Promise<TokenResult> {
  const result = await getAccessToken(acc.client_id, acc.refresh_token);

  if (!result.token) {
    const error = result.error ?? { code: 'TOKEN_FAILED', message: 'Token acquisition failed' };
    await markAccountError(db, acc, error);
    return { error: error.message, errorCode: error.code, permanent: error.permanent, attempts: result.attempts };
  }

  const status = acc.status === 'disabled' ? 'disabled' : 'active';
  const rotated =
    result.newRefreshToken && result.newRefreshToken !== acc.refresh_token
      ? result.newRefreshToken
      : null;

  if (rotated) {
    // Compare-and-swap on the redeemed token: if a concurrent refresh
    // already saved a newer rotation, this UPDATE matches 0 rows and the
    // newer token survives.
    let changes = 0;
    try {
      const res = await run(
        db,
        `UPDATE accounts SET refresh_token = ?, status = ?, last_error = '',
           last_sync_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND refresh_token = ?`,
        [rotated, status, acc.id, acc.refresh_token]
      );
      changes = res.meta.changes ?? 0;
    } catch {
      const res = await run(
        db,
        `UPDATE accounts SET refresh_token = ?, status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND refresh_token = ?`,
        [rotated, status, acc.id, acc.refresh_token]
      ).catch(() => null);
      changes = res?.meta.changes ?? 0;
    }
    if (changes === 0) {
      // Someone else rotated first; still record the successful sync
      // without touching refresh_token.
      await markAccountSynced(db, acc);
    }
  } else {
    await markAccountSynced(db, acc);
  }

  return { token: result.token, attempts: result.attempts };
}
