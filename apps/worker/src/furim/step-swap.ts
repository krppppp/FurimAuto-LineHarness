// ステップ配信の 1 通を、送る直前に D1 で条件を見て別の文に入れ替える（TB-5668・TB-5744）。
// - 同じステップの中身だけを差し替えるので、進み具合・次の配信日時・ほかの日の通は変わらない
// - 判定・記録・文の読み取りのどれかに失敗したら今の通を送る
// - 決めた方を送る前に記録し、送り直しでも同じ方を使う。再送キーは文が違っても同じなので、2 通は届かない
import { jstNow } from '@line-crm/db';
import { getFurimCustomer, parseJstDateTime } from './customer-store.js';
import { EXCLUDED_LINE_IDS } from './segments.js';

/** 入れ替えの対象のステップ → 入れ替えた文を送る相手（数は自動化の回数の上限）。ここに無いステップでは何も読まない */
export type SwapRule = number | 'price_dropped';
export const SWAP_STEPS: ReadonlyMap<string, SwapRule> = new Map<string, SwapRule>([
  // 翌日 13:00（step_order 2）: まだ 0 回の人に値下げを 1 商品だけ試してもらう
  ['4891d8a3-5726-41fa-8849-3fa69ffec0e6', 0], // prod
  ['44057fdf-b2d0-428e-b74f-956d678ba9ca', 0], // dev
  // 8 日後 9:00（step_order 14）: 2 回以下の人に値下げの予約を試してもらう
  ['28b01035-9411-43d9-a0e0-6f02b80b2d22', 2], // prod
  ['b25c7fb1-a56c-4618-8f2d-be70dc4ca747', 2], // dev
  // お試し残り 2 日 21:00（automation_actions.id。furim/action-swap.ts から呼ぶ）: 値下げを 1 回以上動かした人
  ['4bab4bd6-f800-48ec-93b2-13daa0d5b46f', 'price_dropped'], // prod
]);

export type SwapReason = 'match' | 'no_customer' | 'internal' | 'key_inactive' | 'expired' | 'paid' | 'reserved' | 'used' | 'not_dropped' | 'error' | 'rejected';
export type StepSwap = { retryKey: string; content: string | null; recorded: boolean };

type Target = { friendScenarioId: string; stepId: string; friendId: string; lineUserId: string };

/** 値下げを 1 回以上動かした人か。値上げ・商品 0 件・件数の分からない記録は数えない。お試し中・未払いかは closing_daily の発火側が見ている */
async function judgePriceDropped(db: D1Database, lineUserId: string): Promise<SwapReason> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS drops FROM furim_execution_logs
       WHERE line_user_id = ? AND options GLOB '*_changePrice":[[]"-[1-9]*' AND CAST(total_target_count AS INTEGER) > 0`,
    )
    .bind(lineUserId)
    .first<{ drops: number }>();
  if (!row) throw new Error('furim_execution_logs の件数が読めない');
  return row.drops > 0 ? 'match' : 'not_dropped';
}

/** お試し中で未払い・自動化が maxRuns 回以下・予約の実行なしの人か。ブロックしている人は呼び出し元が先に外している */
export async function judgeSwap(db: D1Database, lineUserId: string, maxRuns: number, nowMs = Date.now()): Promise<SwapReason> {
  const c = await getFurimCustomer(db, lineUserId);
  if (!c) return 'no_customer';
  if (EXCLUDED_LINE_IDS.has(lineUserId) || (c.survey_answer ?? '').trim() === 'サブアカウント') return 'internal';
  if (!(c.key_code ?? '').trim() || c.device_activated !== 1) return 'key_inactive';
  const end = parseJstDateTime(c.subscription_end_at);
  if (end == null || end <= nowMs) return 'expired';
  if ((c.plan_label ?? '').trim() || (c.subscription_id ?? '').trim()) return 'paid';
  const paid = await db
    .prepare('SELECT 1 AS x FROM furim_payments WHERE line_user_id = ? AND actual_paid_amount > 0 LIMIT 1')
    .bind(lineUserId)
    .first();
  if (paid) return 'paid';
  const runs = await db
    .prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(CASE WHEN options LIKE '%isReservation%' THEN 1 ELSE 0 END), 0) AS reserved
       FROM furim_execution_logs WHERE line_user_id = ?`,
    )
    .bind(lineUserId)
    .first<{ runs: number; reserved: number }>();
  if (!runs) throw new Error('furim_execution_logs の件数が読めない');
  if (runs.reserved > 0) return 'reserved';
  return runs.runs > maxRuns ? 'used' : 'match';
}

