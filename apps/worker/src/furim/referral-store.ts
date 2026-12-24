// 友だち紹介（アンバサダー制度）の D1 ストア（Capsec #244 段階2・2026-09-13）。
// GAS の getAmbassadorInfo / stackLINEIntroductionInfo / updateIntroductionCoupon の置き換え。
// - アンバサダー本体 = affiliates（code＝アンバサダーコード。URL 紹介の affiliate_links もここにぶら下がる）
// - 紹介台帳 = furim_referrals（introduced_friend_id UNIQUE で「1 人 1 回」を構造で保証）
// - クーポン名→Stripe ID = furim_coupons
// カウンタ列は持たない（紹介数・付与数・適用数は COUNT で出す）
import { jstNow, getAffiliateByFriendId, createAffiliate, type Affiliate } from '@line-crm/db';
import { isPaidPlan } from './ticket-checkout.js';

export const INTRODUCED_COUPON_NAME = 'お友達紹介初回月額プラン半額クーポン';
// アンバサダー報酬クーポンは 10 枚まで（GAS stackLINEIntroductionInfo と同じ）
export const REWARD_COUPON_LIMIT = 10;

export type RewardHoldReason = 'same_card' | 'limit' | 'no_plan';

export type ReferralSwitchEnv = {
  // 紹介した会員のクーポンを「初めての支払い」で付け始める日時（例 2027-01-10T00:00:00+09:00）。未設定なら登録した時点で付ける
  FURIM_REFERRAL_FIRST_PAYMENT_FROM?: string;
};

/** 登録した時刻が切り替え以降か。時差の無い値は 9 時間ずれるので受け付けず、切り替えない */
export function isFirstPaymentReward(env: ReferralSwitchEnv, registeredAtMs: number): boolean {
  const from = env.FURIM_REFERRAL_FIRST_PAYMENT_FROM;
  if (!from) return false;
  const fromMs = /T.*(Z|[+-]\d{2}:\d{2})$/.test(from) ? Date.parse(from) : NaN;
  if (Number.isNaN(fromMs)) {
    console.error('[furim] FURIM_REFERRAL_FIRST_PAYMENT_FROM が読めないため、切り替えません:', from);
    return false;
  }
  return registeredAtMs >= fromMs;
}

const CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** GAS getAmbassadorInfo と同じ形（英大文字＋数字 8 桁）。衝突は affiliates.code UNIQUE で検出して引き直す */
export function generateAmbassadorCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += CODE_CHARS[b % CODE_CHARS.length];
  return s;
}

export async function getCouponId(db: D1Database, name: string): Promise<string | null> {
  const row = await db.prepare('SELECT coupon_id FROM furim_coupons WHERE name = ? AND is_active = 1').bind(name).first<{ coupon_id: string }>();
  return row?.coupon_id ?? null;
}

/**
 * アンバサダーの affiliate を返す。無ければアンバサダーコードを発番して作る。
 * LIFF の自己登録で先に affiliate ができている場合はその code をそのまま使う（1 friend = 1 affiliate）
 */
export async function getOrCreateAmbassadorAffiliate(db: D1Database, friendId: string, displayName: string | null): Promise<Affiliate> {
  const existing = await getAffiliateByFriendId(db, friendId);
  if (existing) return existing;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateAmbassadorCode();
    try {
      return await createAffiliate(db, { name: `Ambassador ${code}`, code, friendId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg) && /affiliates\.code/i.test(msg)) continue;
      // friend_id の UNIQUE（同時押し）→ 既存を引き直す
      const again = await getAffiliateByFriendId(db, friendId);
      if (again) return again;
      throw err;
    }
  }
  throw new Error('ambassador code generation failed');
}

export type ReferralCounts = { total: number; rewarded: number; applied: number };

export async function countReferrals(db: D1Database, affiliateId: string): Promise<ReferralCounts> {
  const row = await db
    .prepare(
      `SELECT count(*) AS total,
              sum(reward_coupon_name IS NOT NULL) AS rewarded,
              sum(reward_applied_at IS NOT NULL) AS applied
         FROM furim_referrals WHERE affiliate_id = ?`,
    )
    .bind(affiliateId)
    .first<{ total: number; rewarded: number | null; applied: number | null }>();
  return { total: row?.total ?? 0, rewarded: row?.rewarded ?? 0, applied: row?.applied ?? 0 };
}

