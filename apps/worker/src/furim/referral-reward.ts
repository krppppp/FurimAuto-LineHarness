// 紹介した会員のクーポン（TB-5625）。
// - settleReferralOnPayment: 紹介された人が初めて 0 円より多く払ったときに 1 枚付ける
// - applyNextReward: 付いているが未適用のクーポンを 1 枚、紹介した会員の定期契約に積む
import { LineClient } from '@line-crm/line-sdk';
import { getFriendById, jstNow } from '@line-crm/db';
import { stripeCall, STRIPE_STACK_VERSION } from '../routes/plan-builder.js';
import { logOutgoing } from '../utils/message-log.js';
import type { PushEnv } from '../services/push-notify.js';
import { annualCouponId } from './annual-prepay.js';
import { resolveStripeCustomerId } from './customer-store.js';
import { referralHeldText, referralRewardedText } from './referral-messages.js';
import {
  claimFirstPayment, findPendingReferral, findUnappliedReward, getRewardCouponIds, grantReward, holdReward, markRewardApplied, markRewardNotified,
} from './referral-store.js';
import { notifyStaff } from './staff-notify.js';

export type ReferralRewardEnv = PushEnv & {
  STRIPE_SECRET_KEY?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  FURIM_ANNUAL_PREPAY_COUPON_ID?: string;
};

// queued = 先に付いた割引が残っている / no_subscription = 有効な定期契約が無い・解約予約中
export type RewardApplyStatus = 'applied' | 'queued' | 'annual' | 'no_subscription';
export type RewardApplyResult = { status: RewardApplyStatus | 'none'; referralId?: string; couponId?: string };

type RewardSub = {
  id: string;
  status?: string;
  cancel_at_period_end?: boolean;
  cancel_at?: number | null;
  metadata?: Record<string, string>;
  discounts?: Array<{ id: string; coupon?: { id: string } }>;
};

// どの紹介のクーポンを積んだかを定期契約に残す。Stripe は通ったが D1 の記録が落ちたとき、二重に積まないための印
const APPLIED_METADATA_KEY = 'furimReferralReward';

export async function applyNextReward(
  db: D1Database,
  env: ReferralRewardEnv,
  input: { ambassadorFriendId: string; customerId: string | null; subscriptionId?: string; respectCustomerDiscount?: boolean },
): Promise<RewardApplyResult> {
  const pending = await findUnappliedReward(db, input.ambassadorFriendId);
  if (!pending) return { status: 'none' };
  const base = { referralId: pending.id, couponId: pending.reward_coupon_id };
  const key = env.STRIPE_SECRET_KEY;
  if (!key || !input.customerId) return { status: 'no_subscription', ...base };

  let subscriptionId = input.subscriptionId;
  if (!subscriptionId) {
    const list = (await stripeCall(key, 'subscriptions', { customer: input.customerId, status: 'active', limit: '1' }, 'GET')) as unknown as { data?: RewardSub[] };
    subscriptionId = list.data?.[0]?.id;
  }
  if (!subscriptionId) return { status: 'no_subscription', ...base };

  const sub = (await stripeCall(key, `subscriptions/${subscriptionId}`, { 'expand[]': 'discounts' }, 'GET')) as unknown as RewardSub;
  if (sub.metadata?.[APPLIED_METADATA_KEY] === pending.id) {
    await markRewardApplied(db, pending.id);
    return { status: 'applied', ...base };
  }
  if (sub.cancel_at_period_end || sub.cancel_at) return { status: 'no_subscription', ...base };
  const discounts = sub.discounts ?? [];
  // 年払い中（TB-3929）は積まない。0 円の請求で消えるため。月払いに戻った最初の継続課金で積まれる
  if (discounts.some((d) => d.coupon?.id === annualCouponId(env))) return { status: 'annual', ...base };
  // 紹介のクーポンは 1 回の請求に 1 枚
  const rewardIds = await getRewardCouponIds(db);
  if (discounts.some((d) => d.coupon && rewardIds.has(d.coupon.id))) return { status: 'queued', ...base };
  // 顧客に付いた割引は、定期契約に割引を積むと効かなくなる。先に使わせる
  if (input.respectCustomerDiscount && discounts.length === 0) {
    const customer = (await stripeCall(key, `customers/${input.customerId}`, undefined, 'GET')) as { discount?: unknown };
    if (customer.discount) return { status: 'queued', ...base };
  }

  const params: Record<string, string> = { [`metadata[${APPLIED_METADATA_KEY}]`]: pending.id };
  discounts.forEach((d, i) => {
    params[`discounts[${i}][discount]`] = d.id;
  });
  params[`discounts[${discounts.length}][coupon]`] = pending.reward_coupon_id;
  await stripeCall(key, `subscriptions/${subscriptionId}`, params, 'POST', STRIPE_STACK_VERSION);
  await markRewardApplied(db, pending.id);
  return { status: 'applied', ...base };
}

/** 顧客が使ったことのあるカードの指紋。登録中のカードと、外したカードも残る支払い履歴の両方から集める */
async function cardFingerprints(key: string, customerId: string): Promise<Set<string>> {
  const [methods, charges] = (await Promise.all([
    stripeCall(key, 'payment_methods', { customer: customerId, type: 'card', limit: '100' }, 'GET'),
    stripeCall(key, 'charges', { customer: customerId, limit: '100' }, 'GET'),
  ])) as unknown as [
    { data?: Array<{ card?: { fingerprint?: string | null } }> },
    { data?: Array<{ paid?: boolean; payment_method_details?: { card?: { fingerprint?: string | null } } }> },
  ];
  const found = [
    ...(methods.data ?? []).map((m) => m.card?.fingerprint),
    ...(charges.data ?? []).filter((c) => c.paid).map((c) => c.payment_method_details?.card?.fingerprint),
  ];
  return new Set(found.filter((f): f is string => !!f));
}