export function isFlexMessageJson(content: string): boolean {
  try {
    const m = JSON.parse(content) as { type?: unknown; altText?: unknown; contents?: { type?: unknown } };
    return m.type === 'flex' && typeof m.altText === 'string' && m.altText !== '' && (m.contents?.type === 'bubble' || m.contents?.type === 'carousel');
  } catch {
    return false;
  }
}

async function retryKeyOf(t: Target): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`step-swap:${t.friendScenarioId}:${t.stepId}`))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** 対象のステップでなければ null。content が null なら今の通を送る */
export async function resolveStepSwap(db: D1Database, t: Target): Promise<StepSwap | null> {
  const rule = SWAP_STEPS.get(t.stepId);
  if (rule === undefined) return null;
  const retryKey = await retryKeyOf(t);
  try {
    const row = await db
      .prepare('SELECT enabled, message_content FROM furim_step_swaps WHERE step_id = ?')
      .bind(t.stepId)
      .first<{ enabled: number; message_content: string }>();
    if (row?.enabled !== 1) return { retryKey, content: null, recorded: false };
    if (!isFlexMessageJson(row.message_content)) throw new Error('入れ替える文が Flex の形になっていない');

    const reason = rule === 'price_dropped' ? await judgePriceDropped(db, t.lineUserId) : await judgeSwap(db, t.lineUserId, rule);
    await db
      .prepare(
        `INSERT INTO furim_step_swap_sends (friend_scenario_id, step_id, friend_id, variant, reason, decided_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (friend_scenario_id, step_id) DO NOTHING`,
      )
      .bind(t.friendScenarioId, t.stepId, t.friendId, reason === 'match' ? 'swap' : 'base', reason, jstNow())
      .run();
    const decided = await db
      .prepare('SELECT variant FROM furim_step_swap_sends WHERE friend_scenario_id = ? AND step_id = ?')
      .bind(t.friendScenarioId, t.stepId)
      .first<{ variant: string }>();
    return { retryKey, content: decided?.variant === 'swap' ? row.message_content : null, recorded: true };
  } catch (err) {
    console.error(`[step-swap] 判定に失敗したので今の通を送る friend=${t.friendId}:`, err);
    return { retryKey, content: null, recorded: await recordBase(db, t, 'error') };
  }
}

/** 今の通に決め直して記録する。記録できなくても配信は止めない */
export async function recordBase(db: D1Database, t: Target, reason: 'error' | 'rejected'): Promise<boolean> {
  try {
    await db
      .prepare(
        `INSERT INTO furim_step_swap_sends (friend_scenario_id, step_id, friend_id, variant, reason, decided_at)
         VALUES (?, ?, ?, 'base', ?, ?)
         ON CONFLICT (friend_scenario_id, step_id) DO UPDATE SET variant = 'base', reason = excluded.reason, decided_at = excluded.decided_at
         WHERE furim_step_swap_sends.sent_at IS NULL`,
      )
      .bind(t.friendScenarioId, t.stepId, t.friendId, reason, jstNow())
      .run();
    return true;
  } catch (err) {
    console.error(`[step-swap] 記録に失敗 friend=${t.friendId}:`, err);
    return false;
  }
}

export async function markSwapSent(db: D1Database, t: Target): Promise<void> {
  try {
    await db
      .prepare('UPDATE furim_step_swap_sends SET sent_at = ? WHERE friend_scenario_id = ? AND step_id = ? AND sent_at IS NULL')
      .bind(jstNow(), t.friendScenarioId, t.stepId)
      .run();
  } catch (err) {
    console.error(`[step-swap] 送信済みの記録に失敗 friend=${t.friendId}:`, err);
  }
}