export type NewReferral = {
  affiliateId: string;
  ambassadorFriendId: string | null;
  introducedFriendId: string;
  refCode?: string | null;
  source: 'url' | 'keyword' | 'retry';
  ambassadorPlanName?: string | null;
  // 登録した時点で付けるクーポン（切り替え前の紹介）
  rewardCouponName?: string | null;
  rewardCouponId?: string | null;
  // 支払いが確認できたら付ける予定のクーポン（TB-5625）
  pendingCouponName?: string | null;
  pendingCouponId?: string | null;
  // 登録した時点で付かないと決まっている理由。切り替え後の紹介だけに入る
  holdReason?: RewardHoldReason | null;
  introducedCouponId?: string | null;
  trialExtendedDays?: number;
};

/** 紹介台帳に 1 行。被紹介者が既に台帳にあれば null（= already） */
export async function recordReferral(db: D1Database, r: NewReferral): Promise<string | null> {
  const id = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO furim_referrals (id, affiliate_id, ambassador_friend_id, introduced_friend_id, ref_code, source, ambassador_plan_name,
           reward_coupon_name, reward_coupon_id, reward_pending_coupon_name, reward_pending_coupon_id, reward_hold_reason, introduced_coupon_id, trial_extended_days, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id, r.affiliateId, r.ambassadorFriendId, r.introducedFriendId, r.refCode ?? null, r.source, r.ambassadorPlanName ?? null,
        r.rewardCouponName ?? null, r.rewardCouponId ?? null, r.pendingCouponName ?? null, r.pendingCouponId ?? null, r.holdReason ?? null, r.introducedCouponId ?? null, r.trialExtendedDays ?? 0, jstNow(),
      )
      .run();
    return id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(msg)) return null;
    throw err;
  }
}

export async function findReferralByIntroduced(db: D1Database, introducedFriendId: string): Promise<{ id: string; affiliate_id: string } | null> {
  return db.prepare('SELECT id, affiliate_id FROM furim_referrals WHERE introduced_friend_id = ?').bind(introducedFriendId).first<{ id: string; affiliate_id: string }>();
}

export type PendingReward = { id: string; reward_coupon_name: string; reward_coupon_id: string };

/** アンバサダーの未適用の報酬クーポンを古い順に 1 枚返す（GAS updateIntroductionCoupon の選択条件と同じ） */
export async function findUnappliedReward(db: D1Database, ambassadorFriendId: string): Promise<PendingReward | null> {
  return db
    .prepare(
      `SELECT id, reward_coupon_name, reward_coupon_id FROM furim_referrals
        WHERE ambassador_friend_id = ? AND reward_coupon_id IS NOT NULL AND reward_applied_at IS NULL
        ORDER BY created_at LIMIT 1`,
    )
    .bind(ambassadorFriendId)
    .first<PendingReward>();
}

