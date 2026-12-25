// 友だち追加のお試しが終わった翌日 19:00 に「続けなかった理由」を 1 問だけ聞き、答えごとに返信する（TB-6004）。
// - 始める・止めるは furim_trial_end_survey の 1 行。止めても、もう届いた人のボタンには返事をする
// - 対象か読み取れない人には送らない。19 時台のうちは次の cron でもう一度だけ確かめる
// - 送る前に 1 人 1 行を作り、送り直しは同じ再送キーを使う。2 通は届かない
import type { LineClient, Message } from '@line-crm/line-sdk';
import { isBotRoutedText } from './bot-routed-message.js';
import { formatJstIso, getFurimCustomer, parseJstDateTime, type FurimCustomer } from './customer-store.js';
import type { ExtCache } from './ext-auth.js';
import { notIgnoredSql } from './ignored-friend.js';
import { applyTrialCampaign, trialCampaignReplyMessages } from './legacy-keywords.js';
import { EXCLUDED_LINE_IDS, TEST_LINE_IDS } from './segments.js';
import { trialPromoIdForKeyCode } from './trial-promo.js';
import {
  INSTALL_GUIDE_URL, TRIAL_END_LINKS, TRIAL_END_REASON_PREFIX, TRIAL_END_REASONS, TRIAL_END_RETRY_TEXT,
  trialEndQuestionMessage, trialEndReplyMessage, type TrialEndReason, type TrialEndReplyVariant,
} from './trial-end-reason-messages.js';

const DAY_MS = 24 * 60 * 60_000;
const SEND_HOUR_JST = 19;
const FREE_TEXT_WINDOW_MS = DAY_MS;

const jstDay = (ms: number): string => formatJstIso(ms).slice(0, 10);

type Candidate = FurimCustomer & { friend_id: string };

/** 送る相手か。支払いの記録が読めなければ例外 */
async function isTarget(db: D1Database, c: Candidate, endDay: string): Promise<boolean> {
  const end = parseJstDateTime(c.subscription_end_at);
  if (end == null || jstDay(end) !== endDay) return false;
  if (EXCLUDED_LINE_IDS.has(c.line_user_id) || TEST_LINE_IDS.has(c.line_user_id) || (c.survey_answer ?? '').trim() === 'サブアカウント') return false;
  if ((c.plan_label ?? '').trim() || (c.subscription_id ?? '').trim()) return false;
  if (c.trial_campaign_at || trialPromoIdForKeyCode(c.key_code)) return false;
  const paid = await db
    .prepare("SELECT COUNT(*) AS n FROM furim_payments WHERE line_user_id = ? OR (stripe_customer_id = ? AND stripe_customer_id <> '')")
    .bind(c.line_user_id, c.stripe_customer_id ?? '')
    .first<{ n: number }>();
  if (typeof paid?.n !== 'number') throw new Error('furim_payments の件数が読めない');
  return paid.n === 0;
}

async function retryKeyOf(lineUserId: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`trial-end-reason:${lineUserId}`))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export type TrialEndSendResult = { skipped?: 'outsideHour' | 'disabled'; sent: number; rejected: number; failed: number };

