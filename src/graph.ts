import type { GraphTokenResponse, GraphMailMessage } from './types';
import { maskToken } from './utils/validation';

const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

export interface GraphError {
  code: string;
  message: string;
  /** HTTP status from Microsoft, when there was a response. */
  status?: number;
  /**
   * True when retrying with the same refresh_token can never succeed
   * (revoked/expired token, missing consent/scope). Only permanent errors
   * should flip an account to status='error'; transient ones (429/5xx/
   * network) must not, or healthy accounts get flagged after one blip.
   */
  permanent?: boolean;
}

// ---------------------------------------------------------------------------
// Resilient fetch: per-request timeout + retry with backoff on 429/5xx and
// network errors. Previously a single throttled (429) or slow Microsoft
// response failed the whole request, and a hung fetch burned the Worker's
// time budget. Retry-After is honoured but capped so we stay well inside
// the invocation limits; at most 2 retries (3 attempts).
// ---------------------------------------------------------------------------
const FETCH_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithRetry(url: string, init: RequestInit = {}): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === MAX_RETRIES) return res;
      const retryAfter = Number(res.headers.get('Retry-After'));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 5000)
        : 500 * 2 ** attempt;
      await res.body?.cancel().catch(() => {});
      await sleep(delay);
    } catch (e) {
      lastError = e;
      if (attempt === MAX_RETRIES) throw e;
      await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError;
}

// Parse a Microsoft Graph error body ({ error: { code, message } }) instead
// of discarding it — the code/message is the only way to tell "IMAP-only
// token" (401) from "mailbox not found" from throttling.
async function graphErrorFromResponse(res: Response, fallback: string): Promise<GraphError> {
  const body = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  const code = body.error?.code || (res.status === 429 ? 'RATE_LIMITED' : 'GRAPH_ERROR');
  let message = body.error?.message ? sanitizeErrorMessage(body.error.message) : fallback;
  if (res.status === 401) {
    message = 'Graph 拒绝访问（401）：该账号可能只有 IMAP 授权、没有 Graph Mail.Read 权限，或授权已被撤销。请「编辑账号 → 重新授权」。' +
      (body.error?.message ? `（${message}）` : '');
    return { code: 'UNAUTHORIZED', message, status: 401, permanent: true };
  }
  if (res.status === 403) {
    message = 'Graph 权限不足（403）：该账号授权缺少 Mail.Read/Mail.ReadWrite，请「编辑账号 → 重新授权」。' +
      (body.error?.message ? `（${message}）` : '');
    return { code: 'FORBIDDEN', message, status: 403, permanent: true };
  }
  if (res.status === 429) {
    return { code: 'RATE_LIMITED', message: 'Graph API 限流（429），已自动重试仍失败，请稍后再试', status: 429 };
  }
  return { code, message: `${fallback}（${res.status}${body.error?.message ? `: ${message}` : ''}）`, status: res.status };
}

// ---------------------------------------------------------------------------
// Access token via refresh_token.
//
// ROOT CAUSE of "many accounts cannot read mail": this used to always
// request scope 'Mail.ReadWrite offline_access'. A refresh_token can only
// be redeemed for scopes that were actually granted at consent time, and
// imported/bulk accounts were very often authorized with Mail.Read only
// (the setup guide itself tells users to grant Mail.Read) — or with
// IMAP.AccessAsUser.All only. Asking for Mail.ReadWrite then fails with
// invalid_grant / AADSTS65001 even though the account could read mail
// perfectly well with Mail.Read.
//
// Fix: try the widest scope first (keeps delete working where granted),
// then fall back to read-only scopes when Microsoft says the scope/consent
// is the problem. Other failures (revoked/expired token, throttling) are
// classified so callers can tell "needs re-authorization" from "retry".
// ---------------------------------------------------------------------------
const SCOPE_ATTEMPTS = [
  'Mail.ReadWrite offline_access',
  'Mail.Read offline_access',
  'https://graph.microsoft.com/Mail.Read offline_access',
];

// AADSTS codes meaning "this scope/consent was never granted" (fallback may
// help) vs "the refresh token itself is dead" (only re-auth helps).
const SCOPE_ERROR_HINTS = [
  'aadsts65001', // consent not granted for the requested scope
  'aadsts70011', // invalid scope
  'aadsts70000', // invalid grant — commonly scope mismatch on refresh
  'invalid_scope',
  'scope',
  'consent',
];
const DEAD_TOKEN_HINTS = [
  'aadsts50173', // fresh auth token needed / token revoked
  'aadsts700082', // refresh token expired due to inactivity
  'aadsts700084', // refresh token revoked
  'aadsts700016', // application not found (wrong client_id)
  'invalid_grant',
];

