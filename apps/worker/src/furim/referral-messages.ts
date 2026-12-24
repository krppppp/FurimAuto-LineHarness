// 紹介した会員への通知と「アンバサダー制度」の案内文（TB-5625・文案は TB-5626・TB-5661）
import type { RewardApplyStatus } from './referral-reward.js';
import type { RewardHoldReason } from './referral-store.js';

/** 「アンバサダー3000円引きクーポン」→「3,000円引きクーポン」 */
function couponLabel(couponName: string): string {
  const yen = couponName.match(/(\d+)円引き/)?.[1];
  return yen ? `${Number(yen).toLocaleString('en-US')}円引きクーポン` : couponName;
}

const LIMIT_REACHED = '割引クーポンは、これまでに上限の10枚まで付いています。';
const NO_PLAN = '今回の紹介では、割引クーポンは付きません。お友達が登録した時点で、あなたが月額プラン（年払いを含む）をご利用中の場合が対象です。';

/** ① お友達が登録したとき */
export function referralEnteredText(introducedName: string, reward: { couponName: string } | { hold: 'limit' | 'no_plan' }): string {
  const head = `お友達の${introducedName}様が、あなたの紹介で登録しました。ご紹介ありがとうございます。\n\n`;
  if ('hold' in reward) return head + (reward.hold === 'limit' ? `${LIMIT_REACHED}今回の紹介では増えません。` : NO_PLAN);
  return (
    `${head}割引クーポンは、まだ付いていません。お友達が月額プランに入り、初めてお支払いをしたときに、${couponLabel(reward.couponName)}が1枚付きます。\n\n` +
    '登録や無料のお試しだけでは付きません。あなたと同じカードでのお支払いも対象外です。付くのは最大10枚です。\n\n' +
    '付いたら、このLINEでお知らせします。'
  );
}

const paidHead = (introducedName: string) => `お友達の${introducedName}様の初めてのお支払いが完了しました。ご紹介ありがとうございます。\n\n`;

const WHEN_USED: Record<RewardApplyStatus, string> = {
  applied: '次回のお支払いで、自動で値引きされます。お手続きはいりません。\n\n次回の支払額は、リッチメニューの月額会員ページで確認できます。',
  queued: '先に付いたクーポンがあるため、今回の分はそのあとのお支払いで使われます。使えるのは、1回のお支払いに1枚です。',
  annual: 'いまは年払いをご利用中のため、月払いに戻ったあとのお支払いで使われます。',
  no_subscription: 'いまは、次回のお支払いの予定がありません。月額プランを再開したあとのお支払いで使われます。',
};

/** ② お友達が初めてお支払いをして、クーポンが付いたとき */
export function referralRewardedText(introducedName: string, couponName: string, status: RewardApplyStatus): string {
  return `${paidHead(introducedName)}${couponLabel(couponName)}が1枚付きました。\n\n${WHEN_USED[status]}`;
}

const HELD: Record<RewardHoldReason, string> = {
  limit: `${LIMIT_REACHED}今回の分は付きません。`,
  no_plan: NO_PLAN,
  same_card: 'お友達のお支払いに、あなたと同じカードが使われたため、今回の紹介では割引クーポンは付きません。',
};

/** ② お友達が初めてお支払いをしたが、クーポンが付かないとき */
export function referralHeldText(introducedName: string, reason: RewardHoldReason): string {
  return paidHead(introducedName) + HELD[reason];
}

/** リッチメニュー「アンバサダー制度」の文。切り替えの前後で変わる 2 か所 */
export function ambassadorGuide(firstPayment: boolean): { benefits: string; howTo: string } {
  return firstPayment
    ? {
        benefits: '・お友達：登録すると、無料お試し期間＋1週間と初月50%OFFクーポン\n・あなた：お友達が初めてお支払いをすると、割引クーポン1枚（最大10枚）',
        howTo: 'お友達がURLをタップして友だち追加すると、あなたの紹介として登録されます。あなたのクーポンは、お友達が初めてお支払いをしたときに付きます。',
      }
    : {
        benefits: '・あなた：ご加入プランに応じた割引クーポン（最大10枚）\n・お友達：無料お試し期間＋1週間＆初月50%OFFクーポン',
        howTo: 'お友達がURLをタップ→友だち追加するだけで自動で紐付き、紹介が成立します✨',
      };
}
