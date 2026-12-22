import type { AccountRow } from './types';
import { first, run } from './db';
import { markAccountError } from './accountToken';
import type { GraphError } from './graph';

// Server-side re-authorization via the OAuth2 Resource Owner Password
// Credentials (ROPC) grant, using the password stored with the account.
//
// Why: when a refresh_token dies (expired grant / IMAP-only consent) the
// only fix used to be a manual browser login per account — impractical for
// bulk-imported accounts. ROPC exchanges email+password directly for a
// fresh refresh_token with Graph Mail.Read consent, no browser needed.
//
// Limitations (surfaced to the user via classified errors below):
//  - Accounts with MFA / conditional-access policies cannot use ROPC;
//    Microsoft returns AADSTS50076/50079 and the account still needs a
//    manual browser authorization.
//  - Wrong/changed stored passwords fail with AADSTS50126.
//  - Repeated failures can lock the Microsoft account (AADSTS50053), so
//    batch runs are sequential with a delay and capped per call.

const ROPC_TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';

// Read first: it is all mail reading needs and the most commonly consented
// scope. ReadWrite is only a fallback for client apps whose registration /
// prior consent covers ReadWrite but not Read (scope-class errors only).
const SCOPE_ATTEMPTS = [
  'https://graph.microsoft.com/Mail.Read offline_access',
  'https://graph.microsoft.com/Mail.ReadWrite offline_access',
];

export const REAUTHORIZE_BATCH_MAX = 20;
const BATCH_DELAY_MS = 250;
const FETCH_TIMEOUT_MS = 15_000;

export interface ReauthorizeResult {
  id: number;
  email?: string;
  success: boolean;
  error?: string;
  errorCode?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Map Microsoft token-endpoint failures to an actionable Chinese reason.
// `permanent` follows accountToken.ts semantics: only permanent failures
// flip status to 'error'; transient ones (429/5xx/network) keep status.
export function classifyRopcError(
  status: number,
  body: { error?: string; error_description?: string }
): GraphError {
  const description = body.error_description ?? '';
  const aadsts = /AADSTS(\d+)/i.exec(description)?.[1];
  const raw = `${body.error ?? ''} ${description}`.toLowerCase();
  const suffix = aadsts ? `（AADSTS${aadsts}）` : '';

  const permanent = (code: string, message: string): GraphError => ({
    code,
    message: message + suffix,
    status,
    permanent: true,
  });

  // MFA / interactive challenge: ROPC can never satisfy these.
  if (
    ['50076', '50079', '50072', '50074', '50158', '53003', '53000'].includes(aadsts ?? '') ||
    raw.includes('interaction_required') ||
    raw.includes('multi-factor') ||
    raw.includes('multifactor')
  ) {
    return permanent(
      'MFA_REQUIRED',
      '该账号开启了多因素验证（MFA）或条件访问策略，无法用密码直接重新授权，请在浏览器中手动「编辑账号 → 重新授权」'
    );
  }
  if (aadsts === '50126' || raw.includes('invalid username or password')) {
    return permanent('BAD_PASSWORD', '存储的密码不正确（可能已改密），请更新账号密码后重试或手动重新授权');
  }
  if (aadsts === '50053') {
    return permanent('ACCOUNT_LOCKED', '微软账号已被锁定（多次登录失败），请先在浏览器登录 outlook.com 解锁后再重试');
  }
  if (aadsts === '50057') {
    return permanent('ACCOUNT_DISABLED', '微软账号已被禁用，无法重新授权');
  }
  if (aadsts === '50055') {
    return permanent('PASSWORD_EXPIRED', '微软账号密码已过期，请先在浏览器登录修改密码后再重试');
  }
  if (aadsts === '50034' || aadsts === '50059') {
    return permanent('USER_NOT_FOUND', '微软账号不存在或邮箱填写错误，无法重新授权');
  }
  if (
    aadsts === '65001' ||
    raw.includes('consent') ||
    raw.includes('interaction_required')
  ) {
    return permanent(
      'CONSENT_REQUIRED',
      '该账号尚未同意 Graph 邮件权限，密码授权无法自动完成同意，请在浏览器中手动「编辑账号 → 重新授权」授予 Mail.Read'
    );
  }
  if (aadsts === '70011' || raw.includes('invalid_scope')) {
    return permanent(
      'SCOPE_NOT_GRANTED',
      '该 Client ID 未配置 Graph Mail.Read 权限，无法重新授权，请更换 Client ID 或手动重新授权'
    );
  }
  if (aadsts === '700016') {
    return permanent('CLIENT_NOT_FOUND', 'Client ID 无效（应用不存在），请检查账号的 Client ID');
  }
  if (status === 429) {
    return { code: 'RATE_LIMITED', message: '微软登录接口限流（429），请稍后再试' + suffix, status };
  }
  if (status >= 500) {
    return { code: 'MICROSOFT_UNAVAILABLE', message: `微软登录服务暂时不可用（${status}），请稍后再试` + suffix, status };
  }
  const firstLine = description.split(/\r?\n/)[0]?.slice(0, 200);
  return permanent(
    body.error || 'REAUTH_FAILED',
    `重新授权失败${firstLine ? `：${firstLine}` : `（${status}）`}`
  );
}

async function requestRopcToken(
  acc: AccountRow,
  scope: string
): Promise<{ refreshToken?: string; error?: GraphError }> {
  let res: Response;
  try {
    // Single attempt, no retry: batch calls cap at 20 accounts and must
    // stay well inside the Worker's subrequest budget.
    res = await fetch(ROPC_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: acc.client_id,
        grant_type: 'password',
        username: acc.email,
        password: acc.password,
        scope,
      }).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    return {
      error: {
        code: 'NETWORK_ERROR',
        message: `重新授权网络错误：${e instanceof Error ? e.message : 'unknown'}`,
      },
    };
  }