/** Stripe 適用に成功してから呼ぶ（GAS は先にフラグを立てていたため割引ロストが起きていた） */
export async function markRewardApplied(db: D1Database, referralId: string): Promise<boolean> {
  const res = await db
    .prepare('UPDATE furim_referrals SET reward_applied_at = ? WHERE id = ? AND reward_applied_at IS NULL')
    .bind(jstNow(), referralId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export type PendingReferral = {
  id: string;
  ambassador_friend_id: string;
  reward_pending_coupon_name: string | null;
  reward_applied_at: string | null;
  reward_granted_at: string | null;
  reward_granted_ref: string | null;
  reward_hold_reason: RewardHoldReason | null;
  reward_notified_at: string | null;
};

/** 初めての支払いを待つ紹介（TB-5625）。切り替え前の行・取り消した行・紹介パートナーの行は、予定も付かない理由も NULL なので出ない */
export async function findPendingReferral(db: D1Database, introducedFriendId: string): Promise<PendingReferral | null> {
  return db
    .prepare(
      `SELECT id, ambassador_friend_id, reward_pending_coupon_name, reward_applied_at, reward_granted_at, reward_granted_ref, reward_hold_reason, reward_notified_at
         FROM furim_referrals
        WHERE introduced_friend_id = ? AND ambassador_friend_id IS NOT NULL AND (reward_pending_coupon_id IS NOT NULL OR reward_hold_reason IS NOT NULL)`,
    )
    .bind(introducedFriendId)
    .first<PendingReferral>();
}

/** 予定のクーポンを付ける。1 回だけ true。付いた枚数が上限なら付けない（1 文で数えるので同時に来ても超えない） */
export async function grantReward(db: D1Database, referralId: string, paymentRef: string): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE furim_referrals
          SET reward_coupon_name = reward_pending_coupon_name, reward_coupon_id = reward_pending_coupon_id, reward_granted_at = ?, reward_granted_ref = ?
        WHERE id = ? AND reward_pending_coupon_id IS NOT NULL AND reward_granted_at IS NULL AND reward_hold_reason IS NULL
          AND (SELECT count(*) FROM furim_referrals r WHERE r.affiliate_id = furim_referrals.affiliate_id AND r.reward_coupon_name IS NOT NULL) < ?`,
    )
    .bind(jstNow(), paymentRef, referralId, REWARD_COUPON_LIMIT)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function holdReward(db: D1Database, referralId: string, reason: 'same_card' | 'limit', paymentRef: string): Promise<boolean> {
  const res = await db
    .prepare('UPDATE furim_referrals SET reward_hold_reason = ?, reward_granted_ref = ? WHERE id = ? AND reward_granted_at IS NULL AND reward_hold_reason IS NULL')
    .bind(reason, paymentRef, referralId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** 登録の時点で付かないと決まっていた紹介に、初めての支払いを記録する。1 回だけ true */
export async function claimFirstPayment(db: D1Database, referralId: string, paymentRef: string): Promise<boolean> {
  const res = await db
    .prepare('UPDATE furim_referrals SET reward_granted_ref = ? WHERE id = ? AND reward_granted_ref IS NULL')
    .bind(paymentRef, referralId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function markRewardNotified(db: D1Database, referralId: string): Promise<void> {
  await db.prepare('UPDATE furim_referrals SET reward_notified_at = ? WHERE id = ?').bind(jstNow(), referralId).run();
}

export async function getRewardCouponIds(db: D1Database): Promise<Set<string>> {
  const res = await db.prepare("SELECT coupon_id FROM furim_coupons WHERE name LIKE 'アンバサダー%引きクーポン'").all<{ coupon_id: string }>();
  return new Set((res.results ?? []).map((r) => r.coupon_id));
}

/** 紹介URLの成立を cron が追いかける期限（2 時間）。friends.created_at（JST ISO）と文字列で比べる */
export function referralRetryCutoff(nowMs = Date.now()): string {
  return new Date(nowMs - 2 * 60 * 60_000 + 9 * 60 * 60_000).toISOString().slice(0, -1) + '+09:00';
}

/**
 * 紹介された人の状態（TB-5999）。
 * applied = 特典が付いている ／ pending = 紹介URLから来て、cron がこれから付ける ／
 * not_eligible = 紹介URLから来たが、もう付かない ／ none = 紹介URLから来ていない
 */
export type ReferralArrival = 'applied' | 'pending' | 'not_eligible' | 'none';

export async function getReferralArrival(db: D1Database, lineUserId: string, offerId: string | undefined): Promise<ReferralArrival> {
  const row = await db
    .prepare(
      `SELECT f.id, f.plan_name, f.created_at, al.id AS link_id, af.friend_id AS ambassador_friend_id,
              COALESCE(f.metadata, '') LIKE '%ambReferralDone%' AS closed,
              EXISTS (SELECT 1 FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.friend_id = f.id AND t.name = '紹介経由')
                OR EXISTS (SELECT 1 FROM furim_referrals r WHERE r.introduced_friend_id = f.id) AS applied
         FROM friends f
         LEFT JOIN affiliate_links al ON al.ref_code = f.ref_code AND al.offer_id = ?
         LEFT JOIN affiliates af ON af.id = al.affiliate_id
        WHERE f.line_user_id = ?`,
    )
    .bind(offerId ?? null, lineUserId)
    .first<{ id: string; plan_name: string | null; created_at: string; link_id: string | null; ambassador_friend_id: string | null; closed: number; applied: number }>();
  if (row?.applied) return 'applied';
  if (!row?.link_id) return 'none';
  const waiting = !row.closed && !isPaidPlan(row.plan_name) && row.ambassador_friend_id !== row.id && row.created_at > referralRetryCutoff();
  return waiting ? 'pending' : 'not_eligible';
}
