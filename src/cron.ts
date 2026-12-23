import type { Env, AccountRow } from './types';
import { query, first, run } from './db';
import { fetchEmails } from './graph';
import { getTokenAndRefresh, markAccountError } from './accountToken';
import { sendTelegramMessage, escapeHtml } from './telegram';

// Hard cap per run: each account = 1 subrequest (token refresh); free plan allows 50/invocation
const MAX_BATCH = 40;

// Push budget is tighter: each account costs 1 token + 1 fetch + up to N sends.
// Keep the account batch small and cap messages so we stay well under 50 subrequests.
const PUSH_MAX_ACCOUNTS = 8;
const PUSH_MAX_MSGS_PER_ACCOUNT = 3;

// After the first full rotation cycle (every non-disabled account updated
// within the last 72h), slow down to one batch every ~6 hours: 4 runs/day x
// ~18-40 accounts = ~72-160/day, so ~1,905 accounts cycle in ~12-26 days
// (target ~15 days) instead of the initial 30-minute sweep pace.
const SLOW_GATE_MS = 6 * 3600 * 1000;
// Cron fires on :00/:30 and last_run is stamped when a run finishes, so
// allow a few minutes' tolerance or a 6h gate would slip to 6.5h.
const SLOW_GATE_TOLERANCE_MS = 5 * 60 * 1000;

async function getSetting(db: D1Database, key: string): Promise<string | undefined> {
  const row = await first<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', [key]);
  return row?.value;
}

async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await run(
    db,
    `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`,
    [key, value]
  );
}