  const data = (await res.json().catch(() => ({}))) as {
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok) {
    return { error: classifyRopcError(res.status, data) };
  }
  if (!data.refresh_token) {
    return {
      error: {
        code: 'NO_REFRESH_TOKEN',
        message: '微软未返回 refresh_token（offline_access 未授予），请在浏览器中手动重新授权',
        status: res.status,
        permanent: true,
      },
    };
  }
  return { refreshToken: data.refresh_token };
}

async function saveRefreshToken(db: D1Database, acc: AccountRow, refreshToken: string): Promise<void> {
  // A deliberate 'disabled' is never auto-changed (same rule as
  // accountToken.ts); every other status becomes 'active'.
  const status = acc.status === 'disabled' ? 'disabled' : 'active';
  try {
    await run(
      db,
      `UPDATE accounts SET refresh_token = ?, status = ?, last_error = '',
         last_error_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [refreshToken, status, acc.id]
    );
  } catch {
    // Migration 0005 not applied yet: fall back to pre-existing columns.
    await run(
      db,
      'UPDATE accounts SET refresh_token = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [refreshToken, status, acc.id]
    );
  }
}

// Reauthorize one account. Never throws for expected failures; the outcome
// (and, on failure, the reason) is persisted to last_error for the UI.
export async function reauthorizeAccount(
  db: D1Database,
  acc: AccountRow
): Promise<ReauthorizeResult> {
  if (!acc.password) {
    const error: GraphError = {
      code: 'NO_PASSWORD',
      message: '该账号未存储密码，无法自动重新授权，请在浏览器中手动「编辑账号 → 重新授权」',
      permanent: true,
    };
    await markAccountError(db, acc, error);
    return { id: acc.id, email: acc.email, success: false, error: error.message, errorCode: error.code };
  }

  let lastError: GraphError | undefined;
  for (const scope of SCOPE_ATTEMPTS) {
    const result = await requestRopcToken(acc, scope);
    if (result.refreshToken) {
      await saveRefreshToken(db, acc, result.refreshToken);
      return { id: acc.id, email: acc.email, success: true };
    }
    lastError = result.error;
    // Only scope/consent-class rejections are worth one retry with the
    // wider scope; MFA / bad password / lockout would fail identically
    // (and extra attempts risk locking the account).
    if (result.error?.code !== 'SCOPE_NOT_GRANTED' && result.error?.code !== 'CONSENT_REQUIRED') {
      break;
    }
  }

  const error = lastError ?? { code: 'REAUTH_FAILED', message: '重新授权失败', permanent: true };
  await markAccountError(db, acc, error);
  return { id: acc.id, email: acc.email, success: false, error: error.message, errorCode: error.code };
}

// Sequential batch with a small delay between accounts (Microsoft login
// throttling / lockout avoidance). Caller enforces REAUTHORIZE_BATCH_MAX.
export async function reauthorizeBatch(
  db: D1Database,
  ids: number[],
  delayMs: number = BATCH_DELAY_MS
): Promise<{ total: number; succeeded: number; failed: number; results: ReauthorizeResult[] }> {
  const results: ReauthorizeResult[] = [];
  for (let i = 0; i < ids.length; i++) {
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    const acc = await first<AccountRow>(db, 'SELECT * FROM accounts WHERE id = ?', [ids[i]]);
    if (!acc) {
      results.push({ id: ids[i], success: false, error: '账号不存在', errorCode: 'NOT_FOUND' });
      continue;
    }
    results.push(await reauthorizeAccount(db, acc));
  }
  const succeeded = results.filter((r) => r.success).length;
  return { total: results.length, succeeded, failed: results.length - succeeded, results };
}
