// いまのキーコードが空の人の扱い（TB-6837）。
// 解約（customer.subscription.deleted）でキーコードは消える。その人に「新しく発行されています」「10秒待って」と出すと行き止まりになるため、
// 「まだ作られていない人」と「契約・無料期間が終わった人」を分ける。拡張の認証（ext-api.ts）と LINE の返信（actions.ts）の両方で使う。
import { parseJstDateTime, type FurimCustomer } from './customer-store.js';
import { KEY_CODE_ERROR } from './ext-auth.js';

type KeylessFields = Pick<FurimCustomer, 'key_code' | 'plan_label' | 'subscription_end_at'>;
type Owner = KeylessFields & { line_user_id: string };

const OWNER_COLUMNS = 'c.line_user_id, c.key_code, c.plan_label, c.subscription_end_at';

/**
 * キーコードが空の理由。拡張に返すエラーの種類で表す（どれも今の拡張が「有料プランにお申し込みください」と案内するもの）。
 * null = キーコードがある、または友だち追加の直後でまだ作られていない
 */
export function keylessReason(customer: KeylessFields | null | undefined, nowMs: number): string | null {
  if (!customer || (customer.key_code ?? '').trim()) return null;
  if ((customer.plan_label ?? '').startsWith('キャンセル済み')) return KEY_CODE_ERROR.PLAN_CANCELED;
  const endMs = parseJstDateTime(customer.subscription_end_at);
  return endMs != null && endMs < nowMs ? KEY_CODE_ERROR.TRIAL_ENDED : null;
}

/** 前に使っていたキーコードの持ち主のうち、いまキーコードが空の人（発行履歴 = migration 090） */
export async function findKeylessOwnerByOldKeyCode(db: D1Database, keyCode: string): Promise<Owner | null> {
  try {
    return await db
      .prepare(
        `SELECT ${OWNER_COLUMNS} FROM furim_key_code_history h
         JOIN furim_customers c ON c.line_user_id = h.line_user_id
         WHERE h.key_code = ? AND COALESCE(c.key_code, '') = ''
         ORDER BY h.id DESC LIMIT 1`,
      )
      .bind(keyCode)
      .first<Owner>();
  } catch (err) {
    console.warn('[keyless-customer] 履歴の参照に失敗:', String(err));
    return null;
  }
}

/** メルカリURLの持ち主。同じURLの行が複数あれば、いまキーコードを持っている人を先に返す */
export async function findOwnerByMercariUrl(db: D1Database, url: string | null): Promise<Owner | null> {
  const norm = String(url ?? '').trim().replace(/\/+$/, '');
  if (!norm) return null;
  return db
    .prepare(
      `SELECT ${OWNER_COLUMNS} FROM furim_customers c
       WHERE c.mercari_url = ? OR c.mercari_url = ?
       ORDER BY COALESCE(c.key_code, '') = '', c.updated_at DESC LIMIT 1`,
    )
    .bind(norm, norm + '/')
    .first<Owner>();
}

export function keylessReplyText(planBuilderUrl: string): string {
  return [
    'いまお使いいただけるキーコードがありません。',
    'ご解約などでご利用期間が終わると、それまでのキーコードは使えなくなります。',
    '',
    '続けてご利用になる場合は、下の「プラン診断」からお申し込みいただけます。',
    planBuilderUrl,
  ].join('\n');
}