// Refresh a batch of the least-recently-updated accounts' tokens.
// Returns a short summary string (also persisted for the settings page to show).
export async function runTokenRefresh(env: Env, opts: { force?: boolean } = {}): Promise<string> {
  const db = env.DB;

  if (!opts.force) {
    const enabled = await getSetting(db, 'token_refresh_enabled');
    // Default ON: only an explicit '0' disables automatic rotation.
    if (enabled === '0') return 'skipped: disabled';

    // Interval gate: cron fires every 30 min. A saved interval of <=1h means
    // "every cron run" (gate capped at 25 min so the :00/:30 runs aren't
    // blocked by the old 1h setting); larger values throttle as before.
    const intervalHours = parseInt((await getSetting(db, 'token_refresh_interval_hours')) || '1', 10) || 1;
    let gateMs = intervalHours <= 1 ? 25 * 60 * 1000 : intervalHours * 3600 * 1000;
    const lastRun = parseInt((await getSetting(db, 'token_refresh_last_run')) || '0', 10);
    const now = Date.now();

    // Auto-slowdown: once a full cycle is done (oldest non-disabled account
    // updated within 72h, none never-updated), latch slow mode on. The latch
    // matters: at the slow pace the oldest account ages past 72h again after
    // ~3 days, and without it the sweep would speed back up and oscillate
    // instead of settling into the ~15-day cycle.
    let slowMode = (await getSetting(db, 'token_refresh_slow_mode')) === '1';
    if (!slowMode) {
      const row = await first<{ total: number; stale: number }>(
        db,
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN updated_at IS NULL OR updated_at = ''
                                   OR updated_at < datetime('now', '-72 hours')
                                  THEN 1 ELSE 0 END), 0) AS stale
         FROM accounts WHERE status != 'disabled'`
      );
      if (row && row.total > 0 && row.stale === 0) {
        slowMode = true;
        await setSetting(db, 'token_refresh_slow_mode', '1');
      }
    }
    if (slowMode) gateMs = Math.max(gateMs, SLOW_GATE_MS - SLOW_GATE_TOLERANCE_MS);

    if (lastRun && now - lastRun < gateMs) {
      return slowMode ? 'skipped: slow mode within 6h interval' : 'skipped: within interval';
    }
  }

  const batch = Math.min(
    parseInt((await getSetting(db, 'token_refresh_batch')) || '40', 10) || 40,
    MAX_BATCH
  );

  // Oldest-updated active accounts first, so refreshes rotate across runs
  const accounts = await query<AccountRow>(
    db,
    `SELECT * FROM accounts WHERE status != 'disabled' ORDER BY updated_at ASC LIMIT ?`,
    [batch]
  );

  let ok = 0;
  let fail = 0;
  let processed = 0;
  // Subrequest budget: scope-fallback accounts cost 2 token calls, so stop
  // before the free-plan 50/invocation cap (leaving headroom for D1 etc.).
  let subrequests = 0;
  for (const acc of accounts) {
    if (subrequests >= 40) break;
    // Shared helper: persists rotated tokens (compare-and-swap), only
    // flags permanent failures as 'error', records last_error/last_sync.
    const res = await getTokenAndRefresh(db, acc);
    subrequests += res.attempts ?? 1;
    processed++;
    if (res.token) ok++;
    else fail++;
  }

  const summary = `${new Date().toISOString()} 刷新 ${processed} 个：成功 ${ok}，失败 ${fail}`;
  await setSetting(db, 'token_refresh_last_run', String(Date.now()));
  await setSetting(db, 'token_refresh_last_result', summary);
  return summary;
}

interface PushStateRow {
  account_id: number;
  last_pushed_at: string;
}

// Poll active accounts' inboxes and forward newly arrived emails to Telegram.
// Watermark per account (push_state.last_pushed_at) ensures each message is sent once.
// Gated by settings; subrequest-budget-capped via PUSH_MAX_* constants.
export async function runEmailPush(env: Env, opts: { force?: boolean } = {}): Promise<string> {
  const db = env.DB;

  const enabled = await getSetting(db, 'telegram_push_enabled');
  if (!opts.force && enabled !== '1') return 'skipped: disabled';

  const botToken = (await getSetting(db, 'telegram_bot_token')) || '';
  const chatId = (await getSetting(db, 'telegram_chat_id')) || '';
  if (!botToken || !chatId) return 'skipped: telegram not configured';

  if (!opts.force) {
    // Interval gate so the user can throttle below the base cron rate
    const intervalMin = parseInt((await getSetting(db, 'telegram_push_interval_minutes')) || '1', 10) || 1;
    const lastRun = parseInt((await getSetting(db, 'telegram_push_last_run')) || '0', 10);
    const now = Date.now();
    if (lastRun && now - lastRun < intervalMin * 60 * 1000) {
      return 'skipped: within interval';
    }
  }

  // Oldest-updated active accounts first so coverage rotates across runs
  const accounts = await query<AccountRow>(
    db,
    `SELECT * FROM accounts WHERE status != 'disabled' ORDER BY updated_at ASC LIMIT ?`,
    [PUSH_MAX_ACCOUNTS]
  );

  let sent = 0;
  let failedAccounts = 0;
  for (const acc of accounts) {
    // Shared helper — previously this path DISCARDED rotated
    // refresh_tokens, so pushed accounts died once Microsoft invalidated
    // the old token. It also bumps updated_at, so the ORDER BY above
    // actually rotates coverage instead of re-scanning the same 8
    // accounts every run.
    const tok = await getTokenAndRefresh(db, acc);
    if (!tok.token) {
      failedAccounts++;
      continue;
    }

    const stateRow = await first<PushStateRow>(
      db,
      'SELECT account_id, last_pushed_at FROM push_state WHERE account_id = ?',
      [acc.id]
    );
    const watermark = stateRow?.last_pushed_at || '';

    const list = await fetchEmails(tok.token, { folder: 'inbox', top: 10 });
    if (list.error || !list.items) {
      if (list.error) await markAccountError(db, acc, list.error);
      failedAccounts++;
      continue;
    }

    // First time we see an account: set the watermark to newest without flooding
    // the chat with the whole backlog. Newest is first (orderby desc).
    if (!watermark) {
      const newest = list.items[0]?.receivedDateTime || '';
      await run(
        db,
        `INSERT OR REPLACE INTO push_state (account_id, last_pushed_at, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`,
        [acc.id, newest]
      );
      continue;
    }

    // Strictly-newer messages, oldest-first so the chat reads chronologically
    const fresh = list.items
      .filter((m) => (m.receivedDateTime || '') > watermark)
      .sort((a, b) => (a.receivedDateTime || '').localeCompare(b.receivedDateTime || ''))
      .slice(-PUSH_MAX_MSGS_PER_ACCOUNT);

    let newWatermark = watermark;
    for (const m of fresh) {
      const fromAddr = m.from?.emailAddress?.address || '未知发件人';
      const text =
        `📬 <b>${escapeHtml(acc.email)}</b>\n` +
        `发件人: ${escapeHtml(fromAddr)}\n` +
        `主题: <b>${escapeHtml(m.subject || '(无主题)')}</b>\n` +
        `${escapeHtml((m.bodyPreview || '').slice(0, 300))}`;
      const r = await sendTelegramMessage(botToken, chatId, text);
      if (r.ok) {
        sent++;
        if ((m.receivedDateTime || '') > newWatermark) newWatermark = m.receivedDateTime;
      }
    }

    if (newWatermark !== watermark) {
      await run(
        db,
        `INSERT OR REPLACE INTO push_state (account_id, last_pushed_at, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)`,
        [acc.id, newWatermark]
      );
    }
  }

  const summary = `${new Date().toISOString()} 推送：扫描 ${accounts.length} 个账号，发送 ${sent} 条，失败账号 ${failedAccounts}`;
  await setSetting(db, 'telegram_push_last_run', String(Date.now()));
  await setSetting(db, 'telegram_push_last_result', summary);
  return summary;
}