/** 5 分 cron から呼ぶ */
export async function sendTrialEndQuestions(db: D1Database, lineClient: LineClient, nowMs = Date.now()): Promise<TrialEndSendResult> {
  const result: TrialEndSendResult = { sent: 0, rejected: 0, failed: 0 };
  if (Number(formatJstIso(nowMs).slice(11, 13)) !== SEND_HOUR_JST) return { ...result, skipped: 'outsideHour' };
  const setting = await db.prepare('SELECT enabled, start_on FROM furim_trial_end_survey WHERE id = 1').first<{ enabled: number; start_on: string | null }>();
  const endDay = jstDay(nowMs - DAY_MS);
  if (setting?.enabled !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(setting.start_on ?? '') || endDay < setting.start_on!) return { ...result, skipped: 'disabled' };

  // 日時の書き方（+09:00 / Z / 時差なし）が混ざるので前後 1 日を広めに引き、JST の日付は isTarget で見る
  const rows = await db
    .prepare(
      `SELECT c.*, f.id AS friend_id FROM furim_customers c
       JOIN friends f ON f.line_user_id = c.line_user_id
       LEFT JOIN furim_trial_end_reasons r ON r.line_user_id = c.line_user_id
       WHERE substr(c.subscription_end_at, 1, 10) BETWEEN ? AND ?
         AND f.is_following = 1 AND ${notIgnoredSql('f')}
         AND r.sent_at IS NULL AND r.rejected_at IS NULL`,
    )
    .bind(jstDay(nowMs - 2 * DAY_MS), jstDay(nowMs))
    .all<Candidate>();
  const message = trialEndQuestionMessage();
  for (const c of rows.results ?? []) {
    try {
      if (!(await isTarget(db, c, endDay))) continue;
      const now = formatJstIso(nowMs);
      await db
        .prepare('INSERT INTO furim_trial_end_reasons (line_user_id, friend_id, trial_end_at, claimed_at) VALUES (?, ?, ?, ?) ON CONFLICT (line_user_id) DO NOTHING')
        .bind(c.line_user_id, c.friend_id, c.subscription_end_at, now)
        .run();
      try {
        await lineClient.pushMessage(c.line_user_id, [message as unknown as Message], { retryKey: await retryKeyOf(c.line_user_id) });
      } catch (err) {
        // 429 と 5xx・通信の失敗は、同じ再送キーで次の cron が送り直す
        if (!/LINE API error: 4(?!29)\d\d/.test(String(err))) throw err;
        await db.prepare('UPDATE furim_trial_end_reasons SET rejected_at = ? WHERE line_user_id = ?').bind(now, c.line_user_id).run();
        result.rejected++;
        console.error('[furim/trial-end-reason] LINE に断られた', c.friend_id, String(err));
        continue;
      }
      await db.prepare('UPDATE furim_trial_end_reasons SET sent_at = ? WHERE line_user_id = ?').bind(now, c.line_user_id).run();
      result.sent++;
      await logPush(db, c.friend_id, JSON.stringify(message), now);
    } catch (err) {
      result.failed++;
      console.error('[furim/trial-end-reason] 送れなかった', c.friend_id, err);
    }
  }
  return result;
}