async function compareCards(key: string, a: string, b: string): Promise<'same' | 'different' | 'unknown'> {
  const [fa, fb] = await Promise.all([cardFingerprints(key, a), cardFingerprints(key, b)]);
  if (fa.size === 0 || fb.size === 0) return 'unknown';
  return [...fa].some((f) => fb.has(f)) ? 'same' : 'different';
}

export type SettleResult = 'not_target' | 'granted' | 'held_same_card' | 'held_limit' | 'held_no_plan';

/**
 * 紹介された人の支払い 1 件ごとに呼ぶ。初めての支払いで 1 枚付け、付かないときも紹介した会員に 1 通知らせる。
 * 同じ支払いで何度呼んでも 1 枚・1 通。
 * 途中で落ちたら throw する。呼び出し元の再処理（sweep）で続きから進む。
 */
export async function settleReferralOnPayment(
  db: D1Database,
  env: ReferralRewardEnv,
  input: { introducedFriendId: string; introducedCustomerId: string | null; amountPaid: number; paymentRef: string; isRetry?: boolean },
): Promise<SettleResult> {
  if (!(input.amountPaid > 0) || !env.STRIPE_SECRET_KEY) return 'not_target';
  const referral = await findPendingReferral(db, input.introducedFriendId);
  if (!referral) return 'not_target';
  if (referral.reward_granted_ref && (referral.reward_granted_ref !== input.paymentRef || referral.reward_notified_at)) return 'not_target';

  const ambassador = await getFriendById(db, referral.ambassador_friend_id);
  const introduced = await getFriendById(db, input.introducedFriendId);
  const ambassadorLineUserId = ambassador?.line_user_id ?? null;
  const ambassadorCustomerId = ambassadorLineUserId ? await resolveStripeCustomerId(db, ambassadorLineUserId) : null;
  const introducedName = introduced?.display_name ?? '';
  const line = env.LINE_CHANNEL_ACCESS_TOKEN ? new LineClient(env.LINE_CHANNEL_ACCESS_TOKEN) : null;
  const tellStaff = (title: string, note: string) =>
    notifyStaff(db, line, env, {
      title,
      body: [`紹介した会員: ${ambassador?.display_name ?? '(不明)'}`, `紹介された人: ${introducedName || '(不明)'}`, `クーポン: ${referral.reward_pending_coupon_name}`, `支払い: ${input.paymentRef}`, `紹介ID: ${referral.id}`, note].join('\n'),
    }, 'referral-reward');

  let hold = referral.reward_hold_reason;
  if (hold) {
    if (!referral.reward_granted_ref && !(await claimFirstPayment(db, referral.id, input.paymentRef))) return 'not_target';
  } else if (!referral.reward_granted_at) {
    let cards: 'same' | 'different' | 'unknown' = 'unknown';
    if (input.introducedCustomerId && ambassadorCustomerId) {
      try {
        cards = await compareCards(env.STRIPE_SECRET_KEY, input.introducedCustomerId, ambassadorCustomerId);
      } catch (e) {
        // 1 回目は再処理に回す。再処理でも読めなければ、会員への約束を優先して付け、担当に知らせる
        if (!input.isRetry) throw e;
        console.error('[referral-reward] card compare failed:', referral.id, e);
      }
    }
    if (cards === 'same') {
      if (!(await holdReward(db, referral.id, 'same_card', input.paymentRef))) return 'not_target';
      hold = 'same_card';
      await tellStaff('⚠️ 紹介クーポンを止めました（同じカード）', '紹介した会員と同じカードで支払われたため、付けていません。紹介した会員には、付かないことを知らせています。');
    } else if (!(await grantReward(db, referral.id, input.paymentRef))) {
      // 10 枚に達していれば止める。同時に走ったもう片方が付けたなら、続きはそちらに任せる
      if (!(await holdReward(db, referral.id, 'limit', input.paymentRef))) return 'not_target';
      hold = 'limit';
    } else if (cards === 'unknown') await tellStaff('紹介クーポンを付けました（カードを比べられず）', 'カード以外の支払いなどで、同じカードかを確かめられませんでした。');
  }

  let text: string;
  if (hold) {
    text = referralHeldText(introducedName, hold);
  } else {
    const applied = referral.reward_applied_at
      ? { status: 'applied' as const, referralId: referral.id }
      : await applyNextReward(db, env, { ambassadorFriendId: referral.ambassador_friend_id, customerId: ambassadorCustomerId, respectCustomerDiscount: true });
    // none = 今回の分はもう積まれている。今回の分より古いクーポンを積んだときは、今回の分は順番待ち
    const status: RewardApplyStatus = applied.status === 'none' ? 'applied' : applied.status === 'applied' && applied.referralId !== referral.id ? 'queued' : applied.status;
    text = referralRewardedText(introducedName, referral.reward_pending_coupon_name ?? '', status);
  }
  if (line && ambassador && ambassadorLineUserId) {
    try {
      await line.pushMessage(ambassadorLineUserId, [{ type: 'text', text }], { retryKey: referral.id });
      await markRewardNotified(db, referral.id);
      await logOutgoing(db, ambassador.id, 'text', text);
    } catch (e) {
      console.error('[referral-reward] notice failed:', referral.id, e);
    }
  }
  console.log(`[referral-reward] ${hold ? `held(${hold})` : 'granted'} referral=${referral.id} payment=${input.paymentRef} at ${jstNow()}`);
  return hold ? `held_${hold}` : 'granted';
}