async function requestToken(
  clientId: string,
  refreshToken: string,
  scope: string
): Promise<{ token?: string; newRefreshToken?: string; error?: GraphError }> {
  try {
    const res = await fetchWithRetry(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope,
      }).toString(),
    });

    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as Record<string, string>;
      const raw = `${err.error || ''} ${err.error_description || ''}`.toLowerCase();
      const scopeProblem = SCOPE_ERROR_HINTS.some((h) => raw.includes(h));
      const deadToken = !scopeProblem && DEAD_TOKEN_HINTS.some((h) => raw.includes(h));
      const description = err.error_description
        ? sanitizeErrorMessage(err.error_description.split(/\r?\n/)[0])
        : `Token request failed with status ${res.status}`;
      return {
        error: {
          code: err.error || 'TOKEN_FAILED',
          message: description,
          status: res.status,
          permanent: scopeProblem || deadToken,
          // internal marker consumed by getAccessToken's fallback loop
          ...(scopeProblem ? { code: 'SCOPE_NOT_GRANTED' } : {}),
        },
      };
    }

    const data = (await res.json()) as GraphTokenResponse;
    if (!data.access_token) {
      return { error: { code: 'TOKEN_FAILED', message: 'Token response contained no access_token' } };
    }
    return { token: data.access_token, newRefreshToken: data.refresh_token };
  } catch (e) {
    return {
      error: {
        code: 'NETWORK_ERROR',
        message: `Network error during token request: ${e instanceof Error ? e.message : 'unknown'}`,
      },
    };
  }
}

// Get access token using refresh_token via Graph endpoint.
// Returns newRefreshToken when Microsoft issues a rotated token — callers
// MUST persist it (see accountToken.ts) or the account dies once the old
// token is invalidated.
export async function getAccessToken(
  clientId: string,
  refreshToken: string
): Promise<{ token?: string; newRefreshToken?: string; error?: GraphError; attempts?: number }> {
  let attempts = 0;
  let lastError: GraphError | undefined;
  for (const scope of SCOPE_ATTEMPTS) {
    attempts++;
    const result = await requestToken(clientId, refreshToken, scope);
    if (result.token) return { ...result, attempts };
    lastError = result.error;
    // Only a scope/consent rejection is worth retrying with a narrower
    // scope; a dead token or a transient failure would fail identically.
    if (result.error?.code !== 'SCOPE_NOT_GRANTED') break;
  }

  if (lastError?.code === 'SCOPE_NOT_GRANTED') {
    return {
      error: {
        code: 'SCOPE_NOT_GRANTED',
        message:
          '该账号没有 Graph 邮件权限（可能只有 IMAP 授权），无法通过 Graph 读取邮件。' +
          '请「编辑账号 → 重新授权」授予 Mail.Read/Mail.ReadWrite。' +
          (lastError.message ? `（${lastError.message}）` : ''),
        status: lastError.status,
        permanent: true,
      },
      attempts,
    };
  }
  if (lastError?.permanent) {
    return {
      error: {
        ...lastError,
        message: `刷新令牌已失效，需要重新授权。${lastError.message ? `（${lastError.message}）` : ''}`,
      },
      attempts,
    };
  }
  return { error: lastError, attempts };
}

// Well-known Graph mail folders this app exposes. Validating against a
// whitelist also stops a crafted `folder` value from escaping the
// /me/mailFolders/<folder>/ path segment.
export const MAIL_FOLDERS = ['inbox', 'junkemail', 'deleteditems', 'sentitems', 'drafts', 'archive'] as const;

// Fetch email list from a folder. Returns hasMore/nextSkip so callers can
// page reliably instead of guessing from "page was full".
export async function fetchEmails(
  accessToken: string,
  options: { folder?: string; top?: number; skip?: number; keyword?: string; includeBody?: boolean } = {}
): Promise<{ items?: GraphMailMessage[]; hasMore?: boolean; nextSkip?: number; error?: GraphError }> {
  const folder = (options.folder ?? 'inbox').toLowerCase();
  // Clamp paging params: NaN/negative/huge values used to go straight to
  // Graph and come back as opaque 400s.
  const top = Math.min(Math.max(Math.trunc(options.top ?? 20) || 20, 1), 50);
  const skip = Math.max(Math.trunc(options.skip ?? 0) || 0, 0);
  const { keyword, includeBody = false } = options;

  // Aggregated view: merge inbox + junk, sorted by date desc. Each folder
  // is fetched up to skip+top so paging through the merged view works
  // (previously skip was silently ignored and "load more" repeated page 1).
  if (folder === 'all') {
    const want = Math.min(skip + top, 50);
    const [inbox, junk] = await Promise.all([
      fetchEmails(accessToken, { folder: 'inbox', top: want, skip: 0, keyword, includeBody }),
      fetchEmails(accessToken, { folder: 'junkemail', top: want, skip: 0, keyword, includeBody }),
    ]);
    // If both fail, surface the error; otherwise show whatever succeeded
    if (inbox.error && junk.error) return { error: inbox.error };
    const merged = [...(inbox.items ?? []), ...(junk.items ?? [])]
      .sort((a, b) => (b.receivedDateTime ?? '').localeCompare(a.receivedDateTime ?? ''));
    const items = merged.slice(skip, skip + top);
    return { items, hasMore: merged.length > skip + items.length, nextSkip: skip + items.length };
  }

  if (!(MAIL_FOLDERS as readonly string[]).includes(folder)) {
    return { error: { code: 'BAD_FOLDER', message: `未知文件夹: ${folder}`, permanent: true } };
  }

  const params = new URLSearchParams({
    $top: String(top),
    $skip: String(skip),
    // bodyPreview is hard-capped at 255 chars by Graph; select `body` for
    // the full text. Same single Graph request either way.
    $select:
      'id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments' +
      (includeBody ? ',body' : ''),
  });

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Prefer: 'outlook.body-content-type="text"',
  };

  if (keyword) {
    // $search cannot be combined with $orderby on messages (Graph returns
    // InefficientFilter / 400 for many mailboxes); search results come
    // back relevance-ordered, so sort by date client-side below instead.
    // Embedded quotes would break out of the quoted search phrase.
    params.set('$search', `"${keyword.replace(/"/g, ' ')}"`);
    headers['ConsistencyLevel'] = 'eventual';
  } else {
    params.set('$orderby', 'receivedDateTime desc');
  }

  const url = `${GRAPH_BASE}/me/mailFolders/${folder}/messages?${params.toString()}`;

  try {
    const res = await fetchWithRetry(url, { headers });
    if (!res.ok) {
      return { error: await graphErrorFromResponse(res, '获取邮件失败') };
    }

    const data = (await res.json()) as { value: GraphMailMessage[]; '@odata.nextLink'?: string };
    let items = data.value || [];
    if (keyword) {
      items = [...items].sort((a, b) =>
        (b.receivedDateTime ?? '').localeCompare(a.receivedDateTime ?? '')
      );
    }
    const hasMore = Boolean(data['@odata.nextLink']) || items.length === top;
    return { items, hasMore, nextSkip: skip + items.length };
  } catch (e) {
    return {
      error: {
        code: 'NETWORK_ERROR',
        message: `Network error fetching emails: ${e instanceof Error ? e.message : 'unknown'}`,
      },
    };
  }
}

