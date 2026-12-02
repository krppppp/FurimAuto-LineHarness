// 年払い中の毎月の 0 円請求（TB-4807）。年払いは「一括で払う＋毎月の請求を 100% 引きクーポンで 0 円にする」作りなので、
// 毎月 invoice.payment_succeeded が流れ、通常の「継続課金成功」と割引告知が届いてしまっていた（12/1 友紀さん・12/2 Dりょうすけさん）。
// 年払いの 0 円請求では通常の文を止め、最初の 0 円請求のときだけ年払い用の案内（有効期限）を 1 通送る。
// GAS への記録・タグ・プレミアムのチケット付与（applyPlanBuilderSync）は今までどおり動かす。
import { LineClient } from '@line-crm/line-sdk';
import { formatJstIso } from './customer-store.js';
import { addMonths, ANNUAL_MONTHS } from './annual-prepay.js';
import { jpDate } from './annual-prepay-line.js';

const FIRST_RENEWAL_WINDOW_SEC = 3 * 24 * 3600;

export type AnnualRenewal = { lineUserId: string; lastDay: string; isFirst: boolean };

export async function findAnnualRenewal(
  db: D1Database,
  input: { subscriptionId: string; billingReason: string; amountPaid: number | undefined; total: number | undefined; createdSec: number },
): Promise<AnnualRenewal | null> {
  if (!input.subscriptionId || input.billingReason !== 'subscription_cycle') return null;
  if ((input.amountPaid ?? 0) !== 0 || (input.total ?? 0) !== 0) return null;
  const row = await db
    .prepare(
      `SELECT line_user_id, first_free_renewal_at, discount_end_at FROM furim_annual_prepay
       WHERE subscription_id = ? AND applied_at IS NOT NULL AND first_free_renewal_at IS NOT NULL
       ORDER BY applied_at DESC LIMIT 1`,
    )
    .bind(input.subscriptionId)
    .first<{ line_user_id: string; first_free_renewal_at: string; discount_end_at: string | null }>();
  if (!row) return null;
  const firstSec = Math.floor(Date.parse(row.first_free_renewal_at) / 1000);
  if (!Number.isFinite(firstSec)) return null;
  if (row.discount_end_at && input.createdSec > Math.floor(Date.parse(row.discount_end_at) / 1000)) return null;
  const lastDaySec = addMonths(firstSec, ANNUAL_MONTHS) - 24 * 3600;
  return {
    lineUserId: row.line_user_id,
    lastDay: formatJstIso(lastDaySec * 1000).slice(0, 10),
    isFirst: Math.abs(input.createdSec - firstSec) <= FIRST_RENEWAL_WINDOW_SEC,
  };
}

export function annualRenewalText(lastDay: string): string {
  return (
    `【自動送信】\n年払いをご利用中です。\n有効期限は ${jpDate(lastDay)}までです。\n\n` +
    'キーコード・機能はそのまま継続してお使いいただけます（再入力は不要です）。'
  );
}

export async function sendAnnualRenewalNotice(
  db: D1Database,
  accessToken: string | undefined,
  input: { renewal: AnnualRenewal; friendId: string | null; eventId: string },
): Promise<boolean> {
  if (!accessToken || !input.renewal.isFirst || !input.renewal.lineUserId) return false;
  const text = annualRenewalText(input.renewal.lastDay);
  const retryKey = await uuidFromString(`annual-renewal:${input.eventId}`);
  await new LineClient(accessToken).pushMessage(input.renewal.lineUserId, [{ type: 'text', text }], { retryKey });
  if (input.friendId) {
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, source, created_at)
         VALUES (?, ?, 'outgoing', 'text', ?, NULL, NULL, 'push', 'auto_reply', ?)`,
      )
      .bind(crypto.randomUUID(), input.friendId, text, formatJstIso(Date.now()))
      .run();
  }
  return true;
}

async function uuidFromString(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