async function logPush(db: D1Database, friendId: string, content: string, now: string): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, source, created_at)
         VALUES (?, ?, 'outgoing', 'flex', ?, NULL, NULL, 'push', 'trial-end-reason', ?)`,
      )
      .bind(crypto.randomUUID(), friendId, content, now)
      .run();
  } catch (err) {
    console.error('[furim/trial-end-reason] 履歴に残せなかった', friendId, err);
  }
}

/** 今、有料か。更新の支払いが遅れている人も有料として扱う（無料や料金の案内を返さない） */
function isPaying(c: FurimCustomer | null): boolean {
  const plan = (c?.plan_label ?? '').trim();
  return plan ? !plan.startsWith('キャンセル済み') : !!(c?.subscription_id ?? '').trim();
}

/** 自動化を 1 回以上動かしたか。読み取れないときは動かした側に倒す（無料を付けない） */
async function hasRun(db: D1Database, lineUserId: string): Promise<boolean> {
  try {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM furim_execution_logs WHERE line_user_id = ?').bind(lineUserId).first<{ n: number }>();
    return row?.n !== 0;
  } catch (err) {
    console.error('[furim/trial-end-reason] 自動化の記録が読めない', lineUserId, err);
    return true;
  }
}

export async function chooseReplyVariant(db: D1Database, lineUserId: string, reason: TrialEndReason, nowMs: number): Promise<TrialEndReplyVariant> {
  const c = await getFurimCustomer(db, lineUserId);
  if (isPaying(c)) return 'paid';
  if (reason === 'price' || reason === 'other') return reason;
  if (reason === 'time' && (await hasRun(db, lineUserId))) return 'time_used';
  if (!c?.trial_campaign_at) return reason;
  return (parseJstDateTime(c.subscription_end_at) ?? 0) > nowMs ? 'pc_started' : 'price';
}

/** 計測リンク。まだ作っていない・読めないときは飛び先をそのまま使う */
async function loadLinks(db: D1Database, env: TrialEndEnv, friendId: string): Promise<(key: keyof typeof TRIAL_END_LINKS) => string> {
  const codes = new Map<string, string>();
  try {
    const rows = await db
      .prepare(`SELECT name, COALESCE(short_code, id) AS code FROM tracked_links WHERE is_active = 1 AND name IN (${Object.values(TRIAL_END_LINKS).map(() => '?').join(', ')})`)
      .bind(...Object.values(TRIAL_END_LINKS))
      .all<{ name: string; code: string }>();
    for (const r of rows.results ?? []) codes.set(r.name, r.code);
  } catch (err) {
    console.error('[furim/trial-end-reason] 計測リンクが読めない', err);
  }
  return (key) => {
    const code = codes.get(TRIAL_END_LINKS[key]);
    if (code && env.workerUrl) return `${env.workerUrl}/t/${code}?f=${friendId}`;
    return key === 'pc' ? INSTALL_GUIDE_URL : env.planBuilderUrl;
  };
}

export type TrialEndEnv = { planBuilderUrl: string; workerUrl?: string; kv?: ExtCache };

/** 理由のボタンと「もう1週間、無料で試す」。聞く文を送っていない人（行が無い人）には何もせず false を返す */
export async function handleTrialEndButton(
  db: D1Database,
  lineClient: LineClient,
  lineUserId: string,
  replyToken: string,
  rawText: string,
  env: TrialEndEnv,
  nowMs = Date.now(),
): Promise<boolean> {
  const label = rawText.startsWith(TRIAL_END_REASON_PREFIX) ? rawText.slice(TRIAL_END_REASON_PREFIX.length) : null;
  const reason = (Object.keys(TRIAL_END_REASONS) as TrialEndReason[]).find((r) => TRIAL_END_REASONS[r] === label);
  if (!reason && rawText !== TRIAL_END_RETRY_TEXT) return false;
  const row = await db.prepare('SELECT friend_id FROM furim_trial_end_reasons WHERE line_user_id = ?').bind(lineUserId).first<{ friend_id: string }>();
  if (!row) return false;
  const now = formatJstIso(nowMs);

  if (reason) {
    const variant = await chooseReplyVariant(db, lineUserId, reason, nowMs);
    await record(
      db,
      `UPDATE furim_trial_end_reasons SET first_reason = COALESCE(first_reason, ?), first_answered_at = COALESCE(first_answered_at, ?),
         reason = ?, answered_at = ?, reply_variant = ? WHERE line_user_id = ?`,
      [reason, now, reason, now, variant, lineUserId],
    );
    await lineClient.replyMessage(replyToken, [trialEndReplyMessage(variant, await loadLinks(db, env, row.friend_id)) as unknown as Message]);
    return true;
  }

  await record(db, 'UPDATE furim_trial_end_reasons SET trial_pressed_at = COALESCE(trial_pressed_at, ?) WHERE line_user_id = ?', [now, lineUserId]);
  const customer = await getFurimCustomer(db, lineUserId);
  const started = !!customer?.trial_campaign_at && (parseJstDateTime(customer.subscription_end_at) ?? 0) > nowMs;
  if (isPaying(customer) || started) {
    const variant = isPaying(customer) ? 'paid' : 'pc_started';
    await lineClient.replyMessage(replyToken, [trialEndReplyMessage(variant, await loadLinks(db, env, row.friend_id)) as unknown as Message]);
    return true;
  }
  // 日付は押した当日。固定にすると、その日より後に登録した人が断られる
  const granted = await applyTrialCampaign(db, env.kv, lineUserId, jstDay(nowMs).replaceAll('-', ''), nowMs);
  if (granted.success) await record(db, 'UPDATE furim_trial_end_reasons SET trial_granted_at = ? WHERE line_user_id = ?', [now, lineUserId]);
  await lineClient.replyMessage(replyToken, trialCampaignReplyMessages(granted) as never[]);
  return true;
}

/** 記録に失敗しても返信は止めない */
async function record(db: D1Database, sql: string, args: unknown[]): Promise<void> {
  try {
    await db.prepare(sql).bind(...args).run();
  } catch (err) {
    console.error('[furim/trial-end-reason] 答えを残せなかった', err);
  }
}

/** 返信4 の後、24 時間以内の最初の 1 通を理由の文として残す。メニューやボタンの文と、isCommand が true の文（自動応答のキーワード）は拾わない */
export async function recordTrialEndReasonText(
  db: D1Database,
  lineUserId: string,
  rawText: string,
  isCommand: () => Promise<boolean>,
  nowMs = Date.now(),
): Promise<boolean> {
  const body = rawText.trim();
  if (!body || isBotRoutedText(rawText)) return false;
  const row = await db
    .prepare("SELECT answered_at FROM furim_trial_end_reasons WHERE line_user_id = ? AND reply_variant = 'other' AND reason_text IS NULL")
    .bind(lineUserId)
    .first<{ answered_at: string }>();
  const answered = parseJstDateTime(row?.answered_at);
  if (answered == null || nowMs - answered > FREE_TEXT_WINDOW_MS) return false;
  if (await isCommand()) return false;
  const r = await db
    .prepare('UPDATE furim_trial_end_reasons SET reason_text = ?, reason_text_at = ? WHERE line_user_id = ? AND reason_text IS NULL')
    .bind(body, formatJstIso(nowMs), lineUserId)
    .run();
  return !!r.meta?.changes;
}