// Fetch single email detail
export async function fetchEmailDetail(
  accessToken: string,
  messageId: string
): Promise<{ item?: GraphMailMessage; error?: GraphError }> {
  const url =
    `${GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}?` +
    new URLSearchParams({
      $select:
        'id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,bodyPreview,isRead,hasAttachments',
    }).toString();

  try {
    const res = await fetchWithRetry(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Prefer: 'outlook.body-content-type="html"',
      },
    });

    if (res.status === 404) {
      return { error: { code: 'NOT_FOUND', message: '邮件不存在' } };
    }

    if (!res.ok) {
      return { error: await graphErrorFromResponse(res, '获取邮件详情失败') };
    }

    const data = (await res.json()) as GraphMailMessage;
    return { item: data };
  } catch (e) {
    return {
      error: {
        code: 'NETWORK_ERROR',
        message: `Network error: ${e instanceof Error ? e.message : 'unknown'}`,
      },
    };
  }
}

// Delete a message (Graph soft-deletes it to Deleted Items)
export async function deleteEmail(
  accessToken: string,
  messageId: string
): Promise<{ ok: boolean; error?: GraphError }> {
  try {
    const res = await fetchWithRetry(`${GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 204 || res.ok) return { ok: true };
    if (res.status === 404) return { ok: false, error: { code: 'NOT_FOUND', message: '邮件不存在' } };
    if (res.status === 403) {
      return {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: '无删除权限：该账号是只读授权。请在「编辑账号 → 重新授权」重新授权以获取读写权限',
        },
      };
    }
    return { ok: false, error: { code: 'GRAPH_ERROR', message: `删除失败: ${res.status}` } };
  } catch (e) {
    return {
      ok: false,
      error: { code: 'NETWORK_ERROR', message: `Network error: ${e instanceof Error ? e.message : 'unknown'}` },
    };
  }
}

export interface GraphAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  contentBytes?: string; // base64, present when fetching a single fileAttachment
}

// List attachments metadata for a message
export async function listAttachments(
  accessToken: string,
  messageId: string
): Promise<{ items?: GraphAttachment[]; error?: GraphError }> {
  const url = `${GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size`;
  try {
    const res = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return { error: await graphErrorFromResponse(res, '获取附件列表失败') };
    const data = (await res.json()) as { value: GraphAttachment[] };
    return { items: data.value ?? [] };
  } catch (e) {
    return { error: { code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : 'unknown' } };
  }
}

// Fetch a single attachment (includes base64 contentBytes for fileAttachment)
export async function getAttachment(
  accessToken: string,
  messageId: string,
  attachmentId: string
): Promise<{ attachment?: GraphAttachment; error?: GraphError }> {
  const url = `${GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
  try {
    const res = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (res.status === 404) return { error: { code: 'NOT_FOUND', message: '附件不存在' } };
    if (!res.ok) return { error: await graphErrorFromResponse(res, '获取附件失败') };
    const data = (await res.json()) as GraphAttachment;
    return { attachment: data };
  } catch (e) {
    return { error: { code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : 'unknown' } };
  }
}

// Remove any token-like strings from error messages
function sanitizeErrorMessage(msg: string): string {
  // Redact anything that looks like a token (long base64/alphanumeric strings)
  return msg.replace(/[A-Za-z0-9_-]{40,}/g, (match) => maskToken(match));
}
